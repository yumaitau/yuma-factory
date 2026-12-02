import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_BASE_BLUEPRINTS,
  blueprintGraph,
  blueprintStageInstructions,
  initialBlueprintStage,
  parseStageOutput,
  resolveBlueprint,
  resolveGateOutcomeTransition,
  resolveStageTransition,
} from '@/lib/blueprint';
import { computeBlueprintMetrics } from '@/lib/blueprint-metrics';
import { parseYaml, YamlSyntaxError } from '@/lib/blueprint-yaml';
import { buildRunPrompt } from '@/lib/run-prompt';

const ARTICLE_BLUEPRINT_YAML = `
stages:
  triage:
    prompt: 'Research and assess the scope of the task...'
    worker: builder-agent
    to:
      - stage: spec
        when: A spec is needed, or the requester asked for one.
      - stage: implement
        when: This is a well-defined change, no spec needed.
      - stage: handoff
        when: For simple or unclear asks, respond directly.
  spec:
    prompt: 'Work with the requester to draft a spec document...'
    worker: builder-agent
    to:
      - stage: implement
        when: The requester approved the spec.
      - stage: spec
        when: The requester gave feedback on the spec. Keep revising.
  implement:
    worker: builder-agent
    prompt: 'Implement the ask, using the spec document if one is provided...'
    to: handoff
  handoff:
    prompt: Respond with the result and any relevant pull requests or artifacts.
    worker: foreman-agent
    to: end
`;

test('parses the concise 4-stage YAML blueprint and auto-registers decoupled workers', () => {
  const bp = resolveBlueprint(ARTICLE_BLUEPRINT_YAML);
  assert.equal(bp.isDynamic, false);
  assert.deepEqual(bp.stageOrder, ['triage', 'spec', 'implement', 'handoff']);
  assert.equal(initialBlueprintStage(bp), 'triage');
  assert.equal(bp.stages.triage.mode, 'assess');
  assert.equal(bp.stages.implement.mode, 'implement');
  assert.equal(bp.stages.triage.to.length, 3);
  assert.equal(bp.stages.implement.to[0]?.stage, 'handoff');
  assert.equal(bp.stages.handoff.to[0]?.stage, 'end');
  // Workers are decoupled objects shared across stages.
  assert.ok(bp.workers['builder-agent']);
  assert.ok(bp.workers['foreman-agent']);
  assert.equal(bp.stages.triage.worker, 'builder-agent');
  assert.equal(bp.stages.handoff.worker, 'foreman-agent');
});

test('supports block scalars, comments, inline arrays, and reports YAML line numbers on error', () => {
  const parsed = parseYaml(`
# Blueprint comment
name: Multi-line test
stages:
  triage:
    prompt: |
      Line one.
      Line two.
    gate:
      timing: after
      approvers: [infra, security]
      prompt: >
        Please confirm
        the migration plan.
`) as Record<string, unknown>;
  assert.equal(parsed.name, 'Multi-line test');
  const triage = (parsed.stages as Record<string, Record<string, unknown>>).triage;
  assert.equal(triage.prompt, 'Line one.\nLine two.');
  const gate = triage.gate as Record<string, unknown>;
  assert.deepEqual(gate.approvers, ['infra', 'security']);
  assert.equal(gate.prompt, 'Please confirm the migration plan.');

  assert.throws(() => parseYaml('stages:\n\tbad: true'), (error: unknown) =>
    error instanceof YamlSyntaxError && error.line === 2);
});

test('empty blueprint resolves as a pure dynamic orchestrator', () => {
  const bp = resolveBlueprint('name: Dynamic\nstages: {}\n');
  assert.equal(bp.isDynamic, true);
  assert.equal(initialBlueprintStage(bp), null);
  assert.deepEqual(blueprintGraph(bp), { nodes: [], edges: [] });
});

test('base blueprint templates support extends inheritance, stage overrides, removals, and cycle rejection', () => {
  const schemaGated = BUILTIN_BASE_BLUEPRINTS.find((b) => b.slug === 'schema-gated')!;
  const resolved = resolveBlueprint(schemaGated.yaml);
  assert.deepEqual(resolved.extendsChain, ['standard-4-stage']);
  assert.deepEqual(resolved.stageOrder, ['triage', 'spec', 'implement', 'handoff']);
  assert.deepEqual(resolved.stages.spec.gate?.approvers, ['infra', 'requester']);

  // Child can drop a stage (null) and rewire transitions.
  const child = resolveBlueprint(`
name: Fast Track
extends: standard-4-stage
stages:
  spec: null
  triage:
    prompt: Quick triage.
    worker: builder-agent
    to:
      - stage: implement
        when: Ready to build.
      - stage: handoff
        when: Not actionable.
`);
  assert.deepEqual(child.stageOrder, ['triage', 'implement', 'handoff']);
  assert.equal(child.stages.spec, undefined);

  // Cycle detection.
  assert.throws(() => resolveBlueprint('extends: a\n', {
    loadBase: (slug) => slug === 'a' ? { slug: 'a', yaml: 'extends: b\n' } : { slug: 'b', yaml: 'extends: a\n' },
  }), /inheritance cycle/i);
});

test('foreman routing honours declared semantic transitions and allows documented overrides outside the blueprint', () => {
  const bp = resolveBlueprint(ARTICLE_BLUEPRINT_YAML);

  const declared = resolveStageTransition(bp, 'triage', parseStageOutput({
    summary: 'Needs design.',
    nextStage: 'spec',
    ruleMatched: 'A spec is needed, or the requester asked for one.',
    reason: 'Touches public API.',
  }));
  assert.equal(declared.toStage, 'spec');
  assert.equal(declared.overridden, false);

  // Foreman escape hatch: jump straight from spec -> handoff even though spec only declares implement/spec.
  const override = resolveStageTransition(bp, 'spec', parseStageOutput({
    summary: 'Requester asked to skip implementation and answer directly.',
    nextStage: 'handoff',
    override: true,
    reason: 'Explicit requester instruction to produce a prototype note only.',
  }));
  assert.equal(override.toStage, 'handoff');
  assert.equal(override.overridden, true);
  assert.match(override.reason, /prototype/i);
});

