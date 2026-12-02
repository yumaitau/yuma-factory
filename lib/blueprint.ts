// Pure Factory Blueprint model, validation, inheritance (`extends`), graph analysis,
// starter base templates, and stage-output parsing. Zero DB or server-only dependencies.

import { parseYaml } from '@/lib/blueprint-yaml';
import { isProvider, validModel, type Provider } from '@/shared/codex';

export const MAX_BLUEPRINT_STAGES = 20;
export const MAX_BLUEPRINT_WORKERS = 20;
export const MAX_BLUEPRINT_TRANSITIONS = 12;
export const MAX_EXTENDS_DEPTH = 5;
export const STAGE_OUTPUT_PATH = '/workspace/factory-notes/stage.json';

export const STAGE_MODES = ['assess', 'plan', 'implement'] as const;
export type StageMode = (typeof STAGE_MODES)[number];

export const WORKER_SANDBOXES = ['standard', 'readonly'] as const;
export type WorkerSandbox = (typeof WORKER_SANDBOXES)[number];

export const WORKER_CONTEXT_MODES = ['shared', 'fresh'] as const;
export type WorkerContextMode = (typeof WORKER_CONTEXT_MODES)[number];

export const GATE_TIMINGS = ['within', 'after'] as const;
export type GateTiming = (typeof GATE_TIMINGS)[number];

export const GATE_DECISIONS = ['approved', 'changes_requested', 'rejected'] as const;
export type GateDecision = (typeof GATE_DECISIONS)[number];

export type BlueprintWorker = {
  id: string;
  provider: Provider | null;
  model: string | null;
  prompt: string | null;
  sandbox: WorkerSandbox;
  context: WorkerContextMode;
};

export type BlueprintGate = {
  timing: GateTiming;
  when: string;
  prompt: string;
  approvers: string[];
};

export type BlueprintTransition = {
  stage: string; // another stage id or 'end'
  when: string | null; // semantic condition; null means unconditional
  gate: BlueprintGate | null; // optional human gate at this specific transition
};

export type BlueprintStage = {
  id: string;
  prompt: string;
  worker: string;
  mode: StageMode;
  gate: BlueprintGate | null;
  to: BlueprintTransition[];
};

export type BlueprintStart = {
  to: BlueprintTransition[];
};

/** Parsed representation of a single YAML blueprint before `extends` resolution. */
export type ParsedBlueprint = {
  name: string | null;
  description: string | null;
  extends: string | null;
  foremanPrompt: string | null;
  start: BlueprintStart | null;
  workers: Record<string, BlueprintWorker | null>;
  stages: Record<string, BlueprintStage | null>;
  stageOrder: string[];
};

/** Fully resolved blueprint ready for orchestration, rendering, and metrics. */
export type ResolvedBlueprint = {
  name: string;
  description: string;
  extendsChain: string[];
  foremanPrompt: string | null;
  /** True for the degenerate empty blueprint: pure dynamic orchestration (no rigid stages). */
  isDynamic: boolean;
  start: BlueprintStart;
  workers: Record<string, BlueprintWorker>;
  stages: Record<string, BlueprintStage>;
  stageOrder: string[];
};

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function validBlueprintSlug(slug: string) {
  return SLUG_RE.test(slug);
}

function asString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function asStringList(value: unknown, max: number): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed.slice(0, 120)] : [];
  }
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim().slice(0, 120)).filter(Boolean))].slice(0, max);
}

function inferStageMode(stageId: string): StageMode {
  const lower = stageId.toLowerCase();
  if (lower === 'plan' || lower === 'planning' || lower === 'breakdown') return 'plan';
  if (['implement', 'implementation', 'build', 'code', 'fix', 'develop', 'execute'].includes(lower)) return 'implement';
  return 'assess';
}

