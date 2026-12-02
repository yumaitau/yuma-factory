import assert from 'node:assert/strict';
import test from 'node:test';
import { agents, codexAccounts, githubInstallations, projects, runs, tickets, users } from '@/db/schema';
import { completeCodexRun, startCodexRun } from '@/lib/agent/run';
import { automationCandidates } from '@/lib/automation-state';
import { handleFactoryApi } from '@/lib/factory-http';
import { handleRunMcp } from '@/lib/run-mcp';
import { createApiKey } from '@/lib/api-keys';
import { eq } from 'drizzle-orm';
import { bearer, factoryApp, hexId, json, post, runToken, SHARED_API_KEY } from './support/app';

const AGENT_PURPOSE = 'factory-run-agent:v1:';

async function seedFactory(app: ReturnType<typeof factoryApp>) {
  const now = new Date();
  const userId = hexId('usr', '1');
  const instId = hexId('inst', '1');
  const projectId = hexId('proj', '1');
  const agentId = hexId('agt', '1');
  const accountId = hexId('acc', '1');
  const ticketId = hexId('tkt', '1');

  await app.db.insert(users).values({
    id: userId, name: 'Ada Engineer', email: 'ada@example.com', emailVerified: true, createdAt: now, updatedAt: now,
  });
  await app.db.insert(githubInstallations).values({
    id: instId, installationId: 101, accountLogin: 'org', accountType: 'Organization',
    connectedByUserId: userId, createdAt: now, updatedAt: now,
  });
  await app.db.insert(projects).values({
    id: projectId, installationId: instId, repoFullName: 'org/demo', repoId: 500,
    defaultBranch: 'main', status: 'active', createdAt: now, updatedAt: now,
  });
  await app.db.insert(agents).values({
    id: agentId, ownerUserId: userId, name: 'Worker 1', color: '#bd4029',
    status: 'idle', automationSlot: 1, createdAt: now, updatedAt: now,
  });
  await app.db.insert(codexAccounts).values({
    id: accountId, provider: 'codex', ownerUserId: userId, label: 'Team Codex',
    status: 'ready', shared: true, enabled: true, maxRuns: 3, createdAt: now, updatedAt: now,
  });
  await app.db.insert(tickets).values({
    id: ticketId, projectId, githubIssueNumber: 7, githubIssueId: 700,
    title: 'Migrate billing schema', body: 'Need a clean schema migration.',
    labels: JSON.stringify(['factory:ready']), githubState: 'open', stage: 'intake',
    htmlUrl: 'https://github.com/org/demo/issues/7', createdAt: now, updatedAt: now,
  });

  const { key: personalKey } = await createApiKey(app.db, userId, 'Blueprint test key');
  return { userId, projectId, agentId, accountId, ticketId, personalKey };
}

