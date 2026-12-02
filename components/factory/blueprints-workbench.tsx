'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Layers, Plus, ShieldAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { BlueprintGraph } from '@/components/factory/blueprint-graph';
import { resolveBlueprint, type ResolvedBlueprint } from '@/lib/blueprint';
import type { BlueprintMetrics } from '@/lib/blueprint-metrics';
import {
  assignProjectBlueprintAction,
  decideBlueprintGateAction,
  saveBlueprintAction,
} from '@/app/actions/blueprints';
import { formatSydneyDateTime } from '@/lib/datetime';
import { cn } from '@/lib/utils';

export type BlueprintSummary = {
  id: string;
  slug: string;
  name: string;
  description: string;
  kind: 'base' | 'project';
  projectId: string | null;
  projectRepo: string | null;
  extendsSlug: string | null;
  yaml: string;
  version: number;
  updatedAt: string;
  attachedProjects: { id: string; repo: string }[];
  resolved: ResolvedBlueprint | null;
  resolveError: string | null;
  metrics: BlueprintMetrics | null;
};

export type BlueprintProjectOption = {
  id: string;
  repo: string;
  blueprintId: string | null;
};

export type PendingGateView = {
  id: string;
  ticketId: string;
  stage: string;
  targetStage: string | null;
  timing: string;
  status: string;
  question: string;
  artifact: string | null;
  approvers: string[];
  createdAt: string;
  blueprintName: string | null;
  ticket: {
    id: string;
    number: number;
    title: string;
    htmlUrl: string;
    repo: string;
    projectId: string;
  };
};

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function BlueprintsWorkbench({
  blueprints,
  projects,
  pendingGates,
}: {
  blueprints: BlueprintSummary[];
  projects: BlueprintProjectOption[];
  pendingGates: PendingGateView[];
}) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState<string>(blueprints[0]?.id ?? 'new');
  const [creating, setCreating] = useState(blueprints.length === 0);

  const selected = useMemo(
    () => (creating ? null : blueprints.find((b) => b.id === selectedId) ?? blueprints[0] ?? null),
    [blueprints, selectedId, creating],
  );

  const [slug, setSlug] = useState(selected?.slug ?? 'custom-blueprint');
  const [name, setName] = useState(selected?.name ?? '');
  const [kind, setKind] = useState<'base' | 'project'>(selected?.kind ?? 'base');
  const [projectId, setProjectId] = useState<string>(selected?.projectId ?? projects[0]?.id ?? '');
  const [yaml, setYaml] = useState(selected?.yaml ?? `name: Custom Blueprint\nextends: standard-4-stage\n`);
  const [feedbackByGate, setFeedbackByGate] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const baseLookup = useMemo(() => {
    const map = new Map<string, { slug: string; yaml: string }>();
    for (const bp of blueprints) {
      if (bp.kind === 'base') map.set(bp.slug, { slug: bp.slug, yaml: bp.yaml });
    }
    return map;
  }, [blueprints]);

  const livePreview = useMemo(() => {
    try {
      const resolved = resolveBlueprint(yaml, {
        fallbackName: name || slug || 'Blueprint',
        loadBase: (parentSlug) => {
          if (parentSlug === slug) throw new Error(`Blueprint "${slug}" cannot extend itself.`);
          return baseLookup.get(parentSlug) ?? null;
        },
      });
      return { resolved, error: null as string | null };
    } catch (error) {
      return { resolved: null, error: error instanceof Error ? error.message : 'Invalid blueprint YAML.' };
    }
  }, [yaml, name, slug, baseLookup]);

  function selectBlueprint(bp: BlueprintSummary) {
    setCreating(false);
    setSelectedId(bp.id);
    setSlug(bp.slug);
    setName(bp.name);
    setKind(bp.kind);
    setProjectId(bp.projectId ?? projects[0]?.id ?? '');
    setYaml(bp.yaml);
    setNotice(null);
  }

  function startNewBlueprint(asKind: 'base' | 'project') {
    setCreating(true);
    setSelectedId('new');
    setKind(asKind);
    const defaultProj = projects[0];
    setProjectId(defaultProj?.id ?? '');
    const defaultSlug = asKind === 'project' && defaultProj
      ? defaultProj.repo.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
      : 'team-base-blueprint';
    setSlug(defaultSlug);
    setName(asKind === 'project' && defaultProj ? `${defaultProj.repo} Blueprint` : 'Team Base Blueprint');
    setYaml(
      asKind === 'project'
        ? `name: ${defaultProj ? `${defaultProj.repo} Blueprint` : 'Project Blueprint'}\nextends: standard-4-stage\n\nstages:\n  triage:\n    prompt: Research the issue, inspect affected modules, and decide whether a spec is needed.\n    worker: builder-agent\n    mode: assess\n    to:\n      - stage: spec\n        when: Architectural or schema change, or requester asked for a spec.\n      - stage: implement\n        when: Well-scoped change ready for implementation.\n      - stage: handoff\n        when: Question or duplicate.\n`
        : `name: Team Base Blueprint\ndescription: Reusable base workflow for the organization.\nextends: standard-4-stage\n`,
    );
    setNotice(null);
  }

  function handleSave() {
    setNotice(null);
    startTransition(async () => {
      const result = await saveBlueprintAction({
        id: creating ? undefined : selected?.id,
        slug,
        name,
        kind,
        projectId: kind === 'project' ? projectId : null,
        yaml,
      });
      if (result.ok) {
        setNotice({ ok: true, text: result.message });
        if (result.id) {
          setCreating(false);
          setSelectedId(result.id);
        }
        router.refresh();
      } else {
        setNotice({ ok: false, text: result.error });
      }
    });
  }

  function handleAssign(targetProjectId: string, blueprintId: string) {
    setNotice(null);
    startTransition(async () => {
      const result = await assignProjectBlueprintAction(targetProjectId, blueprintId || null);
      setNotice(result.ok ? { ok: true, text: result.message } : { ok: false, text: result.error });
      if (result.ok) router.refresh();
    });
  }

  function handleGateDecision(gateId: string, decision: 'approved' | 'changes_requested' | 'rejected') {
    setNotice(null);
    startTransition(async () => {
      const result = await decideBlueprintGateAction({
        gateId,
        decision,
        feedback: feedbackByGate[gateId] ?? '',
      });
      setNotice(result.ok ? { ok: true, text: result.message } : { ok: false, text: result.error });
      if (result.ok) router.refresh();
    });
  }

  const baseBlueprints = blueprints.filter((b) => b.kind === 'base');
  const projectBlueprints = blueprints.filter((b) => b.kind === 'project');
  const activeMetrics = creating ? null : (selected?.metrics ?? null);

  return (
    <div className="flex flex-col gap-6">
      {notice && (
        <div
          role={notice.ok ? 'status' : 'alert'}
          className={cn(
            'rounded-md border px-3 py-2 text-sm',
            notice.ok
              ? 'border-status-done/40 bg-status-done/10 text-status-done'
              : 'border-status-attention/40 bg-status-attention/10 text-status-attention',
          )}
        >
          {notice.text}
        </div>
      )}

      {/* Pending Human Gates */}
      <section id="gates" aria-label="Pending human gates">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <ShieldAlert className="size-4 text-status-waiting" aria-hidden />
            Human gates waiting ({pendingGates.length})
          </h2>
          <p className="text-xs text-muted-foreground">
            Explicit checkpoints within or between stages. Approvals and feedback steer the next transition.
          </p>
        </div>
        {pendingGates.length === 0 ? (
          <Card className="p-4 text-sm text-muted-foreground">
            No work is paused at a human gate right now.
          </Card>
        ) : (
          <div className="flex flex-col gap-3">
            {pendingGates.map((gate) => (
              <Card key={gate.id} className="border-status-waiting/40 p-4">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <a href={gate.ticket.htmlUrl} target="_blank" rel="noreferrer" className="font-semibold hover:underline">
                    {gate.ticket.repo}#{gate.ticket.number} {gate.ticket.title}
                  </a>
                  <span className="rounded-full bg-status-waiting/15 px-2 py-0.5 text-xs font-medium text-status-waiting">
                    {gate.stage} ({gate.timing})
                  </span>
                  {gate.targetStage && (
                    <span className="text-xs text-muted-foreground">proposed next: {gate.targetStage}</span>
                  )}
                  {gate.approvers.length > 0 && (
                    <span className="text-xs text-muted-foreground">approvers: {gate.approvers.join(', ')}</span>
                  )}
                  <span className="ml-auto text-xs text-muted-foreground">{formatSydneyDateTime(gate.createdAt)}</span>
                </div>
                <p className="mt-2 text-sm text-foreground">{gate.question}</p>
                {gate.artifact && (
                  <details className="mt-2 rounded-md bg-muted/60 p-2.5 text-xs">
                    <summary className="cursor-pointer font-medium text-foreground">Stage artifact / spec</summary>
                    <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap font-sans text-xs text-foreground">
                      {gate.artifact}
                    </pre>
                  </details>
                )}
                <div className="mt-3 flex flex-col gap-2">
                  <Textarea
                    rows={2}
                    aria-label="Review feedback"
                    placeholder="Optional approval note or revision feedback (fed back into the next stage)…"
                    value={feedbackByGate[gate.id] ?? ''}
                    onChange={(event) => setFeedbackByGate((prev) => ({ ...prev, [gate.id]: event.target.value }))}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" disabled={isPending} onClick={() => handleGateDecision(gate.id, 'approved')}>
                      <Check className="size-3.5" aria-hidden /> Approve &amp; continue
                    </Button>
                    <Button size="sm" variant="outline" disabled={isPending} onClick={() => handleGateDecision(gate.id, 'changes_requested')}>
                      Request changes (revise)
                    </Button>
                    <Button size="sm" variant="outline" disabled={isPending} onClick={() => handleGateDecision(gate.id, 'rejected')}>
                      <X className="size-3.5" aria-hidden /> Reject
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* Main Blueprint Selector + Visual Graph + YAML Editor */}
      <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
        <aside className="flex flex-col gap-4">
          <Card className="p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Base Templates</span>
              <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => startNewBlueprint('base')}>
                <Plus className="size-3" aria-hidden /> New base
              </Button>
            </div>
            <ul className="flex flex-col gap-1">
              {baseBlueprints.map((bp) => (
                <li key={bp.id}>
                  <button
                    type="button"
                    onClick={() => selectBlueprint(bp)}
                    className={cn(
                      'w-full rounded-md px-2.5 py-2 text-left text-sm transition-colors',
                      !creating && selected?.id === bp.id ? 'bg-accent-light font-medium text-accent' : 'hover:bg-muted',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate">{bp.name}</span>
                      <span className="text-[11px] text-muted-foreground">v{bp.version}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                      {bp.slug}{bp.extendsSlug ? ` · extends ${bp.extendsSlug}` : ''}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </Card>

          <Card className="p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Project Blueprints</span>
              {projects.length > 0 && (
                <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => startNewBlueprint('project')}>
                  <Plus className="size-3" aria-hidden /> Extend
                </Button>
              )}
            </div>
            {projectBlueprints.length === 0 ? (
              <p className="text-xs text-muted-foreground">No project overrides yet. Click Extend to customize a base template for a repo.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {projectBlueprints.map((bp) => (
                  <li key={bp.id}>
                    <button
                      type="button"
                      onClick={() => selectBlueprint(bp)}
                      className={cn(
                        'w-full rounded-md px-2.5 py-2 text-left text-sm transition-colors',
                        !creating && selected?.id === bp.id ? 'bg-accent-light font-medium text-accent' : 'hover:bg-muted',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate">{bp.projectRepo ?? bp.name}</span>
                        <span className="text-[11px] text-muted-foreground">v{bp.version}</span>
                      </div>
                      {bp.extendsSlug && (
                        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">extends {bp.extendsSlug}</div>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card className="p-3">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Project Assignments</h3>
            {projects.length === 0 ? (
              <p className="text-xs text-muted-foreground">Connect a repository to assign a blueprint.</p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {projects.map((proj) => (
                  <label key={proj.id} className="flex flex-col gap-1 text-xs">
                    <span className="truncate font-medium text-foreground">{proj.repo}</span>
                    <select
                      className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                      value={proj.blueprintId ?? ''}
                      disabled={isPending}
                      onChange={(event) => handleAssign(proj.id, event.target.value)}
                    >
                      <option value="">Dynamic default (no fixed stages)</option>
                      {blueprints
                        .filter((bp) => bp.kind === 'base' || bp.projectId === proj.id)
                        .map((bp) => (
                          <option key={bp.id} value={bp.id}>
                            {bp.name} ({bp.kind === 'base' ? 'base' : 'project'} v{bp.version})
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
              </div>
            )}
          </Card>
        </aside>

        <div className="flex min-w-0 flex-col gap-6">
          {/* Live Visual Workflow Graph */}
          <Card className="p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-semibold">
                  <Layers className="size-4 text-primary" aria-hidden />
                  {livePreview.resolved?.name ?? (name || slug)}
                </h2>
                <p className="text-xs text-muted-foreground">
                  {livePreview.resolved?.extendsChain.length
                    ? `Inherits from: ${livePreview.resolved.extendsChain.join(' -> ')}`
                    : 'Standalone blueprint'}
                  {!creating && selected ? ` · v${selected.version} · ${selected.attachedProjects.length} project${selected.attachedProjects.length === 1 ? '' : 's'}` : ''}
                </p>
              </div>
              {activeMetrics && (
                <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                  <span>{activeMetrics.totalTransitions} transitions</span>
                  <span>{activeMetrics.completedFlows} completed</span>
                  <span>{Math.round(activeMetrics.overrideRate * 100)}% overrides</span>
                  {activeMetrics.bottleneckStage && (
                    <span className="font-medium text-status-waiting">Bottleneck: {activeMetrics.bottleneckStage}</span>
                  )}
                </div>
              )}
            </div>
            {livePreview.error ? (
              <p role="alert" className="rounded-md border border-status-attention/40 bg-status-attention/10 p-3 text-sm text-status-attention">
                {livePreview.error}
              </p>
            ) : livePreview.resolved ? (
              <BlueprintGraph blueprint={livePreview.resolved} metrics={activeMetrics} />
            ) : null}
          </Card>

          {/* Blueprint as Code YAML Editor */}
          <Card className="p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">Blueprint as Code (YAML)</h2>
                <p className="text-xs text-muted-foreground">
                  Define stages, semantic transitions (<code>to</code> / <code>when</code>), human gates, decoupled workers, and base template inheritance (<code>extends</code>).
                </p>
              </div>
              <Button size="sm" disabled={isPending || !!livePreview.error} onClick={handleSave}>
                {creating ? 'Create blueprint' : `Save v${(selected?.version ?? 0) + 1}`}
              </Button>
            </div>

            <div className="mb-3 grid gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="bp-slug">Slug</Label>
                <Input id="bp-slug" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="standard-4-stage" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="bp-name">Display name</Label>
                <Input id="bp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Standard 4-Stage Factory" />
              </div>
              {kind === 'project' ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="bp-project">Project</Label>
                  <select
                    id="bp-project"
                    className="h-9 rounded-md border border-border bg-background px-2.5 text-sm text-foreground"
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                  >
                    {projects.map((p) => <option key={p.id} value={p.id}>{p.repo}</option>)}
                  </select>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <Label>Scope</Label>
                  <div className="flex h-9 items-center rounded-md border border-border bg-muted/40 px-2.5 text-xs text-muted-foreground">
                    Reusable base template (extendable)
                  </div>
                </div>
              )}
            </div>

            <Textarea
              rows={18}
              aria-label="Blueprint YAML"
              className="font-mono text-xs leading-relaxed"
              value={yaml}
              onChange={(event) => setYaml(event.target.value)}
            />
          </Card>

          {/* Metrics & Version Benchmarking */}
          {activeMetrics && (
            <Card className="p-4">
              <h2 className="text-base font-semibold">Stage Metrics &amp; Version Benchmarks</h2>
              <p className="mb-3 text-xs text-muted-foreground">
                Measure stage throughput, cycle times, human gate wait times, foreman overrides, and compare blueprint versions.
              </p>

              {activeMetrics.stages.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">Stage</th>
                        <th className="py-2 pr-3 font-medium">Worker</th>
                        <th className="py-2 pr-3 font-medium">Runs</th>
                        <th className="py-2 pr-3 font-medium">Avg / p95</th>
                        <th className="py-2 pr-3 font-medium">Avg tokens</th>
                        <th className="py-2 pr-3 font-medium">Loops</th>
                        <th className="py-2 pr-3 font-medium">Overrides</th>
                        <th className="py-2 font-medium">Gates (avg wait)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeMetrics.stages.map((row) => (
                        <tr key={row.stage} className="border-b border-border/60">
                          <td className="py-2 pr-3 font-medium text-foreground">{row.stage}</td>
                          <td className="py-2 pr-3 text-muted-foreground">{row.worker}</td>
                          <td className="py-2 pr-3 tabular-nums">{row.visits}</td>
                          <td className="py-2 pr-3 tabular-nums">{formatDuration(row.avgDurationMs)} / {formatDuration(row.p95DurationMs)}</td>
                          <td className="py-2 pr-3 tabular-nums">{row.avgTokens.toLocaleString()}</td>
                          <td className="py-2 pr-3 tabular-nums">{row.loops}</td>
                          <td className="py-2 pr-3 tabular-nums">{row.overrides}</td>
                          <td className="py-2 tabular-nums">
                            {row.gatesTotal > 0
                              ? `${row.gatesApproved}✓ ${row.gatesChangesRequested}↻ ${row.gatesRejected}✗ (${formatDuration(row.avgGateWaitMs)})`
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {activeMetrics.versions.length > 0 && (
                <div className="mt-4">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Benchmark by Version</h3>
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th className="py-1.5 pr-3 font-medium">Version</th>
                          <th className="py-1.5 pr-3 font-medium">Tickets</th>
                          <th className="py-1.5 pr-3 font-medium">Completed</th>
                          <th className="py-1.5 pr-3 font-medium">Avg stage time</th>
                          <th className="py-1.5 pr-3 font-medium">Revision rate</th>
                          <th className="py-1.5 pr-3 font-medium">Override rate</th>
                          <th className="py-1.5 font-medium">Avg tokens/step</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeMetrics.versions.map((ver) => (
                          <tr key={ver.version} className="border-b border-border/60">
                            <td className="py-1.5 pr-3 font-medium text-foreground">v{ver.version}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{ver.ticketsTouched}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{ver.completedFlows}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{formatDuration(ver.avgStageDurationMs)}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{Math.round(ver.revisionRate * 100)}%</td>
                            <td className="py-1.5 pr-3 tabular-nums">{Math.round(ver.overrideRate * 100)}%</td>
                            <td className="py-1.5 tabular-nums">{ver.avgTokensPerTransition.toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