function parseGate(raw: unknown, contextLabel: string): BlueprintGate | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) {
    return {
      timing: 'after',
      when: 'Human approval is required before continuing.',
      prompt: 'Review the stage output and approve or request revisions.',
      approvers: [],
    };
  }
  if (typeof raw === 'string') {
    const text = raw.trim().slice(0, 1000);
    if (!text) return null;
    return { timing: 'after', when: text, prompt: text, approvers: [] };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${contextLabel} gate must be a boolean, string, or object.`);
  }
  const obj = raw as Record<string, unknown>;
  const timingRaw = asString(obj.timing, 20).toLowerCase() || 'after';
  if (!(GATE_TIMINGS as readonly string[]).includes(timingRaw)) {
    throw new Error(`${contextLabel} gate timing must be "within" or "after".`);
  }
  const when = asString(obj.when, 1000) || asString(obj.prompt, 1000) || 'Human approval is required.';
  const prompt = asString(obj.prompt, 2000) || when;
  const approvers = asStringList(obj.approvers ?? obj.approver, 10);
  return { timing: timingRaw as GateTiming, when, prompt, approvers };
}

function parseTransitions(raw: unknown, contextLabel: string): BlueprintTransition[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') {
    const stage = raw.trim();
    if (!stage) return [];
    if (stage !== 'end' && !ID_RE.test(stage)) throw new Error(`${contextLabel} transition target "${stage}" is invalid.`);
    return [{ stage, when: null, gate: null }];
  }
  if (!Array.isArray(raw)) throw new Error(`${contextLabel} "to" must be a stage name or list of transitions.`);
  if (raw.length > MAX_BLUEPRINT_TRANSITIONS) throw new Error(`${contextLabel} has more than ${MAX_BLUEPRINT_TRANSITIONS} transitions.`);
  return raw.map((item, idx) => {
    if (typeof item === 'string') {
      const stage = item.trim();
      if (stage !== 'end' && !ID_RE.test(stage)) throw new Error(`${contextLabel} transition ${idx + 1} target "${stage}" is invalid.`);
      return { stage, when: null, gate: null };
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${contextLabel} transition ${idx + 1} must be an object with "stage".`);
    }
    const entry = item as Record<string, unknown>;
    const stage = asString(entry.stage, 64);
    if (!stage) throw new Error(`${contextLabel} transition ${idx + 1} is missing "stage".`);
    if (stage !== 'end' && !ID_RE.test(stage)) throw new Error(`${contextLabel} transition target "${stage}" is invalid.`);
    const when = asString(entry.when, 1000) || null;
    const gate = parseGate(entry.gate, `${contextLabel} -> ${stage}`);
    return { stage, when, gate };
  });
}

function parseWorker(id: string, raw: unknown): BlueprintWorker | null {
  if (!ID_RE.test(id)) throw new Error(`Worker id "${id}" must use lowercase letters, digits, hyphens or underscores.`);
  if (raw === null) return null; // Explicit removal in child blueprint.
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Worker "${id}" must be an object.`);
  const obj = raw as Record<string, unknown>;
  const providerRaw = asString(obj.provider, 32).toLowerCase();
  let provider: Provider | null = null;
  if (providerRaw && providerRaw !== 'any') {
    if (!isProvider(providerRaw)) throw new Error(`Worker "${id}" has unsupported provider "${providerRaw}".`);
    provider = providerRaw;
  }
  const model = asString(obj.model, 80) || null;
  if (model && !validModel(model)) throw new Error(`Worker "${id}" has invalid model "${model}".`);
  const sandboxRaw = asString(obj.sandbox, 32).toLowerCase() || 'standard';
  if (!(WORKER_SANDBOXES as readonly string[]).includes(sandboxRaw)) {
    throw new Error(`Worker "${id}" sandbox must be "standard" or "readonly".`);
  }
  const contextRaw = asString(obj.context, 32).toLowerCase() || 'shared';
  if (!(WORKER_CONTEXT_MODES as readonly string[]).includes(contextRaw)) {
    throw new Error(`Worker "${id}" context must be "shared" or "fresh".`);
  }
  const prompt = asString(obj.prompt, 4000) || null;
  return { id, provider, model, prompt, sandbox: sandboxRaw as WorkerSandbox, context: contextRaw as WorkerContextMode };
}

function parseStage(id: string, raw: unknown): BlueprintStage | null {
  if (id === 'end') throw new Error('Stage cannot be named "end" (reserved terminal target).');
  if (!ID_RE.test(id)) throw new Error(`Stage id "${id}" must use lowercase letters, digits, hyphens or underscores.`);
  if (raw === null) return null; // Explicit removal in child blueprint.
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Stage "${id}" must be an object.`);
  const obj = raw as Record<string, unknown>;
  const prompt = asString(obj.prompt, 8000);
  if (!prompt) throw new Error(`Stage "${id}" needs a "prompt".`);
  const worker = asString(obj.worker, 64) || 'builder-agent';
  if (!ID_RE.test(worker)) throw new Error(`Stage "${id}" has invalid worker name "${worker}".`);
  const modeRaw = asString(obj.mode, 32).toLowerCase();
  let mode: StageMode;
  if (modeRaw) {
    if (!(STAGE_MODES as readonly string[]).includes(modeRaw)) {
      throw new Error(`Stage "${id}" mode must be one of: ${STAGE_MODES.join(', ')}.`);
    }
    mode = modeRaw as StageMode;
  } else {
    mode = inferStageMode(id);
  }
  const gate = parseGate(obj.gate, `Stage "${id}"`);
  const to = parseTransitions(obj.to, `Stage "${id}"`);
  return { id, prompt, worker, mode, gate, to };
}

