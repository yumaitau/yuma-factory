import "server-only";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { accountLeases, agents, codexAccounts, runs, tickets } from "@/db/schema";
import { getDb } from "@/lib/db";
import { newId } from "@/lib/ids";
import { getGithubApp, getInstallationToken } from "@/lib/github";
import { markGithubIssueDone } from '@/lib/github-completion';
import { factoryMerge, reviewContext } from '@/lib/review-merge';
import { LABELS } from '@/lib/brand';
import { parsePullRef } from '@/lib/work-review';
import {
  getTicketWithContext,
} from "@/lib/queries";
import { claimAccount, releaseAccount, saveStatus } from "@/lib/codex/accounts";
import { runnerRequest } from "@/lib/codex/runner";
import { completionStage, hasGreenCICompletion, isProvider, validModel, type RunResult } from "@/shared/codex";
import { forEachConcurrent } from '@/lib/concurrency';
import { applyRunOutcome, captureLearnings, memoriesForTicket, recordRunMemories } from '@/lib/memory-store';
import { epicContext, isPlanTicket, postThreadMessage, savePlanProposal, storePlan } from '@/lib/collab-store';
import { buildRunPrompt } from '@/lib/run-prompt';
import { claimRun, reconcileAbandonedClaims } from '@/lib/run-lifecycle';
import { parsePlan } from '@/lib/plan';
import { recordPrompt } from '@/lib/run-activities';
import { ACTIVITY_LIMITS } from '@/lib/run-session';
import { failureKind, type RetryRequest } from '@/lib/run-retry';
import { logFailure } from '@/lib/failure-log';
import { blueprintStageInstructions, initialBlueprintStage } from '@/lib/blueprint';
import { getProjectBlueprint, handleBlueprintStageCompletion, ticketBlueprintContext } from '@/lib/blueprint-store';

