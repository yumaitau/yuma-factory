// Pure Factory Blueprint metrics, bottleneck detection, live stage queue aggregation,
// and version-by-version benchmarking.

import type { ResolvedBlueprint } from '@/lib/blueprint';

export type TransitionRecord = {
  id: string;
  ticketId: string;
  blueprintVersion: number | null;
  fromStage: string | null;
  toStage: string;
  worker: string | null;
  ruleMatched: string | null;
  overridden: boolean;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: Date;
};

export type GateRecord = {
  id: string;
  ticketId: string;
  stage: string;
  status: string; // pending | approved | changes_requested | rejected
  createdAt: Date;
  decidedAt: Date | null;
};

export type LiveTicketInStage = {
  ticketId: string;
  number: number;
  title: string;
  repo: string;
  stage: string; // blueprint stage id
  state: 'running' | 'queued' | 'gate' | 'attention';
  enteredAt: Date | null;
};

export type StageQueueSummary = {
  stage: string;
  total: number;
  running: number;
  queued: number;
  waitingGate: number;
  attention: number;
  oldestWaitMs: number | null;
  bottleneck: boolean;
  items: {
    ticketId: string;
    number: number;
    title: string;
    repo: string;
    state: 'running' | 'queued' | 'gate' | 'attention';
    waitMs: number | null;
  }[];
};

export type StageMetric = {
  stage: string;
  worker: string;
  visits: number;
  avgDurationMs: number | null;
  p95DurationMs: number | null;
  avgTokens: number;
  totalTokens: number;
  loops: number;
  overrides: number;
  gatesTotal: number;
  gatesApproved: number;
  gatesChangesRequested: number;
  gatesRejected: number;
  avgGateWaitMs: number | null;
};

export type EdgeMetric = {
  from: string;
  to: string;
  count: number;
  overrides: number;
};

export type VersionBenchmark = {
  version: number;
  transitions: number;
  ticketsTouched: number;
  completedFlows: number;
  avgStageDurationMs: number | null;
  revisionRate: number;
  overrideRate: number;
  avgTokensPerTransition: number;
};

export type BlueprintMetrics = {
  totalTransitions: number;
  completedFlows: number;
  overrideCount: number;
  overrideRate: number;
  pendingGates: number;
  bottleneckStage: string | null;
  liveQueues: Record<string, StageQueueSummary>;
  stages: StageMetric[];
  edges: EdgeMetric[];
  versions: VersionBenchmark[];
};

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function average(values: number[]): number | null {
  if (!values.length) return null;
  return Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
}

/**
 * Compute live stage queues, stage throughput/latency, gate statistics, edge counts,
 * bottleneck identification, and per-version benchmarks for a blueprint.
 */