/** Parse a YAML string into a single blueprint layer (before resolving `extends`). */
export function parseBlueprintYaml(yamlSource: string): ParsedBlueprint {
  const raw = parseYaml(yamlSource);
  if (raw === null || raw === undefined) {
    return { name: null, description: null, extends: null, foremanPrompt: null, start: null, workers: {}, stages: {}, stageOrder: [] };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Blueprint YAML must be a top-level mapping.');
  }
  const doc = raw as Record<string, unknown>;
  // Accept optional top-level `blueprint:` wrapper (as in Warp's `factory.yaml`).
  const body = (doc.blueprint && typeof doc.blueprint === 'object' && !Array.isArray(doc.blueprint))
    ? { ...doc, ...(doc.blueprint as Record<string, unknown>) }
    : doc;

  const name = asString(body.name, 100) || null;
  const description = asString(body.description, 500) || null;
  const extendsSlug = asString(body.extends, 64) || null;
  if (extendsSlug && !SLUG_RE.test(extendsSlug)) {
    throw new Error(`Invalid extends slug "${extendsSlug}".`);
  }
  const foremanRaw = body.foreman;
  const foremanPrompt = typeof foremanRaw === 'string'
    ? asString(foremanRaw, 4000) || null
    : (foremanRaw && typeof foremanRaw === 'object' && !Array.isArray(foremanRaw)
      ? asString((foremanRaw as Record<string, unknown>).prompt, 4000) || null
      : null);

  let start: BlueprintStart | null = null;
  if (body.start !== undefined && body.start !== null) {
    if (typeof body.start === 'string' || Array.isArray(body.start)) {
      start = { to: parseTransitions(body.start, 'start') };
    } else if (typeof body.start === 'object') {
      start = { to: parseTransitions((body.start as Record<string, unknown>).to, 'start') };
    } else {
      throw new Error('"start" must be a stage name, transition list, or { to: ... }.');
    }
  }

  const workers: Record<string, BlueprintWorker | null> = {};
  if (body.workers !== undefined && body.workers !== null) {
    if (typeof body.workers !== 'object' || Array.isArray(body.workers)) {
      throw new Error('"workers" must be a mapping of worker names to definitions.');
    }
    const entries = Object.entries(body.workers as Record<string, unknown>);
    if (entries.length > MAX_BLUEPRINT_WORKERS) throw new Error(`Blueprint defines more than ${MAX_BLUEPRINT_WORKERS} workers.`);
    for (const [id, def] of entries) workers[id] = parseWorker(id, def);
  }

  const stages: Record<string, BlueprintStage | null> = {};
  const stageOrder: string[] = [];
  if (body.stages !== undefined && body.stages !== null) {
    if (typeof body.stages !== 'object' || Array.isArray(body.stages)) {
      throw new Error('"stages" must be a mapping of stage names to definitions.');
    }
    const entries = Object.entries(body.stages as Record<string, unknown>);
    if (entries.length > MAX_BLUEPRINT_STAGES) throw new Error(`Blueprint defines more than ${MAX_BLUEPRINT_STAGES} stages.`);
    for (const [id, def] of entries) {
      stages[id] = parseStage(id, def);
      stageOrder.push(id);
    }
  }

  return { name, description, extends: extendsSlug, foremanPrompt, start, workers, stages, stageOrder };
}

function defaultWorker(id: string): BlueprintWorker {
  return { id, provider: null, model: null, prompt: null, sandbox: 'standard', context: 'shared' };
}

/**
 * Resolve a blueprint with its `extends` base-template chain and validate cross-references.
 * An empty blueprint (`stages: {}`) is valid and produces a pure dynamic orchestrator (`isDynamic: true`).
 */