export async function startCodexRun(
  ticketId: string,
  agentId: string,
  modelId: string,
  userId: string,
  // withholdEpicText: the epic changed after it was approved for planning, so its text stays out of the prompt.
  options?: { automationLabel: string; automationLeaseId: string; withholdEpicText?: boolean },
  // A follow-up continues a finished run: same ticket, its branch and PR when still open, plus the prompt.
  followUp?: { parentRunId: string; branchName: string | null; prompt: string },
  // An automatic retry of a failed run: the same shape, with that run's failure in place of a prompt.
  retry?: RetryRequest,
) {
  if (!validModel(modelId))
    throw new Error("Choose a model or the subscription default.");
  const db = await getDb();
  const context = await getTicketWithContext(ticketId);
  const agent = await db
    .select()
    .from(agents)
    .where(eq(agents.id, agentId))
    .get();
  if (!context?.installation || !agent || agent.status === "disabled")
    throw new Error("Ticket or agent is unavailable.");
  // Check installation permissions before claiming a ticket or subscription.
  const githubToken = await getInstallationToken(context.installation.installationId, true, context.project.repoId);
  // Resolve the project's active Factory Blueprint (if any). Empty/dynamic blueprints fall back cleanly to default mode.
  const projectBlueprint = await getProjectBlueprint(db, context.project.id);
  const activeBlueprint = projectBlueprint && !projectBlueprint.resolved.isDynamic ? projectBlueprint : null;
  let mode: 'implement' | 'plan' | 'assess' = isPlanTicket(context.ticket) ? 'plan' : 'implement';
  let blueprintId: string | null = null;
  let blueprintVersion: number | null = null;
  let blueprintStage: string | null = null;
  let blueprintWorker: string | null = null;
  let blueprintBlock: string | undefined;
  let effectiveModelId = modelId;
  let effectiveProvider = isProvider(agent.provider) ? agent.provider : null;

  if (activeBlueprint && !isPlanTicket(context.ticket)) {
    const resolved = activeBlueprint.resolved;
    const candidateStage = context.ticket.blueprintStage && context.ticket.blueprintStage !== 'end' && resolved.stages[context.ticket.blueprintStage]
      ? context.ticket.blueprintStage
      : initialBlueprintStage(resolved);
    if (candidateStage && resolved.stages[candidateStage]) {
      const stageDef = resolved.stages[candidateStage];
      const workerDef = resolved.workers[stageDef.worker];
      blueprintId = activeBlueprint.row.id;
      blueprintVersion = activeBlueprint.row.version;
      blueprintStage = stageDef.id;
      blueprintWorker = stageDef.worker;
      mode = stageDef.mode;
      // Worker definitions are decoupled from stages: provider & model flow from the worker unless pinned on the agent.
      if (!effectiveProvider && workerDef?.provider) effectiveProvider = workerDef.provider;
      if (effectiveModelId === 'codex-default' && workerDef?.model && validModel(workerDef.model)) effectiveModelId = workerDef.model;
      const bpContext = await ticketBlueprintContext(db, ticketId, stageDef.worker, workerDef?.context ?? 'shared');
      blueprintBlock = blueprintStageInstructions({
        blueprint: resolved,
        stageId: stageDef.id,
        priorArtifacts: bpContext.priorArtifacts,
        gateFeedback: bpContext.gateFeedback,
      });
    }
  }

  // Pre-run hydrate: ranked memory plus the epic's goal, siblings and thread.
  const memory = await memoriesForTicket(db, context.project.id, `${context.ticket.title}\n${context.ticket.body ?? ""}`);
  const epic = await epicContext(db, context.ticket);
  const prompt = buildRunPrompt({
    mode, issueNumber: context.ticket.githubIssueNumber, title: context.ticket.title, body: context.ticket.body,
    agentPrompt: agent.systemPrompt, memoryBlock: memory.block, blueprintBlock,
    epic: epic && (options?.withholdEpicText ? { ...epic.epic, title: null, body: null } : epic.epic), siblings: epic?.siblings, thread: epic?.thread,
    followUp: followUp && { body: followUp.prompt, continuing: !!followUp.branchName },
    retry: retry && { attempt: retry.attempt, failure: retry.failure, continuing: !!retry.branchName },
  });
  const runId = newId("run");
  const continued = followUp ?? retry;
  const branchName = continued?.branchName ?? `factory/ticket-${context.ticket.githubIssueNumber}-${runId.slice(-8)}`;
  // A pinned provider keeps a provider-specific model off the other CLI.
  const account = await claimAccount(userId, runId, db, effectiveProvider);
  let inserted = false;
  let dispatched = false;
  try {
    if (!await claimRun(db, { id: runId, ticketId, agentId, userId, accountId: account.id, modelId: effectiveModelId, mode,
      branchName, parentRunId: continued?.parentRunId, attempt: retry?.attempt,
      blueprintId, blueprintVersion, blueprintStage, blueprintWorker }, options))
      throw new Error('Ticket or agent is already busy, completed, blocked or unavailable.');
    inserted = true;
    // Usage tracking is advisory; it must never block a run from starting.
    await recordRunMemories(db, runId, memory.selected.map((item) => item.id)).catch(() => {});
    // The follow-up is already in this run's prompt, so it is recorded as delivered.
    if (followUp) await recordPrompt(db, { runId, ticketId, body: followUp.prompt, authorUserId: userId, delivered: true });
    dispatched = true;
    await runnerRequest(`/runs/${runId}`, "POST", {
      accountId: account.id,
      repoFullName: context.project.repoFullName,
      defaultBranch: context.project.defaultBranch,
      branchName,
      // An existing branch normally means recovery, which skips coding; a follow-up still codes.
      followUp: !!continued?.branchName && !retry?.recheck,
      githubToken,
      model: effectiveModelId === "codex-default" ? undefined : effectiveModelId,
      mode,
      prompt,
      prTitle: context.ticket.title.slice(0, 200),
      issueNumber: context.ticket.githubIssueNumber,
    });
    return runId;
  } catch (error) {
    // A timed-out dispatch may already be executing. Let polling/cron reconcile it
    // instead of releasing credentials for a second concurrent run.
    if (inserted && dispatched) {
      logFailure('run dispatch', error, { runId });
      await db
        .update(runs)
        .set({ log: "Waiting for the runner to confirm startup." })
        .where(eq(runs.id, runId));
      return runId;
    }
    await releaseAccount(account.id, runId);
    throw error;
  }
}

