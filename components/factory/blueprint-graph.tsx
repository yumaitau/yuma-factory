'use client';

import { ArrowRight, Bot, GitBranch, RefreshCw, ShieldAlert, Sparkles } from 'lucide-react';
import { blueprintGraph, type ResolvedBlueprint } from '@/lib/blueprint';
import type { BlueprintMetrics } from '@/lib/blueprint-metrics';
import { cn } from '@/lib/utils';

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function BlueprintGraph({
  blueprint,
  metrics,
}: {
  blueprint: ResolvedBlueprint;
  metrics: BlueprintMetrics | null;
}) {
  if (blueprint.isDynamic) {
    return (
      <div className="rounded-lg border border-dashed border-border bg-muted/40 p-6 text-sm">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <Sparkles className="size-4 text-primary" aria-hidden />
          Pure Dynamic Orchestrator (Empty Blueprint)
        </div>
        <p className="mt-1.5 text-muted-foreground">
          No fixed stages are declared. Incoming work flows directly to the agent, which orchestrates dynamically without stage transitions or human gates.
        </p>
      </div>
    );
  }

  const { nodes, edges } = blueprintGraph(blueprint);
  const maxCol = Math.max(0, ...nodes.map((node) => node.column));
  const columns = Array.from({ length: maxCol + 1 }, (_, col) =>
    nodes.filter((node) => node.column === col).sort((a, b) => a.row - b.row),
  );
  const edgeCounts = new Map((metrics?.edges ?? []).map((edge) => [`${edge.from}\0${edge.to}`, edge]));

  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-x-auto pb-2">
        <div className="flex min-w-max items-start gap-4">
          {columns.map((colNodes, colIndex) => (
            <div key={colIndex} className="flex items-start gap-4">
              <div className="flex w-72 flex-col gap-3">
                <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  {colIndex === 0 ? 'Entry' : `Station ${colIndex + 1}`}
                </div>
                {colNodes.map((node) => {
                  const queue = metrics?.liveQueues[node.id];
                  const stageMetric = metrics?.stages.find((item) => item.stage === node.id);
                  const outgoing = edges.filter((edge) => edge.from === node.id);
                  return (
                    <div
                      key={node.id}
                      className={cn(
                        'rounded-lg border bg-card p-3.5 shadow-[0_1px_2px_rgb(28_25_23/0.05)]',
                        queue?.bottleneck ? 'border-status-waiting' : 'border-border',
                      )}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-foreground">{node.id}</span>
                          {node.isEntry && (
                            <span className="rounded-full bg-accent-light px-2 py-0.5 text-[11px] font-medium text-accent">
                              start
                            </span>
                          )}
                        </div>
                        <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                          {node.stage.mode}
                        </span>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                        <span
                          className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground"
                          title={`Decoupled worker: ${node.worker.id} (${node.worker.context} context, ${node.worker.sandbox} sandbox)`}
                        >
                          <Bot className="size-3 text-muted-foreground" aria-hidden />
                          {node.worker.id}
                          {node.worker.provider ? ` · ${node.worker.provider}` : ''}
                          {node.worker.model ? ` (${node.worker.model})` : ''}
                        </span>
                        {node.stage.gate && (
                          <span
                            className="inline-flex items-center gap-1 rounded border border-status-waiting/50 bg-status-waiting/10 px-1.5 py-0.5 text-[11px] font-medium text-status-waiting"
                            title={node.stage.gate.when}
                          >
                            <ShieldAlert className="size-3" aria-hidden />
                            Human gate ({node.stage.gate.timing})
                          </span>
                        )}
                        {node.hasSelfLoop && (
                          <span className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            <RefreshCw className="size-3" aria-hidden />
                            revision loop
                          </span>
                        )}
                      </div>

                      <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                        {node.stage.prompt}
                      </p>

                      {queue && (
                        <div className="mt-3 rounded-md bg-muted/60 p-2 text-[11px]">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">Live queue: {queue.total}</span>
                            {queue.running > 0 && <span className="text-status-running">{queue.running} running</span>}
                            {queue.queued > 0 && <span className="text-muted-foreground">{queue.queued} queued</span>}
                            {queue.waitingGate > 0 && <span className="text-status-waiting">{queue.waitingGate} at gate</span>}
                            {queue.attention > 0 && <span className="text-status-attention">{queue.attention} attention</span>}
                            {queue.bottleneck && (
                              <span className="ml-auto rounded bg-status-waiting/15 px-1.5 py-0.5 font-medium text-status-waiting">
                                Bottleneck · {formatDuration(queue.oldestWaitMs)}
                              </span>
                            )}
                          </div>
                          {queue.items.length > 0 && (
                            <ul className="mt-1.5 flex flex-col gap-1">
                              {queue.items.slice(0, 4).map((item) => (
                                <li key={item.ticketId} className="truncate text-muted-foreground">
                                  <span className="font-medium text-foreground">{item.repo}#{item.number}</span> {item.title}
                                </li>
                              ))}
                              {queue.items.length > 4 && (
                                <li className="text-muted-foreground">+{queue.items.length - 4} more</li>
                              )}
                            </ul>
                          )}
                        </div>
                      )}

                      {stageMetric && stageMetric.visits > 0 && (
                        <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-muted-foreground">
                          <span>{stageMetric.visits} runs</span>
                          <span>avg {formatDuration(stageMetric.avgDurationMs)}</span>
                          {stageMetric.overrides > 0 && <span>{stageMetric.overrides} overrides</span>}
                        </div>
                      )}

                      {outgoing.length > 0 && (
                        <div className="mt-3 border-t border-border pt-2">
                          <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                            <GitBranch className="size-3" aria-hidden /> Transitions
                          </div>
                          <ul className="flex flex-col gap-1.5">
                            {outgoing.map((edge, idx) => {
                              const observed = edgeCounts.get(`${edge.from}\0${edge.to}`);
                              return (
                                <li key={`${edge.to}-${idx}`} className="rounded bg-muted/40 px-2 py-1 text-[11px]">
                                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                                    <ArrowRight className="size-3 shrink-0 text-primary" aria-hidden />
                                    <span>{edge.to}</span>
                                    {edge.gated && <span className="text-status-waiting">· gated</span>}
                                    {edge.isLoop && <span className="text-muted-foreground">· loop</span>}
                                    {observed && (
                                      <span className="ml-auto tabular-nums text-muted-foreground">{observed.count}×</span>
                                    )}
                                  </div>
                                  {edge.when && (
                                    <p className="mt-0.5 text-muted-foreground">{edge.when}</p>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {colIndex < columns.length - 1 && (
                <div className="flex items-center self-center pt-6 text-muted-foreground" aria-hidden>
                  <ArrowRight className="size-4" />
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {Object.keys(blueprint.workers).length > 0 && (
        <div className="rounded-lg border border-border bg-muted/30 p-3">
          <div className="text-xs font-medium text-foreground">Decoupled Workers</div>
          <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {Object.values(blueprint.workers).map((worker) => (
              <div key={worker.id} className="rounded-md border border-border bg-card p-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{worker.id}</span>
                  <span className="text-[11px] text-muted-foreground">
                    {worker.provider ?? 'any'} · {worker.context} · {worker.sandbox}
                  </span>
                </div>
                {worker.model && <p className="mt-0.5 text-[11px] text-muted-foreground">Model: {worker.model}</p>}
                {worker.prompt && <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{worker.prompt}</p>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