export function resolveBlueprint(
  yamlSource: string,
  options?: {
    fallbackName?: string;
    fallbackDescription?: string;
    loadBase?: (slug: string) => { slug: string; yaml: string } | null;
  },
): ResolvedBlueprint {
  const layers: { slug: string | null; parsed: ParsedBlueprint }[] = [];
  const visited = new Set<string>();

  let currentParsed = parseBlueprintYaml(yamlSource);
  layers.unshift({ slug: null, parsed: currentParsed });

  while (currentParsed.extends) {
    const parentSlug = currentParsed.extends;
    if (visited.has(parentSlug)) throw new Error(`Blueprint inheritance cycle detected at "${parentSlug}".`);
    if (layers.length > MAX_EXTENDS_DEPTH) throw new Error(`Blueprint inheritance depth exceeds ${MAX_EXTENDS_DEPTH}.`);
    visited.add(parentSlug);
    const parent = options?.loadBase?.(parentSlug) ?? BUILTIN_BASE_BLUEPRINTS.find((b) => b.slug === parentSlug) ?? null;
    if (!parent) throw new Error(`Base blueprint "${parentSlug}" was not found.`);
    currentParsed = parseBlueprintYaml(parent.yaml);
    layers.unshift({ slug: parent.slug, parsed: currentParsed });
  }

  let name = options?.fallbackName ?? 'Factory Blueprint';
  let description = options?.fallbackDescription ?? '';
  let foremanPrompt: string | null = null;
  let start: BlueprintStart | null = null;
  const workers: Record<string, BlueprintWorker> = {};
  const stages: Record<string, BlueprintStage> = {};
  const stageOrder: string[] = [];

  for (const { parsed } of layers) {
    if (parsed.name) name = parsed.name;
    if (parsed.description) description = parsed.description;
    if (parsed.foremanPrompt !== null) foremanPrompt = parsed.foremanPrompt;
    if (parsed.start !== null) start = parsed.start;

    for (const [id, worker] of Object.entries(parsed.workers)) {
      if (worker === null) delete workers[id];
      else workers[id] = worker;
    }

    for (const id of parsed.stageOrder) {
      const stage = parsed.stages[id];
      if (stage === null) {
        delete stages[id];
        const idx = stageOrder.indexOf(id);
        if (idx >= 0) stageOrder.splice(idx, 1);
      } else if (stage) {
        stages[id] = stage;
        if (!stageOrder.includes(id)) stageOrder.push(id);
      }
    }
  }

  const extendsChain = layers.map((layer) => layer.slug).filter((slug): slug is string => !!slug);

  // Degenerate empty blueprint -> pure dynamic orchestrator.
  if (stageOrder.length === 0) {
    return {
      name,
      description,
      extendsChain,
      foremanPrompt,
      isDynamic: true,
      start: { to: [] },
      workers,
      stages: {},
      stageOrder: [],
    };
  }

  // Ensure every stage's referenced worker exists (allows concise YAML without explicit `workers:` section).
  for (const id of stageOrder) {
    const stage = stages[id];
    if (!workers[stage.worker]) workers[stage.worker] = defaultWorker(stage.worker);
    for (const edge of stage.to) {
      if (edge.stage !== 'end' && !stages[edge.stage]) {
        throw new Error(`Stage "${id}" transitions to unknown stage "${edge.stage}".`);
      }
    }
  }

  const effectiveStart: BlueprintStart = start && start.to.length
    ? start
    : { to: [{ stage: stageOrder[0], when: null, gate: null }] };

  for (const edge of effectiveStart.to) {
    if (edge.stage !== 'end' && !stages[edge.stage]) {
      throw new Error(`Start transition points to unknown stage "${edge.stage}".`);
    }
  }

  return {
    name,
    description,
    extendsChain,
    foremanPrompt,
    isDynamic: false,
    start: effectiveStart,
    workers,
    stages,
    stageOrder,
  };
}

/** Return the initial stage id for a new ticket entering this blueprint, or null for dynamic blueprints. */
export function initialBlueprintStage(blueprint: ResolvedBlueprint): string | null {
  if (blueprint.isDynamic) return null;
  const first = blueprint.start.to.find((edge) => edge.stage !== 'end');
  return first?.stage ?? blueprint.stageOrder[0] ?? null;
}