/** Ask the runner about each run and record what it says. One run's failure never stops the others. */
async function pollRuns(db: Awaited<ReturnType<typeof getDb>>, active: (typeof runs.$inferSelect)[], timeoutMs: number) {
  await forEachConcurrent(active, 4, async (run) => {
    if (!run.codexAccountId) return;
    let result: RunResult;
    try {
      result = await runnerRequest<RunResult>(
        `/runs/${run.id}?accountId=${run.codexAccountId}`,
        'GET', undefined, timeoutMs,
      );
    } catch (error) {
      // Transient runner failure must not release an executing subscription.
      logFailure('run poll', error, { runId: run.id });
      return;
    }
    if (result.status === "running") {
      if (result.log) await db.update(runs).set({
        log: result.log.slice(-100000),
        pullRequestUrl: result.pullRequestUrl ?? null,
      }).where(and(eq(runs.id, run.id), eq(runs.status, "running")));
      return;
    }
    try {
      await completeCodexRun(run.id, result);
    } catch (error) {
      // One failing completion must not block polling of the other runs;
      // the runner callback and the next check retry it.
      logFailure('run completion', error, { runId: run.id });
      return;
    }
  });
}

/** Characters of each run's log that the status poll returns: up to 100 runs every 10 seconds per open tab. */
export const STATUS_LOG_TAIL = 4_000;

/** Poll durable sandbox jobs; no coding work depends on a request's waitUntil lifetime. */
export async function refreshRuns(userId: string, timeoutMs = 120_000) {
  const db = await getDb();
  await reconcileAbandonedClaims(db);
  const active = await db
    .select()
    .from(runs)
    .where(and(eq(runs.requestedByUserId, userId), eq(runs.status, "running")))
    .all();
  await pollRuns(db, active, timeoutMs);
  return db
    .select({
      id: runs.id,
      ticketId: runs.ticketId,
      status: runs.status,
      // The end of each log is enough for this list; the issue panel streams a run's full output.
      log: sql<string>`substr(${runs.log}, ${-STATUS_LOG_TAIL})`,
      pullRequestUrl: runs.pullRequestUrl,
      modelId: runs.modelId,
      codexAccountId: runs.codexAccountId,
    })
    .from(runs)
    .where(eq(runs.requestedByUserId, userId))
    .orderBy(desc(runs.createdAt))
    .limit(100)
    .all();
}

/**
 * The scheduled check polls every running run, oldest first, whoever started it. A run whose dispatch never
 * reached the runner has no job there to call back, so nothing else would end it or free its subscription.
 */
export async function refreshAllRuns(timeoutMs = 20_000, limit = 40) {
  const db = await getDb();
  await reconcileAbandonedClaims(db);
  const active = await db.select().from(runs).where(eq(runs.status, "running")).orderBy(asc(runs.createdAt)).limit(limit).all();
  await pollRuns(db, active, timeoutMs);
}