test('full blueprint lifecycle: extends inheritance -> triage -> spec human gate -> revision loop -> approve -> implement -> metrics', async () => {
  const app = factoryApp();
  try {
    const { userId, projectId, agentId, ticketId, personalKey } = await seedFactory(app);
    const dispatched: Record<string, unknown>[] = [];
    app.runner((_req, _url, body) => {
      if (body && typeof body === 'object') dispatched.push(body as Record<string, unknown>);
      return json({ status: 'running' }, 202);
    });

    // 1. List built-in base templates via HTTP API.
    const listRes = await handleFactoryApi(new Request('http://factory.test/api/v1/blueprints', { headers: bearer(SHARED_API_KEY) }));
    assert.equal(listRes.status, 200);
    const listData = await listRes.json() as { blueprints: { slug: string; id: string }[] };
    assert.ok(listData.blueprints.some((b) => b.slug === 'standard-4-stage'));

    // 2. Create a project blueprint extending `standard-4-stage` via personal API key.
    const saveRes = await handleFactoryApi(post('/api/v1/blueprints', {
      slug: 'demo-repo-flow',
      kind: 'project',
      projectId,
      yaml: `name: Demo Repo Flow
extends: standard-4-stage
workers:
  builder-agent:
    provider: codex
    prompt: Always inspect migrations carefully.
    context: shared
`,
    }, bearer(personalKey)));
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json() as { blueprint: { id: string; version: number }; resolved: { stageOrder: string[] } };
    assert.deepEqual(saved.resolved.stageOrder, ['triage', 'spec', 'implement', 'handoff']);
    assert.equal(saved.blueprint.version, 1);

    // 3. Start first run -> enters triage in read-only 'assess' mode with decoupled worker prompt.
    const triageRunId = await startCodexRun(ticketId, agentId, 'codex-default', userId);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].mode, 'assess');
    assert.match(String(dispatched[0].prompt), /Current stage: triage/);
    assert.match(String(dispatched[0].prompt), /Always inspect migrations carefully/);

    // Verify live run MCP tool `factory_blueprint_status` works during the run.
    const mcpRes = await handleRunMcp(post('/api/runs/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'factory_blueprint_status', arguments: {} },
    }, bearer(runToken(triageRunId, AGENT_PURPOSE))));
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json() as { result: { structuredContent: { currentStage: string; worker: string } } };
    assert.equal(mcpBody.result.structuredContent.currentStage, 'triage');
    assert.equal(mcpBody.result.structuredContent.worker, 'builder-agent');

    // 4. Complete triage -> routes semantically to `spec` and requeues for immediate pickup.
    await completeCodexRun(triageRunId, {
      status: 'succeeded',
      log: 'Triaged.',
      inputTokens: 500,
      outputTokens: 150,
      stageOutput: {
        summary: 'Schema change detected; requires spec.',
        artifact: 'Triage notes: touches billing table.',
        nextStage: 'spec',
        ruleMatched: 'A spec is needed, the change is large or architectural, or the requester asked for one.',
        reason: 'Database schema migration requires design review.',
      },
    });
    const afterTriage = await app.db.select().from(tickets).where(eq(tickets.id, ticketId)).get();
    assert.equal(afterTriage?.blueprintStage, 'spec');
    assert.equal(afterTriage?.stage, 'intake');

    // 5. Run `spec` stage -> finishes and opens an explicit Human Gate!
    const specRunId = await startCodexRun(ticketId, agentId, 'codex-default', userId);
    assert.equal(dispatched[1].mode, 'assess');
    assert.match(String(dispatched[1].prompt), /Current stage: spec/);
    assert.match(String(dispatched[1].prompt), /Triage notes: touches billing table/);

    await completeCodexRun(specRunId, {
      status: 'succeeded',
      log: 'Spec drafted.',
      inputTokens: 1200,
      outputTokens: 400,
      stageOutput: {
        summary: 'Drafted migration spec v1.',
        artifact: '## Billing Migration Spec\nAdd column `tier`.',
        nextStage: 'implement',
        reason: 'Spec ready for requester approval.',
      },
    });

    // Ticket must now be blocked from automatic pickup while the human gate is pending!
    const candidatesWhileGated = await automationCandidates(app.db, agentId, 'factory:ready');
    assert.equal(candidatesWhileGated.some((c) => c.ticket.id === ticketId), false);

    const gatesRes = await handleFactoryApi(new Request('http://factory.test/api/v1/gates', { headers: bearer(SHARED_API_KEY) }));
    assert.equal(gatesRes.status, 200);
    const { gates } = await gatesRes.json() as { gates: { id: string; stage: string; artifact: string }[] };
    assert.equal(gates.length, 1);
    assert.equal(gates[0].stage, 'spec');
    assert.match(gates[0].artifact, /Billing Migration Spec/);

    // 6. Human requests changes -> loops back to `spec` with feedback!
    const reviseRes = await handleFactoryApi(post(`/api/v1/gates/${gates[0].id}/decide`, {
      decision: 'changes_requested',
      feedback: 'Also include a backfill script in the spec.',
    }, bearer(personalKey)));
    assert.equal(reviseRes.status, 200);
    const afterRevise = await app.db.select().from(tickets).where(eq(tickets.id, ticketId)).get();
    assert.equal(afterRevise?.blueprintStage, 'spec');

    // Now automation sees the ticket again for the revision run.
    const candidatesAfterRevise = await automationCandidates(app.db, agentId, 'factory:ready');
    assert.equal(candidatesAfterRevise.some((c) => c.ticket.id === ticketId), true);

    // 7. Second spec run receives the human gate feedback in its prompt!
    const specRun2 = await startCodexRun(ticketId, agentId, 'codex-default', userId);
    assert.match(String(dispatched[2].prompt), /Also include a backfill script in the spec/);
    await completeCodexRun(specRun2, {
      status: 'succeeded',
      log: 'Spec revised.',
      stageOutput: {
        summary: 'Drafted migration spec v2 with backfill.',
        artifact: '## Billing Migration Spec v2\nIncludes backfill.',
        nextStage: 'implement',
        reason: 'Addressed reviewer feedback.',
      },
    });

    // 8. Approve the second gate -> transitions to `implement`!
    const gatesRes2 = await handleFactoryApi(new Request('http://factory.test/api/v1/gates', { headers: bearer(SHARED_API_KEY) }));
    const { gates: gates2 } = await gatesRes2.json() as { gates: { id: string }[] };
    assert.equal(gates2.length, 1);
    const approveRes = await handleFactoryApi(post(`/api/v1/gates/${gates2[0].id}/decide`, {
      decision: 'approved',
      feedback: 'Approved, proceed to implementation.',
    }, bearer(personalKey)));
    assert.equal(approveRes.status, 200);

    const implRunId = await startCodexRun(ticketId, agentId, 'codex-default', userId);
    assert.equal(dispatched[3].mode, 'implement');
    assert.match(String(dispatched[3].prompt), /Current stage: implement/);
    assert.match(String(dispatched[3].prompt), /Includes backfill/);
    const implRun = await app.db.select().from(runs).where(eq(runs.id, implRunId)).get();
    assert.equal(implRun?.blueprintStage, 'implement');
    assert.equal(implRun?.blueprintWorker, 'builder-agent');

    // Complete implement, then verify foreman manual override + metrics endpoint.
    await completeCodexRun(implRunId, { status: 'succeeded', log: 'PR opened.', pullRequestUrl: 'https://github.com/org/demo/pull/9' });
    const overrideRes = await handleFactoryApi(post(`/api/v1/tickets/${ticketId}/stage`, {
      toStage: 'end',
      reason: 'Requester handled handoff directly in Slack.',
    }, bearer(personalKey)));
    assert.equal(overrideRes.status, 200);

    const metricsRes = await handleFactoryApi(new Request(`http://factory.test/api/v1/blueprints/${saved.blueprint.id}/metrics`, {
      headers: bearer(SHARED_API_KEY),
    }));
    assert.equal(metricsRes.status, 200);
    const { metrics } = await metricsRes.json() as { metrics: { totalTransitions: number; overrideCount: number; completedFlows: number } };
    assert.ok(metrics.totalTransitions >= 4);
    assert.equal(metrics.overrideCount, 1);
    assert.equal(metrics.completedFlows, 1);
  } finally {
    app.close();
  }
});