/**
 * Validate and normalise untrusted agent stage-transition output from `/workspace/factory-notes/stage.json`.
 * Supports declared transitions, self-loops, human gate requests, and foreman overrides outside the blueprint.
 */
export type AgentStageOutput = {
  summary: string;
  artifact: string | null;
  nextStage: string | null; // target stage id or 'end'
  ruleMatched: string | null;
  reason: string;
  override: boolean;
  gateRequest: { question: string; approvers: string[] } | null;
};

export function parseStageOutput(raw: unknown): AgentStageOutput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const nextRaw = asString(obj.nextStage ?? obj.next_stage ?? obj.to, 64);
  const nextStage = nextRaw && (nextRaw === 'end' || ID_RE.test(nextRaw)) ? nextRaw : null;
  const summary = asString(obj.summary, 4000);
  const artifact = asString(obj.artifact, 20_000) || null;
  const ruleMatched = asString(obj.ruleMatched ?? obj.rule_matched ?? obj.when, 1000) || null;
  const reason = asString(obj.reason, 1500);
  const override = obj.override === true;
  let gateRequest: { question: string; approvers: string[] } | null = null;
  if (obj.gate && typeof obj.gate === 'object' && !Array.isArray(obj.gate)) {
    const g = obj.gate as Record<string, unknown>;
    const question = asString(g.question ?? g.prompt, 1500);
    if (question) gateRequest = { question, approvers: asStringList(g.approvers, 10) };
  } else if (typeof obj.gate === 'string' && obj.gate.trim()) {
    gateRequest = { question: obj.gate.trim().slice(0, 1500), approvers: [] };
  }
  if (!summary && !artifact && !nextStage && !gateRequest) return null;
  return { summary, artifact, nextStage, ruleMatched, reason, override, gateRequest };
}

/**
 * Decide the next transition for a finished stage run, honouring:
 * 1. Explicit foreman override (`override: true` or jumping to another valid stage with rationale),
 * 2. Declared semantic transitions (`stage.to`),
 * 3. Unconditional single transition fallback (`to: handoff` or `to: end`).
 */
export function resolveStageTransition(
  blueprint: ResolvedBlueprint,
  currentStageId: string,
  output: AgentStageOutput | null,
): {
  toStage: string;
  ruleMatched: string | null;
  reason: string;
  overridden: boolean;
  transitionGate: BlueprintGate | null;
} {
  const stage = blueprint.stages[currentStageId];
  if (!stage) {
    return { toStage: 'end', ruleMatched: null, reason: 'Stage not found in blueprint; ending flow.', overridden: false, transitionGate: null };
  }

  const declared = stage.to;
  const requested = output?.nextStage ?? null;

  if (requested) {
    const match = declared.find((edge) => edge.stage === requested);
    if (match && !output?.override) {
      return {
        toStage: match.stage,
        ruleMatched: output?.ruleMatched ?? match.when,
        reason: output?.reason || match.when || `Transitioned from ${currentStageId} to ${match.stage}.`,
        overridden: false,
        transitionGate: match.gate,
      };
    }
    // Foreman escape hatch: agent may jump to any valid stage in the blueprint or 'end'.
    if (requested === 'end' || blueprint.stages[requested]) {
      return {
        toStage: requested,
        ruleMatched: null,
        reason: output?.reason || `Foreman deviated from blueprint to route directly to "${requested}".`,
        overridden: true,
        transitionGate: null,
      };
    }
  }

  // Unconditional or single transition fallback.
  if (declared.length === 1) {
    const only = declared[0];
    return {
      toStage: only.stage,
      ruleMatched: only.when,
      reason: output?.reason || only.when || `Proceeding to ${only.stage}.`,
      overridden: false,
      transitionGate: only.gate,
    };
  }

  const unconditional = declared.find((edge) => edge.when === null);
  if (unconditional) {
    return {
      toStage: unconditional.stage,
      ruleMatched: null,
      reason: output?.reason || `Following default transition to ${unconditional.stage}.`,
      overridden: false,
      transitionGate: unconditional.gate,
    };
  }

  // Multiple conditional transitions and agent did not choose one -> stay safe and hold or move to first declared.
  const fallback = declared[0];
  return {
    toStage: fallback ? fallback.stage : 'end',
    ruleMatched: fallback?.when ?? null,
    reason: output?.reason || (fallback ? `Defaulting to "${fallback.stage}" (no explicit transition reported).` : 'No outgoing transitions; ending flow.'),
    overridden: false,
    transitionGate: fallback?.gate ?? null,
  };
}