export async function completeCodexRun(runId: string, result: RunResult) {
  if (result.status === "running") return;
  const db = await getDb();
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run) {
    const account = await db
      .select()
      .from(codexAccounts)
      .where(eq(codexAccounts.activeRunId, runId))
      .get();
    if (account) {
      if (result.accountStatus)
        await saveStatus(account.id, result.accountStatus);
      await releaseAccount(account.id, runId);
    }
    return;
  }
  const active = sql`exists (select 1 from runs where id = ${runId} and status = 'running')`;
  if (run.status !== 'running') return;
  if (run.mode === 'plan' && result.status === 'succeeded') {
    try {
      parsePlan(result.plan);
    } catch (error) {
      result = { ...result, status: 'failed', retryable: false,
        log: `${result.log}\nPlanner returned an invalid proposal: ${error instanceof Error ? error.message : 'unknown error'}. Move the ticket to intake to retry.` };
    }
    if (result.status === 'succeeded') {
      const context = await getTicketWithContext(run.ticketId);
      if (!context) throw new Error('Plan ticket is unavailable.');
      // A database failure keeps the run running, so callback/polling can retry this mandatory step.
      await savePlanProposal(db, { ticket: context.ticket, runId, raw: result.plan });
    }
  }
  let completedLabels: string[] | undefined;
  let completionNote: string | undefined;
  // An adversarially confirmed "already done" closes the ticket like green CI, with no PR to merge.
  const ciComplete = run.mode === 'implement' && (hasGreenCICompletion(result) || (result.status === 'succeeded' && result.alreadyDone === true));
  if (ciComplete) {
    await db.update(runs).set({ log: result.alreadyDone ? `Work already done; applying ${LABELS.done}.`
      : `CI green; updating GitHub issue, merging low-risk PRs, and applying ${LABELS.done}.`,
      pullRequestUrl: result.pullRequestUrl ?? null }).where(and(eq(runs.id, runId), eq(runs.status, 'running')));
    try {
      const context = await getTicketWithContext(run.ticketId);
      if (!context?.installation) throw new Error('Cannot complete issue without its GitHub installation.');
      const [owner, repo] = context.project.repoFullName.split('/');
      const client = await getGithubApp().getInstallationOctokit(context.installation.installationId);
      const pull = parsePullRef(result.pullRequestUrl ?? null, context.project.repoFullName);
      const review = await reviewContext(db, runId);
      // A low-risk merge goes through the serialised path and is recorded as Factory's, with its SHA.
      completedLabels = await markGithubIssueDone(client, owner, repo, context.ticket.githubIssueNumber, {
        pullNumber: pull?.number, sha: result.ciHeadSha,
        merge: async (_pullNumber, sha) => review && factoryMerge(db, client, review, sha),
      });
    } catch (error) {
      // A finished run must never strand its agent: record completion, park the
      // ticket in review, and surface the GitHub failure in the run log.
      completionNote = `CI is green, but closing the GitHub issue failed: ${error instanceof Error ? error.message : 'unknown error'}. Review the pull request and close the issue on GitHub.`;
    }
  }
  const accountState = result.accountStatus;
  // D1 batches are transactional: completion cannot leave the ticket or account locked.
  const [, , , , , finished] = await db.batch([
    db
      .update(tickets)
      .set({
        // A plan run leaves its epic in review while the proposal waits for approval.
        stage: completionStage(result.status, !!completedLabels),
        ...(completedLabels ? { githubState: 'closed', labels: JSON.stringify(completedLabels) } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(tickets.id, run.ticketId), active)),
    db
      .update(agents)
      .set({ status: "idle", updatedAt: new Date() })
      .where(and(eq(agents.id, run.agentId), active)),
    db
      .update(codexAccounts)
      .set({
        ...(accountState ? {
          status: accountState.status,
          email: accountState.email,
          plan: accountState.plan,
          limitsJson: accountState.limits ? JSON.stringify(accountState.limits) : null,
          error: accountState.error ?? null,
        } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(codexAccounts.id, run.codexAccountId ?? ""), active)),
    // A paused run holds no lease; deleting a missing one is a no-op.
    db.delete(accountLeases).where(eq(accountLeases.holderId, runId)),
    // Runs claimed before parallel leases existed held the maintenance lock instead.
    db.update(codexAccounts).set({ activeRunId: null }).where(eq(codexAccounts.activeRunId, runId)),
    db
      .update(runs)
      .set({
        status: result.status,
        log: completionNote
          ? `${result.log.slice(0, 100_000 - completionNote.length - 1)}\n${completionNote}`
          : result.log.slice(0, 100000),
        pullRequestUrl: result.pullRequestUrl ?? run.pullRequestUrl,
        failureKind: failureKind(result, run.mode),
        inputTokens: result.inputTokens ?? 0,
        outputTokens: result.outputTokens ?? 0,
        finishedAt: new Date(),
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "running")))
      .returning({ id: runs.id }),
  ]);
  // Only the completion that finished the run captures memory, so retries never double count.
  if (finished.length) await afterRun(run, result, ciComplete);
}