test('human gate outcomes route approved vs revision loop vs rejected transitions', () => {
  const standard = resolveBlueprint(BUILTIN_BASE_BLUEPRINTS[0].yaml);
  assert.equal(resolveGateOutcomeTransition(standard, 'spec', 'approved', 'implement').toStage, 'implement');
  assert.equal(resolveGateOutcomeTransition(standard, 'spec', 'changes_requested', 'implement').toStage, 'spec');
  assert.equal(resolveGateOutcomeTransition(standard, 'spec', 'rejected', 'implement').toStage, 'end');
});

test('visual graph layout, prompt assembly, and stage/version metrics work together', () => {
  const standard = resolveBlueprint(BUILTIN_BASE_BLUEPRINTS[0].yaml);
  const graph = blueprintGraph(standard);
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.nodes.find((n) => n.id === 'triage')?.isEntry, true);
  assert.equal(graph.nodes.find((n) => n.id === 'spec')?.hasSelfLoop, true);

  const stagePrompt = blueprintStageInstructions({
    blueprint: standard,
    stageId: 'implement',
    priorArtifacts: [{ stage: 'spec', summary: 'Spec approved', artifact: '## Spec\nAdd endpoint /v2.' }],
    gateFeedback: { stage: 'spec', decision: 'approved', feedback: 'Looks great, keep tests fast.' },
  });
  const fullPrompt = buildRunPrompt({
    mode: 'implement',
    issueNumber: 42,
    title: 'Add endpoint',
    body: 'Details',
    agentPrompt: null,
    memoryBlock: '',
    blueprintBlock: stagePrompt,
  });
  assert.match(fullPrompt, /Factory Blueprint: "Standard 4-Stage Factory"/);
  assert.match(fullPrompt, /Add endpoint \/v2/);
  assert.match(fullPrompt, /Looks great, keep tests fast/);

  const now = new Date('2026-12-02T12:00:00Z');
  const metrics = computeBlueprintMetrics(
    standard,
    [
      {
        id: 't1', ticketId: 'tkt_1', blueprintVersion: 1, fromStage: 'triage', toStage: 'spec',
        worker: 'builder-agent', ruleMatched: 'spec needed', overridden: false,
        durationMs: 30_000, inputTokens: 1000, outputTokens: 200, createdAt: new Date('2026-12-02T10:00:00Z'),
      },
      {
        id: 't2', ticketId: 'tkt_1', blueprintVersion: 1, fromStage: 'spec', toStage: 'spec',
        worker: 'builder-agent', ruleMatched: 'feedback', overridden: false,
        durationMs: 60_000, inputTokens: 2000, outputTokens: 500, createdAt: new Date('2026-12-02T10:10:00Z'),
      },
      {
        id: 't3', ticketId: 'tkt_2', blueprintVersion: 2, fromStage: 'triage', toStage: 'implement',
        worker: 'builder-agent', ruleMatched: null, overridden: true,
        durationMs: 15_000, inputTokens: 800, outputTokens: 150, createdAt: new Date('2026-12-02T11:00:00Z'),
      },
      {
        id: 't4', ticketId: 'tkt_2', blueprintVersion: 2, fromStage: 'handoff', toStage: 'end',
        worker: 'foreman-agent', ruleMatched: null, overridden: false,
        durationMs: 10_000, inputTokens: 400, outputTokens: 100, createdAt: new Date('2026-12-02T11:30:00Z'),
      },
    ],
    [
      {
        id: 'g1', ticketId: 'tkt_1', stage: 'spec', status: 'changes_requested',
        createdAt: new Date('2026-12-02T10:01:00Z'), decidedAt: new Date('2026-12-02T10:06:00Z'),
      },
      {
        id: 'g2', ticketId: 'tkt_3', stage: 'spec', status: 'pending',
        createdAt: new Date('2026-12-02T11:45:00Z'), decidedAt: null,
      },
    ],
    [
      { ticketId: 'tkt_3', number: 3, title: 'DB migration', repo: 'org/app', stage: 'spec', state: 'gate', enteredAt: new Date('2026-12-02T11:00:00Z') },
      { ticketId: 'tkt_4', number: 4, title: 'Add button', repo: 'org/app', stage: 'spec', state: 'queued', enteredAt: new Date('2026-12-02T11:30:00Z') },
      { ticketId: 'tkt_5', number: 5, title: 'Triage item', repo: 'org/app', stage: 'triage', state: 'running', enteredAt: new Date('2026-12-02T11:55:00Z') },
    ],
    now,
  );

  assert.equal(metrics.bottleneckStage, 'spec');
  assert.equal(metrics.liveQueues.spec.bottleneck, true);
  assert.equal(metrics.liveQueues.spec.waitingGate, 1);
  assert.equal(metrics.pendingGates, 1);
  assert.equal(metrics.completedFlows, 1);
  assert.equal(metrics.overrideCount, 1);
  assert.equal(metrics.versions.length, 2);
  assert.equal(metrics.versions[0].version, 2);
  assert.equal(metrics.versions[0].completedFlows, 1);
  assert.equal(metrics.stages.find((s) => s.stage === 'spec')?.avgGateWaitMs, 5 * 60_000);
});