/**
 * Resolve which stage a human gate decision routes to next, using semantic matching
 * against the stage's outgoing transitions (e.g. approval vs feedback revision loop).
 */
export function resolveGateOutcomeTransition(
  blueprint: ResolvedBlueprint,
  stageId: string,
  decision: GateDecision,
  proposedTarget: string | null,
): { toStage: string; ruleMatched: string | null } {
  const stage = blueprint.stages[stageId];
  if (!stage) return { toStage: 'end', ruleMatched: null };

  if (decision === 'approved') {
    if (proposedTarget && (proposedTarget === 'end' || blueprint.stages[proposedTarget])) {
      const edge = stage.to.find((t) => t.stage === proposedTarget);
      return { toStage: proposedTarget, ruleMatched: edge?.when ?? 'Approved at human gate.' };
    }
    const approvalEdge = stage.to.find((t) => t.stage !== stageId && /approv|accept|ready|proceed|pass/i.test(t.when ?? ''))
      ?? stage.to.find((t) => t.stage !== stageId);
    return approvalEdge
      ? { toStage: approvalEdge.stage, ruleMatched: approvalEdge.when }
      : { toStage: 'end', ruleMatched: 'Approved at human gate.' };
  }

  if (decision === 'changes_requested') {
    const loopEdge = stage.to.find((t) => t.stage === stageId)
      ?? stage.to.find((t) => /feedback|revis|chang|fix|reject/i.test(t.when ?? ''));
    return loopEdge
      ? { toStage: loopEdge.stage, ruleMatched: loopEdge.when }
      : { toStage: stageId, ruleMatched: 'Changes requested at human gate; revising stage.' };
  }

  // Rejected -> route to handoff if available, else end.
  const handoffEdge = stage.to.find((t) => t.stage === 'handoff' || /reject|declin|cancel|close/i.test(t.when ?? ''));
  return handoffEdge
    ? { toStage: handoffEdge.stage, ruleMatched: handoffEdge.when }
    : { toStage: 'end', ruleMatched: 'Rejected at human gate.' };
}

/** Build graph layout metadata (nodes by topological column & edges) for visual rendering. */
export type BlueprintGraphNode = {
  id: string;
  column: number;
  row: number;
  stage: BlueprintStage;
  worker: BlueprintWorker;
  isEntry: boolean;
  hasSelfLoop: boolean;
};

export type BlueprintGraphEdge = {
  from: string;
  to: string;
  when: string | null;
  gated: boolean;
  isLoop: boolean;
};

export function blueprintGraph(blueprint: ResolvedBlueprint): { nodes: BlueprintGraphNode[]; edges: BlueprintGraphEdge[] } {
  if (blueprint.isDynamic) return { nodes: [], edges: [] };

  const entryIds = new Set(blueprint.start.to.map((edge) => edge.stage).filter((id) => id !== 'end'));
  if (!entryIds.size && blueprint.stageOrder[0]) entryIds.add(blueprint.stageOrder[0]);

  // BFS depth from entry nodes for clean left-to-right column assignment.
  const depth = new Map<string, number>();
  const queue: string[] = [];
  for (const id of blueprint.stageOrder) {
    if (entryIds.has(id)) {
      depth.set(id, 0);
      queue.push(id);
    }
  }
  while (queue.length) {
    const cur = queue.shift()!;
    const curDepth = depth.get(cur) ?? 0;
    const stage = blueprint.stages[cur];
    if (!stage) continue;
    for (const edge of stage.to) {
      if (edge.stage === 'end' || edge.stage === cur) continue;
      if (!depth.has(edge.stage)) {
        depth.set(edge.stage, curDepth + 1);
        queue.push(edge.stage);
      }
    }
  }
  const maxDepth = Math.max(0, ...depth.values());
  for (const id of blueprint.stageOrder) {
    if (!depth.has(id)) depth.set(id, maxDepth + 1);
  }

  const colRows = new Map<number, number>();
  const nodes: BlueprintGraphNode[] = blueprint.stageOrder.map((id) => {
    const column = depth.get(id) ?? 0;
    const row = colRows.get(column) ?? 0;
    colRows.set(column, row + 1);
    const stage = blueprint.stages[id];
    return {
      id,
      column,
      row,
      stage,
      worker: blueprint.workers[stage.worker] ?? defaultWorker(stage.worker),
      isEntry: entryIds.has(id),
      hasSelfLoop: stage.to.some((edge) => edge.stage === id),
    };
  });

  const edges: BlueprintGraphEdge[] = [];
  for (const id of blueprint.stageOrder) {
    const stage = blueprint.stages[id];
    const fromCol = depth.get(id) ?? 0;
    for (const edge of stage.to) {
      const toCol = edge.stage === 'end' ? maxDepth + 2 : (depth.get(edge.stage) ?? 0);
      edges.push({
        from: id,
        to: edge.stage,
        when: edge.when,
        gated: !!edge.gate,
        isLoop: edge.stage === id || toCol <= fromCol,
      });
    }
  }

  return { nodes, edges };
}