test('empty dynamic blueprint falls back to direct implement mode and live MCP gate requests are capped', async () => {
  const app = factoryApp();
  try {
    const { userId, projectId, agentId, ticketId, personalKey } = await seedFactory(app);
    const dispatched: Record<string, unknown>[] = [];
    app.runner((_req, _url, body) => {
      if (body && typeof body === 'object') dispatched.push(body as Record<string, unknown>);
      return json({ status: 'running' }, 202);
    });

    // Attach built-in empty dynamic blueprint.
    const listRes = await handleFactoryApi(new Request('http://factory.test/api/v1/blueprints', { headers: bearer(SHARED_API_KEY) }));
    const { blueprints } = await listRes.json() as { blueprints: { id: string; slug: string }[] };
    const dynamicBp = blueprints.find((b) => b.slug === 'dynamic-orchestrator')!;
    const assignRes = await handleFactoryApi(post(`/api/v1/projects/${projectId}/blueprint`, {
      blueprintId: dynamicBp.id,
    }, bearer(personalKey)));
    assert.equal(assignRes.status, 200);

    const runId = await startCodexRun(ticketId, agentId, 'codex-default', userId);
    assert.equal(dispatched[0].mode, 'implement');

    // Agent can still raise a mid-stage human gate over MCP, capped at 3 per run.
    for (let i = 1; i <= 3; i++) {
      const res = await handleRunMcp(post('/api/runs/mcp', {
        jsonrpc: '2.0', id: i, method: 'tools/call',
        params: { name: 'factory_gate_request', arguments: { question: `Clarification question #${i}?` } },
      }, bearer(runToken(runId, AGENT_PURPOSE))));
      assert.equal(res.status, 200);
      const data = await res.json() as { result?: { structuredContent?: { ok: boolean } } };
      assert.equal(data.result?.structuredContent?.ok, true);
    }
    const capped = await handleRunMcp(post('/api/runs/mcp', {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'factory_gate_request', arguments: { question: 'One gate too many?' } },
    }, bearer(runToken(runId, AGENT_PURPOSE))));
    const cappedData = await capped.json() as { error?: { message: string } };
    assert.match(cappedData.error?.message ?? '', /limit reached/i);
  } finally {
    app.close();
  }
});