/** Post-run capture: learnings, outcome feedback, handoff to the epic thread, plan proposals. */
async function afterRun(run: typeof runs.$inferSelect, result: RunResult, ciComplete: boolean) {
  const db = await getDb();
  const context = await getTicketWithContext(run.ticketId);
  if (!context) return;
  const note = async (message: string) => {
    await db.update(runs).set({ log: sql`substr(${runs.log} || char(10) || ${message}, -100000)` }).where(eq(runs.id, run.id));
  };
  const steps: [string, () => Promise<unknown>][] = [
    ['learnings', () => result.status === 'cancelled' ? Promise.resolve()
      : captureLearnings(db, { projectId: context.project.id, runId: run.id, ticketId: run.ticketId, raw: result.notes?.learnings })],
    ['outcome', () => run.mode !== 'implement' || (!ciComplete && result.status !== 'failed') ? Promise.resolve()
      : applyRunOutcome(db, run.id, ciComplete)],
    ['handoff', () => typeof result.notes?.handoff !== 'string' || !context.ticket.parentTicketId ? Promise.resolve()
      : postThreadMessage(db, {
        threadTicketId: context.ticket.parentTicketId, kind: 'handoff', body: result.notes.handoff,
        fromTicketId: run.ticketId, runId: run.id, agentId: run.agentId, author: `#${context.ticket.githubIssueNumber}`,
      })],
    ['plan', () => run.mode !== 'plan' || result.status !== 'succeeded' ? Promise.resolve()
      : storePlan(db, { ticket: context.ticket, runId: run.id, raw: result.plan })],
    ['blueprint', () => !run.blueprintId || !run.blueprintStage ? Promise.resolve()
      : handleBlueprintStageCompletion(db, {
        run: { ...run, inputTokens: result.inputTokens ?? run.inputTokens, outputTokens: result.outputTokens ?? run.outputTokens },
        rawStageOutput: result.stageOutput,
        status: result.status,
        ciComplete,
      })],
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      await note(`Factory ${name} step failed: ${error instanceof Error ? error.message : 'unknown error'}`).catch(() => {});
    }
  }
}

/**
 * Stop the durable job before releasing its ticket or agent. Runs are shared with every
 * signed-in member, so any of them may stop one; the stop is recorded as their prompt.
 */
export async function cancelCodexRun(runId: string, userId: string) {
  const db = await getDb();
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run) throw new Error('Run unavailable.');
  if (run.status !== 'running') return;
  if (!run.codexAccountId) throw new Error('Run has no subscription. Contact support to reconcile it.');
  const result = await runnerRequest<RunResult>(`/runs/${run.id}/cancel?accountId=${run.codexAccountId}`, 'POST');
  if (result.status === 'running') throw new Error('Recovery is currently updating this run. Try stopping it again shortly.');
  if (!['cancelled', 'succeeded', 'failed'].includes(result.status) || typeof result.log !== 'string')
    throw new Error('Runner did not confirm that the run stopped.');
  // Record the stop only once the runner confirmed it, so a failed attempt leaves no stop in the session.
  await recordPrompt(db, { runId, ticketId: run.ticketId, body: 'Stop', authorUserId: userId, signal: 'stop', delivered: true });
  await completeCodexRun(run.id, result);
}

/**
 * Steer a session. A live run queues the prompt; its runner applies it after the current agent turn.
 * A finished run starts a follow-up run on the same ticket that continues its branch and open PR.
 */
export async function promptRun(runId: string, userId: string, body: string) {
  const prompt = body.trim();
  if (!prompt || prompt.length > ACTIVITY_LIMITS.prompt)
    throw new Error(`Write a prompt of up to ${ACTIVITY_LIMITS.prompt} characters.`);
  const db = await getDb();
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run) throw new Error('Run unavailable.');
  if (run.status === 'running' || run.status === 'queued') {
    await recordPrompt(db, { runId, ticketId: run.ticketId, body: prompt, authorUserId: userId });
    return { runId };
  }
  const context = await getTicketWithContext(run.ticketId);
  if (!context) throw new Error('Ticket unavailable.');
  // A merged or closed PR cannot take more commits; the follow-up then opens a fresh branch.
  const continuing = !!run.pullRequestUrl && run.mode === 'implement' && !['merged', 'closed'].includes(run.pullRequestState ?? '');
  const branchName = continuing ? run.branchName ?? `factory/ticket-${context.ticket.githubIssueNumber}-${run.id.slice(-8)}` : null;
  const next = await startCodexRun(run.ticketId, run.agentId, run.modelId, userId, undefined, { parentRunId: run.id, branchName, prompt });
  return { runId: next };
}