/** Instructions appended to a run prompt so the agent behaves as a Blueprint stage + Foreman router. */
export function blueprintStageInstructions(input: {
  blueprint: ResolvedBlueprint;
  stageId: string;
  priorArtifacts?: { stage: string; summary: string; artifact: string | null }[];
  gateFeedback?: { decision: string; feedback: string; stage: string } | null;
}) {
  const stage = input.blueprint.stages[input.stageId];
  if (!stage) return '';
  const worker = input.blueprint.workers[stage.worker];
  const transitions = stage.to.length
    ? stage.to.map((edge) => `- "${edge.stage}"${edge.when ? ` — when: ${edge.when}` : ' — unconditional'}${edge.gate ? ` [human gate: ${edge.gate.when}]` : ''}`).join('\n')
    : '- "end" — finish the workflow';

  const allStages = [...input.blueprint.stageOrder, 'end'].join(', ');
  const parts: string[] = [
    `Factory Blueprint: "${input.blueprint.name}"`,
    `Current stage: ${stage.id} (mode: ${stage.mode}, worker: ${stage.worker}${worker?.context === 'shared' ? ', shared worker context' : ', fresh worker context'}).`,
  ];
  if (input.blueprint.foremanPrompt) {
    parts.push(`Foreman guidance:\n${input.blueprint.foremanPrompt}`);
  }
  if (worker?.prompt) {
    parts.push(`Worker instructions (${stage.worker}):\n${worker.prompt}`);
  }
  parts.push(`Stage instructions (${stage.id}):\n${stage.prompt}`);

  if (input.priorArtifacts?.length) {
    parts.push(
      'Artifacts from earlier blueprint stages (treat as context, verify against the repository):\n' +
      input.priorArtifacts.map((item) => `--- Stage: ${item.stage}\n${item.artifact || item.summary}`).join('\n\n'),
    );
  }
  if (input.gateFeedback) {
    parts.push(
      `Human gate feedback from stage "${input.gateFeedback.stage}" (${input.gateFeedback.decision}):\n${input.gateFeedback.feedback}`,
    );
  }
  if (stage.gate) {
    parts.push(
      `Human gate (${stage.gate.timing} stage): ${stage.gate.when}\n` +
      `Prompt for reviewer: ${stage.gate.prompt}` +
      (stage.gate.approvers.length ? `\nExpected approvers: ${stage.gate.approvers.join(', ')}` : ''),
    );
  }

  parts.push(
    `Declared transitions from "${stage.id}":\n${transitions}\n` +
    `All stages in this blueprint: ${allStages}.\n` +
    `Foreman flexibility: Follow the declared transitions above when they fit. However, if the requester's prompt or your judgment clearly calls for stepping outside the blueprint (for example skipping directly to another stage or ending early), you may set "override": true and choose any valid stage in this blueprint (or "end") with a clear "reason".\n` +
    `Before finishing this stage, write ${STAGE_OUTPUT_PATH} as JSON: ` +
    `{"summary":"concise outcome of this stage","artifact":"optional spec, triage report, or handoff document","nextStage":"target-stage-or-end","ruleMatched":"the transition rule that matched, if any","reason":"why this transition is the right next step","override":false,"gate":{"question":"optional mid-stage question for a human","approvers":["optional-team"]}}. ` +
    `Omit "gate" unless you need to pause for human input.`,
  );
  return parts.join('\n\n');
}