export function computeBlueprintMetrics(
  blueprint: ResolvedBlueprint,
  transitions: TransitionRecord[],
  gates: GateRecord[],
  liveItems: LiveTicketInStage[],
  now = new Date(),
): BlueprintMetrics {
  const nowMs = now.getTime();
  const stageIds = blueprint.stageOrder;

  // 1. Live queues per stage + bottleneck identification
  const liveQueues: Record<string, StageQueueSummary> = {};
  for (const id of stageIds) {
    liveQueues[id] = {
      stage: id,
      total: 0,
      running: 0,
      queued: 0,
      waitingGate: 0,
      attention: 0,
      oldestWaitMs: null,
      bottleneck: false,
      items: [],
    };
  }

  for (const item of liveItems) {
    const bucket = liveQueues[item.stage];
    if (!bucket) continue;
    bucket.total++;
    if (item.state === 'running') bucket.running++;
    else if (item.state === 'queued') bucket.queued++;
    else if (item.state === 'gate') bucket.waitingGate++;
    else bucket.attention++;
    const waitMs = item.enteredAt ? Math.max(0, nowMs - item.enteredAt.getTime()) : null;
    if (waitMs !== null && (bucket.oldestWaitMs === null || waitMs > bucket.oldestWaitMs)) {
      bucket.oldestWaitMs = waitMs;
    }
    bucket.items.push({
      ticketId: item.ticketId,
      number: item.number,
      title: item.title,
      repo: item.repo,
      state: item.state,
      waitMs,
    });
  }

  // Bottleneck = stage with the largest waiting pile-up (queued + waitingGate + attention), breaking ties by oldestWaitMs.
  let bottleneckStage: string | null = null;
  let maxPressure = 0;
  let maxWait = -1;
  for (const id of stageIds) {
    const q = liveQueues[id];
    const pressure = q.queued + q.waitingGate + q.attention;
    const wait = q.oldestWaitMs ?? 0;
    if (pressure > 0 && (pressure > maxPressure || (pressure === maxPressure && wait > maxWait))) {
      maxPressure = pressure;
      maxWait = wait;
      bottleneckStage = id;
    }
  }
  if (bottleneckStage) liveQueues[bottleneckStage].bottleneck = true;

  // 2. Stage-level throughput, latency, tokens, loops, gates
  const stages: StageMetric[] = stageIds.map((id) => {
    const outgoing = transitions.filter((t) => t.fromStage === id);
    const durations = outgoing
      .map((t) => t.durationMs)
      .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0)
      .sort((a, b) => a - b);
    const totalTokens = outgoing.reduce((sum, t) => sum + (t.inputTokens ?? 0) + (t.outputTokens ?? 0), 0);
    const stageGates = gates.filter((g) => g.stage === id);
    const gateWaits = stageGates
      .filter((g) => g.decidedAt)
      .map((g) => Math.max(0, g.decidedAt!.getTime() - g.createdAt.getTime()));

    return {
      stage: id,
      worker: blueprint.stages[id]?.worker ?? 'builder-agent',
      visits: outgoing.length,
      avgDurationMs: average(durations),
      p95DurationMs: percentile(durations, 0.95),
      avgTokens: outgoing.length ? Math.round(totalTokens / outgoing.length) : 0,
      totalTokens,
      loops: outgoing.filter((t) => t.toStage === id).length,
      overrides: outgoing.filter((t) => t.overridden).length,
      gatesTotal: stageGates.length,
      gatesApproved: stageGates.filter((g) => g.status === 'approved').length,
      gatesChangesRequested: stageGates.filter((g) => g.status === 'changes_requested').length,
      gatesRejected: stageGates.filter((g) => g.status === 'rejected').length,
      avgGateWaitMs: average(gateWaits),
    };
  });

  // 3. Edge transition frequencies
  const edgeMap = new Map<string, EdgeMetric>();
  for (const t of transitions) {
    const from = t.fromStage ?? 'start';
    const key = `${from}\0${t.toStage}`;
    const existing = edgeMap.get(key) ?? { from, to: t.toStage, count: 0, overrides: 0 };
    existing.count++;
    if (t.overridden) existing.overrides++;
    edgeMap.set(key, existing);
  }
  const edges = [...edgeMap.values()].sort((a, b) => b.count - a.count);

  // 4. Version-by-version benchmark comparison
  const byVersion = new Map<number, TransitionRecord[]>();
  for (const t of transitions) {
    const ver = t.blueprintVersion ?? 1;
    const list = byVersion.get(ver) ?? [];
    list.push(t);
    byVersion.set(ver, list);
  }
  const versions: VersionBenchmark[] = [...byVersion.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([version, rows]) => {
      const ticketsTouched = new Set(rows.map((r) => r.ticketId)).size;
      const completedFlows = rows.filter((r) => r.toStage === 'end').length;
      const durations = rows.map((r) => r.durationMs).filter((d): d is number => typeof d === 'number' && d >= 0);
      const loops = rows.filter((r) => r.fromStage && r.fromStage === r.toStage).length;
      const overrides = rows.filter((r) => r.overridden).length;
      const tokens = rows.reduce((sum, r) => sum + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0);
      return {
        version,
        transitions: rows.length,
        ticketsTouched,
        completedFlows,
        avgStageDurationMs: average(durations),
        revisionRate: rows.length ? Math.round((loops / rows.length) * 1000) / 1000 : 0,
        overrideRate: rows.length ? Math.round((overrides / rows.length) * 1000) / 1000 : 0,
        avgTokensPerTransition: rows.length ? Math.round(tokens / rows.length) : 0,
      };
    });

  const totalTransitions = transitions.length;
  const overrideCount = transitions.filter((t) => t.overridden).length;
  const completedFlows = transitions.filter((t) => t.toStage === 'end').length;
  const pendingGates = gates.filter((g) => g.status === 'pending').length;

  return {
    totalTransitions,
    completedFlows,
    overrideCount,
    overrideRate: totalTransitions ? Math.round((overrideCount / totalTransitions) * 1000) / 1000 : 0,
    pendingGates,
    bottleneckStage,
    liveQueues,
    stages,
    edges,
    versions,
  };
}
