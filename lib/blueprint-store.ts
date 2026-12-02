import 'server-only';

import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { blueprintGates, blueprints, blueprintTransitions, projects, runs, tickets, users } from '@/db/schema';
import type { Db } from '@/lib/queries';
import { newId } from '@/lib/ids';
import {
  BUILTIN_BASE_BLUEPRINTS,
  initialBlueprintStage,
  parseBlueprintYaml,
  parseStageOutput,
  resolveBlueprint,
  resolveGateOutcomeTransition,
  resolveStageTransition,
  validBlueprintSlug,
  type GateDecision,
  type ResolvedBlueprint,
} from '@/lib/blueprint';
import { computeBlueprintMetrics, type LiveTicketInStage } from '@/lib/blueprint-metrics';
import { enqueuePickup } from '@/lib/automation-queue';

export type BlueprintRow = typeof blueprints.$inferSelect;
export type BlueprintGateRow = typeof blueprintGates.$inferSelect;
export type BlueprintTransitionRow = typeof blueprintTransitions.$inferSelect;

/** Seed built-in reusable base templates if not yet present. Idempotent and safe under concurrency. */
export async function ensureBuiltinBlueprints(db: Db) {
  const now = new Date();
  for (const template of BUILTIN_BASE_BLUEPRINTS) {
    await db.insert(blueprints).values({
      id: newId('bp'),
      slug: template.slug,
      name: template.name,
      description: template.description,
      kind: 'base',
      projectId: null,
      extendsSlug: parseBlueprintYaml(template.yaml).extends,
      yaml: template.yaml,
      version: 1,
      createdByUserId: null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing({ target: blueprints.slug });
  }
}

/** Load all base blueprints indexed by slug for `extends` resolution. */
async function loadBaseMap(db: Db) {
  const rows = await db.select({ slug: blueprints.slug, yaml: blueprints.yaml })
    .from(blueprints)
    .where(eq(blueprints.kind, 'base'))
    .all();
  return new Map(rows.map((row) => [row.slug, row]));
}

export async function resolveBlueprintRow(db: Db, row: BlueprintRow): Promise<ResolvedBlueprint> {
  const bases = await loadBaseMap(db);
  return resolveBlueprint(row.yaml, {
    fallbackName: row.name,
    fallbackDescription: row.description,
    loadBase: (slug) => bases.get(slug) ?? null,
  });
}

export async function listBlueprints(db: Db) {
  await ensureBuiltinBlueprints(db);
  const rows = await db.select({
    blueprint: blueprints,
    projectRepo: projects.repoFullName,
  })
    .from(blueprints)
    .leftJoin(projects, eq(blueprints.projectId, projects.id))
    .orderBy(asc(blueprints.kind), asc(blueprints.name))
    .all();
  const bases = new Map(rows.filter((r) => r.blueprint.kind === 'base').map((r) => [r.blueprint.slug, { slug: r.blueprint.slug, yaml: r.blueprint.yaml }]));
  const attached = await db.select({ id: projects.id, repo: projects.repoFullName, blueprintId: projects.blueprintId })
    .from(projects)
    .where(eq(projects.status, 'active'))
    .all();

  return rows.map(({ blueprint, projectRepo }) => {
    let resolved: ResolvedBlueprint | null = null;
    let resolveError: string | null = null;
    try {
      resolved = resolveBlueprint(blueprint.yaml, {
        fallbackName: blueprint.name,
        fallbackDescription: blueprint.description,
        loadBase: (slug) => bases.get(slug) ?? null,
      });
    } catch (error) {
      resolveError = error instanceof Error ? error.message : 'Invalid blueprint.';
    }
    return {
      ...blueprint,
      projectRepo: projectRepo ?? null,
      attachedProjects: attached.filter((p) => p.blueprintId === blueprint.id).map((p) => ({ id: p.id, repo: p.repo })),
      resolved,
      resolveError,
    };
  });
}

export async function getBlueprintById(db: Db, id: string) {
  const row = await db.select().from(blueprints).where(eq(blueprints.id, id)).get();
  if (!row) return null;
  const resolved = await resolveBlueprintRow(db, row);
  return { row, resolved };
}

/** Resolve the active blueprint for a project, or null when the project uses default dynamic orchestration. */
export async function getProjectBlueprint(db: Db, projectId: string): Promise<{ row: BlueprintRow; resolved: ResolvedBlueprint } | null> {
  const project = await db.select({ blueprintId: projects.blueprintId }).from(projects).where(eq(projects.id, projectId)).get();
  if (!project?.blueprintId) return null;
  const row = await db.select().from(blueprints).where(eq(blueprints.id, project.blueprintId)).get();
  if (!row) return null;
  const resolved = await resolveBlueprintRow(db, row);
  return { row, resolved };
}

/** Create or update a base template or project blueprint from YAML. Validates syntax, schema, and `extends` before saving. */
export async function saveBlueprint(db: Db, input: {
  id?: string;
  slug: string;
  name?: string;
  description?: string;
  kind?: 'base' | 'project';
  projectId?: string | null;
  yaml: string;
  userId?: string | null;
}) {
  await ensureBuiltinBlueprints(db);
  const slug = input.slug.trim().toLowerCase();
  if (!validBlueprintSlug(slug)) {
    throw new Error('Blueprint slug must use lowercase letters, digits, or hyphens (1-64 chars).');
  }
  const yaml = input.yaml.trim();
  const parsed = parseBlueprintYaml(yaml);
  const bases = await loadBaseMap(db);
  // Allow self-reference check when editing an existing base template.
  if (parsed.extends === slug) throw new Error(`Blueprint "${slug}" cannot extend itself.`);
  const resolved = resolveBlueprint(yaml, {
    fallbackName: input.name?.trim() || parsed.name || slug,
    fallbackDescription: input.description?.trim() ?? parsed.description ?? '',
    loadBase: (parentSlug) => {
      if (parentSlug === slug) throw new Error(`Blueprint inheritance cycle detected at "${slug}".`);
      return bases.get(parentSlug) ?? null;
    },
  });

  const kind = input.kind ?? (input.projectId ? 'project' : 'base');
  if (kind === 'project' && !input.projectId) throw new Error('Project blueprints require a projectId.');
  if (kind === 'base' && input.projectId) throw new Error('Base blueprints cannot be scoped to a single project.');

  const name = input.name?.trim() || parsed.name || resolved.name || slug;
  const description = input.description?.trim() ?? parsed.description ?? resolved.description ?? '';
  const now = new Date();

  const existing = input.id
    ? await db.select().from(blueprints).where(eq(blueprints.id, input.id)).get()
    : await db.select().from(blueprints).where(eq(blueprints.slug, slug)).get();

  if (existing) {
    const nextVersion = existing.version + 1;
    const [updated] = await db.update(blueprints).set({
      slug,
      name,
      description,
      extendsSlug: parsed.extends,
      yaml: `${yaml}\n`,
      version: nextVersion,
      updatedAt: now,
    }).where(eq(blueprints.id, existing.id)).returning();
    if (kind === 'project' && input.projectId) {
      await db.update(projects).set({ blueprintId: existing.id, updatedAt: now }).where(eq(projects.id, input.projectId));
    }
    return { row: updated, resolved };
  }

  const id = newId('bp');
  const [created] = await db.insert(blueprints).values({
    id,
    slug,
    name,
    description,
    kind,
    projectId: kind === 'project' ? input.projectId! : null,
    extendsSlug: parsed.extends,
    yaml: `${yaml}\n`,
    version: 1,
    createdByUserId: input.userId ?? null,
    createdAt: now,
    updatedAt: now,
  }).returning();

  if (kind === 'project' && input.projectId) {
    await db.update(projects).set({ blueprintId: id, updatedAt: now }).where(eq(projects.id, input.projectId));
  }
  return { row: created, resolved };
}

/** Attach a blueprint (base template or project blueprint) to a project, or null to revert to pure dynamic mode. */
export async function assignProjectBlueprint(db: Db, projectId: string, blueprintId: string | null) {
  const project = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get();
  if (!project) throw new Error('Project not found.');
  if (blueprintId !== null) {
    const bp = await db.select({ id: blueprints.id, kind: blueprints.kind, projectId: blueprints.projectId })
      .from(blueprints).where(eq(blueprints.id, blueprintId)).get();
    if (!bp) throw new Error('Blueprint not found.');
    if (bp.kind === 'project' && bp.projectId !== projectId) {
      throw new Error('Cannot attach another project\'s blueprint. Use a base blueprint or create one for this project.');
    }
  }
  await db.update(projects).set({ blueprintId, updatedAt: new Date() }).where(eq(projects.id, projectId));
}

/** Gather prior blueprint stage artifacts & latest gate feedback for a ticket before starting the next stage run. */
export async function ticketBlueprintContext(db: Db, ticketId: string, workerId: string, workerContext: 'shared' | 'fresh') {
  const history = await db.select().from(blueprintTransitions)
    .where(eq(blueprintTransitions.ticketId, ticketId))
    .orderBy(asc(blueprintTransitions.createdAt))
    .all();

  const priorArtifacts = history
    .filter((entry) => entry.fromStage && (entry.artifact || entry.summary))
    // Shared worker context carries every earlier artifact; fresh workers still receive substantive stage artifacts (like specs).
    .filter((entry) => workerContext === 'shared' || !!entry.artifact || entry.worker === workerId)
    .slice(-6)
    .map((entry) => ({
      stage: entry.fromStage!,
      summary: entry.summary ?? entry.reason,
      artifact: entry.artifact,
    }));

  const latestGate = await db.select().from(blueprintGates)
    .where(and(eq(blueprintGates.ticketId, ticketId), sql`${blueprintGates.status} <> 'pending'`))
    .orderBy(desc(blueprintGates.decidedAt), desc(blueprintGates.createdAt))
    .get();

  const gateFeedback = latestGate && latestGate.feedback?.trim()
    ? { decision: latestGate.status, feedback: latestGate.feedback.trim(), stage: latestGate.stage }
    : null;

  return { priorArtifacts, gateFeedback };
}

/** Create an explicit human gate (within or after a stage) and pause the ticket in review. */
export async function createBlueprintGate(db: Db, input: {
  ticketId: string;
  runId?: string | null;
  blueprintId?: string | null;
  stage: string;
  targetStage?: string | null;
  timing: 'within' | 'after';
  question: string;
  artifact?: string | null;
  approvers?: string[];
}) {
  const now = new Date();
  const id = newId('gate');
  const [gate] = await db.insert(blueprintGates).values({
    id,
    ticketId: input.ticketId,
    runId: input.runId ?? null,
    blueprintId: input.blueprintId ?? null,
    stage: input.stage,
    targetStage: input.targetStage ?? null,
    timing: input.timing,
    status: 'pending',
    question: input.question.trim().slice(0, 2000),
    artifact: input.artifact?.trim().slice(0, 20_000) ?? null,
    approvers: input.approvers?.length ? JSON.stringify(input.approvers) : null,
    createdAt: now,
  }).returning();
  return gate;
}

/** List human gates (default pending), joined with ticket, repo, and decider info. */
export async function listBlueprintGates(db: Db, status: 'pending' | 'all' = 'pending', limit = 50) {
  const rows = await db.select({
    gate: blueprintGates,
    ticketNumber: tickets.githubIssueNumber,
    ticketTitle: tickets.title,
    ticketUrl: tickets.htmlUrl,
    repo: projects.repoFullName,
    projectId: projects.id,
    blueprintName: blueprints.name,
    decidedByName: users.name,
  })
    .from(blueprintGates)
    .innerJoin(tickets, eq(blueprintGates.ticketId, tickets.id))
    .innerJoin(projects, eq(tickets.projectId, projects.id))
    .leftJoin(blueprints, eq(blueprintGates.blueprintId, blueprints.id))
    .leftJoin(users, eq(blueprintGates.decidedByUserId, users.id))
    .where(status === 'pending' ? eq(blueprintGates.status, 'pending') : undefined)
    .orderBy(desc(blueprintGates.createdAt))
    .limit(limit)
    .all();

  return rows.map((row) => ({
    ...row.gate,
    approvers: parseJsonArray(row.gate.approvers),
    ticket: {
      id: row.gate.ticketId,
      number: row.ticketNumber,
      title: row.ticketTitle,
      htmlUrl: row.ticketUrl,
      repo: row.repo,
      projectId: row.projectId,
    },
    blueprintName: row.blueprintName ?? null,
    decidedByName: row.decidedByName ?? null,
  }));
}

function parseJsonArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Record a completed blueprint stage run:
 * - Parses agent stage output (`/workspace/factory-notes/stage.json`)
 * - Evaluates semantic transitions & foreman overrides
 * - Opens a human gate if required (stage gate, transition gate, or agent gate request)
 * - Or advances the ticket to the next stage and requeues it for automatic pickup!
 */
export async function handleBlueprintStageCompletion(db: Db, input: {
  run: typeof runs.$inferSelect;
  rawStageOutput: unknown;
  status: string;
  ciComplete: boolean;
}) {
  const { run, status } = input;
  if (!run.blueprintId || !run.blueprintStage || status !== 'succeeded') return null;

  const loaded = await getBlueprintById(db, run.blueprintId);
  if (!loaded || loaded.resolved.isDynamic) return null;
  const { row: bpRow, resolved } = loaded;
  const stage = resolved.stages[run.blueprintStage];
  if (!stage) return null;

  const output = parseStageOutput(input.rawStageOutput);
  const decision = resolveStageTransition(resolved, stage.id, output);
  const now = new Date();
  const durationMs = run.startedAt ? Math.max(0, now.getTime() - run.startedAt.getTime()) : null;

  // Check if a pending mid-stage gate was already raised via MCP during this run.
  const existingPending = await db.select().from(blueprintGates)
    .where(and(eq(blueprintGates.ticketId, run.ticketId), eq(blueprintGates.status, 'pending')))
    .get();
  if (existingPending) {
    await db.update(tickets).set({ stage: 'review', updatedAt: now }).where(eq(tickets.id, run.ticketId));
    return { gated: true, gateId: existingPending.id, toStage: stage.id };
  }

  // Does this stage or chosen transition require a human gate?
  const gateConfig = output?.gateRequest
    ? { timing: 'within' as const, question: output.gateRequest.question, approvers: output.gateRequest.approvers }
    : stage.gate
      ? { timing: stage.gate.timing, question: stage.gate.prompt, approvers: stage.gate.approvers }
      : decision.transitionGate
        ? { timing: decision.transitionGate.timing, question: decision.transitionGate.prompt, approvers: decision.transitionGate.approvers }
        : null;

  if (gateConfig) {
    const gate = await createBlueprintGate(db, {
      ticketId: run.ticketId,
      runId: run.id,
      blueprintId: bpRow.id,
      stage: stage.id,
      targetStage: decision.toStage,
      timing: gateConfig.timing,
      question: gateConfig.question,
      artifact: output?.artifact ?? output?.summary ?? null,
      approvers: gateConfig.approvers,
    });
    // Park ticket in review until the human decides the gate.
    await db.update(tickets).set({
      stage: 'review',
      blueprintStage: stage.id,
      updatedAt: now,
    }).where(eq(tickets.id, run.ticketId));
    return { gated: true, gateId: gate.id, toStage: stage.id };
  }

  // No gate -> record transition and advance the ticket to the next stage.
  const transitionId = newId('btr');
  await db.insert(blueprintTransitions).values({
    id: transitionId,
    ticketId: run.ticketId,
    runId: run.id,
    blueprintId: bpRow.id,
    blueprintVersion: run.blueprintVersion ?? bpRow.version,
    fromStage: stage.id,
    toStage: decision.toStage,
    worker: run.blueprintWorker ?? stage.worker,
    ruleMatched: decision.ruleMatched,
    reason: decision.reason,
    summary: output?.summary ?? null,
    artifact: output?.artifact ?? null,
    overridden: decision.overridden,
    gateId: null,
    durationMs,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    createdAt: now,
  });

  if (decision.toStage === 'end') {
    await db.update(tickets).set({
      blueprintStage: 'end',
      blueprintStageEnteredAt: now,
      updatedAt: now,
    }).where(eq(tickets.id, run.ticketId));
    return { gated: false, toStage: 'end', transitionId };
  }

  // Advance to the next blueprint stage and requeue strictly after this run so automation picks it up immediately.
  const nextRequeue = new Date(Math.max(now.getTime(), (run.createdAt.getTime() + 1000)));
  await db.update(tickets).set({
    stage: 'intake',
    blueprintStage: decision.toStage,
    blueprintStageEnteredAt: now,
    requeuedAt: nextRequeue,
    updatedAt: now,
  }).where(eq(tickets.id, run.ticketId));
  await enqueuePickup(`blueprint:${stage.id}->${decision.toStage}`).catch(() => {});
  return { gated: false, toStage: decision.toStage, transitionId };
}

/**
 * Human decision on a pending blueprint gate (approve, request changes, or reject).
 * Transitions the ticket according to the blueprint's semantic rules and enqueues next-stage pickup.
 */
export async function decideBlueprintGate(db: Db, input: {
  gateId: string;
  decision: GateDecision;
  feedback?: string;
  userId: string;
}) {
  const gate = await db.select().from(blueprintGates).where(eq(blueprintGates.id, input.gateId)).get();
  if (!gate) throw new Error('Gate not found.');
  if (gate.status !== 'pending') throw new Error(`Gate is already ${gate.status}.`);

  const now = new Date();
  const feedback = input.feedback?.trim().slice(0, 4000) || null;
  const loaded = gate.blueprintId ? await getBlueprintById(db, gate.blueprintId) : null;
  const route = loaded
    ? resolveGateOutcomeTransition(loaded.resolved, gate.stage, input.decision, gate.targetStage)
    : { toStage: input.decision === 'approved' ? (gate.targetStage ?? 'end') : input.decision === 'changes_requested' ? gate.stage : 'end', ruleMatched: null };

  const [updated] = await db.update(blueprintGates).set({
    status: input.decision,
    feedback,
    decidedByUserId: input.userId,
    decidedAt: now,
  }).where(and(eq(blueprintGates.id, gate.id), eq(blueprintGates.status, 'pending'))).returning();
  if (!updated) throw new Error('Gate was already decided.');

  const transitionId = newId('btr');
  const gateWaitMs = Math.max(0, now.getTime() - gate.createdAt.getTime());
  await db.insert(blueprintTransitions).values({
    id: transitionId,
    ticketId: gate.ticketId,
    runId: gate.runId,
    blueprintId: gate.blueprintId,
    blueprintVersion: loaded?.row.version ?? null,
    fromStage: gate.stage,
    toStage: route.toStage,
    worker: loaded?.resolved.stages[gate.stage]?.worker ?? null,
    ruleMatched: route.ruleMatched,
    reason: feedback ? `Gate ${input.decision}: ${feedback}` : `Gate ${input.decision} by reviewer.`,
    summary: null,
    artifact: gate.artifact,
    overridden: false,
    gateId: gate.id,
    durationMs: gateWaitMs,
    inputTokens: 0,
    outputTokens: 0,
    createdAt: now,
  });

  // Ensure next stage can be picked up immediately (watermark strictly after latest run).
  const latestRun = await db.select({ createdAt: runs.createdAt }).from(runs)
    .where(eq(runs.ticketId, gate.ticketId))
    .orderBy(desc(runs.createdAt)).get();
  const requeuedAt = new Date(Math.max(now.getTime(), latestRun ? latestRun.createdAt.getTime() + 1000 : 0));

  if (route.toStage === 'end') {
    await db.update(tickets).set({
      stage: input.decision === 'rejected' ? 'intake' : 'review',
      blueprintStage: 'end',
      blueprintStageEnteredAt: now,
      updatedAt: now,
    }).where(eq(tickets.id, gate.ticketId));
  } else {
    await db.update(tickets).set({
      stage: 'intake',
      blueprintStage: route.toStage,
      blueprintStageEnteredAt: now,
      requeuedAt,
      updatedAt: now,
    }).where(eq(tickets.id, gate.ticketId));
    await enqueuePickup(`gate:${gate.id}->${route.toStage}`).catch(() => {});
  }

  return { gate: updated, toStage: route.toStage, transitionId };
}

/**
 * Foreman / human override: jump a ticket directly to a specific blueprint stage (or 'end'),
 * recording `overridden: true` and the rationale in the transition ledger.
 */
export async function overrideTicketBlueprintStage(db: Db, input: {
  ticketId: string;
  toStage: string;
  reason: string;
  userId: string;
}) {
  const ticket = await db.select().from(tickets).where(eq(tickets.id, input.ticketId)).get();
  if (!ticket) throw new Error('Ticket not found.');
  const activeRun = await db.select({ id: runs.id }).from(runs)
    .where(and(eq(runs.ticketId, ticket.id), eq(runs.status, 'running'))).get();
  if (activeRun) throw new Error('Stop the active run before changing the ticket\'s blueprint stage.');

  const loaded = await getProjectBlueprint(db, ticket.projectId);
  if (!loaded || loaded.resolved.isDynamic) {
    throw new Error('This project does not have an active staged blueprint.');
  }
  const target = input.toStage.trim();
  if (target !== 'end' && !loaded.resolved.stages[target]) {
    throw new Error(`Stage "${target}" does not exist in blueprint "${loaded.resolved.name}".`);
  }
  const reason = input.reason.trim().slice(0, 1500) || `Manual stage override to "${target}".`;
  const now = new Date();
  const fromStage = ticket.blueprintStage ?? initialBlueprintStage(loaded.resolved);

  // Dismiss any pending gates for this ticket since a person explicitly routed it elsewhere.
  await db.update(blueprintGates).set({
    status: 'approved',
    feedback: `Superseded by manual override to "${target}": ${reason}`,
    decidedByUserId: input.userId,
    decidedAt: now,
  }).where(and(eq(blueprintGates.ticketId, ticket.id), eq(blueprintGates.status, 'pending')));

  const transitionId = newId('btr');
  await db.insert(blueprintTransitions).values({
    id: transitionId,
    ticketId: ticket.id,
    runId: null,
    blueprintId: loaded.row.id,
    blueprintVersion: loaded.row.version,
    fromStage,
    toStage: target,
    worker: null,
    ruleMatched: null,
    reason,
    summary: null,
    artifact: null,
    overridden: true,
    gateId: null,
    durationMs: ticket.blueprintStageEnteredAt ? Math.max(0, now.getTime() - ticket.blueprintStageEnteredAt.getTime()) : null,
    inputTokens: 0,
    outputTokens: 0,
    createdAt: now,
  });

  const latestRun = await db.select({ createdAt: runs.createdAt }).from(runs)
    .where(eq(runs.ticketId, ticket.id))
    .orderBy(desc(runs.createdAt)).get();
  const requeuedAt = new Date(Math.max(now.getTime(), latestRun ? latestRun.createdAt.getTime() + 1000 : 0));

  await db.update(tickets).set({
    blueprintStage: target,
    blueprintStageEnteredAt: now,
    ...(target !== 'end' ? { stage: 'intake', requeuedAt } : {}),
    updatedAt: now,
  }).where(eq(tickets.id, ticket.id));

  if (target !== 'end') await enqueuePickup(`override:${ticket.id}->${target}`).catch(() => {});
  return { ticketId: ticket.id, fromStage, toStage: target, transitionId };
}

/** Load live stage queues, throughput, gate stats, bottlenecks, and version benchmarks for a blueprint. */
export async function getBlueprintMetrics(db: Db, blueprintId: string, now = new Date()) {
  const loaded = await getBlueprintById(db, blueprintId);
  if (!loaded) return null;
  const { row, resolved } = loaded;

  const [transitions, gates, attachedProjects] = await Promise.all([
    db.select().from(blueprintTransitions)
      .where(eq(blueprintTransitions.blueprintId, row.id))
      .orderBy(desc(blueprintTransitions.createdAt))
      .limit(2000)
      .all(),
    db.select().from(blueprintGates)
      .where(eq(blueprintGates.blueprintId, row.id))
      .orderBy(desc(blueprintGates.createdAt))
      .limit(1000)
      .all(),
    db.select({ id: projects.id, repo: projects.repoFullName })
      .from(projects)
      .where(and(eq(projects.status, 'active'), eq(projects.blueprintId, row.id)))
      .all(),
  ]);

  const projectIds = attachedProjects.map((p) => p.id);
  const liveItems: LiveTicketInStage[] = [];
  if (projectIds.length && !resolved.isDynamic) {
    const entryStage = initialBlueprintStage(resolved);
    const openTickets = await db.select({
      ticket: tickets,
      repo: projects.repoFullName,
      latestStatus: sql<string | null>`(select status from runs r where r.ticket_id = ${tickets.id} order by r.created_at desc, r.id desc limit 1)`,
      pendingGate: sql<number>`exists (select 1 from blueprint_gates g where g.ticket_id = ${tickets.id} and g.status = 'pending')`,
    })
      .from(tickets)
      .innerJoin(projects, eq(tickets.projectId, projects.id))
      .where(and(inArray(tickets.projectId, projectIds), eq(tickets.githubState, 'open'), sql`${tickets.stage} <> 'done'`))
      .all();

    for (const item of openTickets) {
      const stageId = item.ticket.blueprintStage ?? entryStage;
      if (!stageId || stageId === 'end' || !resolved.stages[stageId]) continue;
      const state: LiveTicketInStage['state'] = item.pendingGate
        ? 'gate'
        : item.latestStatus === 'running' || item.ticket.stage === 'in_progress'
          ? 'running'
          : item.latestStatus === 'failed'
            ? 'attention'
            : 'queued';
      liveItems.push({
        ticketId: item.ticket.id,
        number: item.ticket.githubIssueNumber,
        title: item.ticket.title,
        repo: item.repo,
        stage: stageId,
        state,
        enteredAt: item.ticket.blueprintStageEnteredAt ?? item.ticket.createdAt,
      });
    }
  }

  return computeBlueprintMetrics(resolved, transitions, gates, liveItems, now);
}

/** Recent transition history for a single ticket (for the ticket/run details view & MCP). */
export async function ticketBlueprintHistory(db: Db, ticketId: string, limit = 30) {
  return db.select().from(blueprintTransitions)
    .where(eq(blueprintTransitions.ticketId, ticketId))
    .orderBy(desc(blueprintTransitions.createdAt))
    .limit(limit)
    .all();
}