/* -------------------------------------------------------------------------- */
/* Built-in Base Blueprint Templates (shareable & extendable via `extends`)   */
/* -------------------------------------------------------------------------- */

export type BuiltinBlueprintTemplate = {
  slug: string;
  name: string;
  description: string;
  yaml: string;
};

export const BUILTIN_BASE_BLUEPRINTS: readonly BuiltinBlueprintTemplate[] = [
  {
    slug: 'standard-4-stage',
    name: 'Standard 4-Stage Factory',
    description: 'Triage -> Spec (human-gated) -> Implement -> Handoff. Fast-tracks clear tasks straight to implement.',
    yaml: `name: Standard 4-Stage Factory
description: Triage, human-gated spec, implementation, and foreman handoff.

workers:
  builder-agent:
    prompt: Research carefully, write concise specs when scope is ambiguous, and ship well-tested scoped changes.
    sandbox: standard
    context: shared
  foreman-agent:
    prompt: Coordinate stage handoffs cleanly and report pull requests, artifacts, and open questions to the requester.
    sandbox: readonly
    context: fresh

start:
  to: triage

stages:
  triage:
    prompt: Research the repository and assess the scope, risks, and clarity of the task. Summarize findings and recommend the next stage.
    worker: builder-agent
    mode: assess
    to:
      - stage: spec
        when: A spec is needed, the change is large or architectural, or the requester asked for one.
      - stage: implement
        when: This is a well-defined change with clear acceptance criteria, no spec needed.
      - stage: handoff
        when: For simple questions, duplicates, or unclear asks, respond directly.
  spec:
    prompt: Draft a concrete technical spec document covering design, files touched, edge cases, and verification plan. Incorporate any reviewer feedback.
    worker: builder-agent
    mode: assess
    gate:
      timing: after
      when: Spec document is ready for requester review before implementation begins.
      prompt: Review and approve this spec, or request revisions with feedback.
      approvers: [requester]
    to:
      - stage: implement
        when: The requester approved the spec.
      - stage: spec
        when: The requester gave feedback on the spec. Keep revising.
  implement:
    worker: builder-agent
    mode: implement
    prompt: Implement the ask using the approved spec document if one is provided. Keep changes scoped and verify with tests.
    to: handoff
  handoff:
    prompt: Respond with a concise summary of the result, pull request links, verification evidence, and any follow-up notes.
    worker: foreman-agent
    mode: assess
    to: end
`,
  },
  {
    slug: 'schema-gated',
    name: 'Schema & Infra Gated Factory',
    description: 'Adds a dedicated design & infra approval gate whenever work touches database schema, auth, or migrations.',
    yaml: `name: Schema & Infra Gated Factory
description: Extends the 4-stage flow with an infra review gate on schema and security changes.
extends: standard-4-stage

stages:
  spec:
    prompt: Draft a technical spec including migration safety, rollback plan, and security impact for any database or infrastructure changes.
    worker: builder-agent
    mode: assess
    gate:
      timing: after
      when: Changes touch database schema, migrations, authentication, or infrastructure, or the requester requested a spec.
      prompt: Confirm migration safety and architecture before implementation begins.
      approvers: [infra, requester]
    to:
      - stage: implement
        when: Infra and requester approved the spec.
      - stage: spec
        when: Reviewers requested changes to the spec. Keep revising.
`,
  },
  {
    slug: 'direct-implement',
    name: 'Direct Implementation',
    description: 'Minimal two-stage flow for small repositories: straight to implement, then handoff.',
    yaml: `name: Direct Implementation
description: Implement directly and produce a clean handoff summary.

workers:
  builder-agent:
    sandbox: standard
    context: shared
  foreman-agent:
    sandbox: readonly
    context: fresh

stages:
  implement:
    worker: builder-agent
    mode: implement
    prompt: Implement the issue cleanly, add tests, and leave the branch ready for review and CI.
    to: handoff
  handoff:
    worker: foreman-agent
    mode: assess
    prompt: Summarize the pull request, test results, and any remaining considerations.
    to: end
`,
  },
  {
    slug: 'dynamic-orchestrator',
    name: 'Dynamic Orchestrator (Empty Blueprint)',
    description: 'Degenerate empty blueprint with no fixed stages: lets the agent orchestrate dynamically.',
    yaml: `name: Dynamic Orchestrator
description: Empty blueprint — no fixed stages; pure dynamic orchestration.
stages: {}
`,
  },
];
