import { connection } from 'next/server';
import { Suspense } from 'react';
import { AppShell } from '@/components/factory/app-shell';
import { PageLoading } from '@/components/factory/page-loading';
import {
  BlueprintsWorkbench,
  type BlueprintSummary,
} from '@/components/factory/blueprints-workbench';
import { getDb } from '@/lib/db';
import { listProjects } from '@/lib/queries';
import { requireSession } from '@/lib/session';
import { getBlueprintMetrics, listBlueprintGates, listBlueprints } from '@/lib/blueprint-store';

export const metadata = { title: 'Blueprints' };

export default function BlueprintsPage() {
  return (
    <Suspense fallback={<PageLoading label="Loading factory blueprints…" />}>
      <Blueprints />
    </Suspense>
  );
}

async function Blueprints() {
  await connection();
  await requireSession();
  const db = await getDb();
  const [items, projectRows, gates] = await Promise.all([
    listBlueprints(db),
    listProjects(),
    listBlueprintGates(db, 'pending'),
  ]);

  const summaries: BlueprintSummary[] = await Promise.all(
    items.map(async (item) => ({
      id: item.id,
      slug: item.slug,
      name: item.name,
      description: item.description,
      kind: item.kind === 'project' ? 'project' : 'base',
      projectId: item.projectId,
      projectRepo: item.projectRepo,
      extendsSlug: item.extendsSlug,
      yaml: item.yaml,
      version: item.version,
      updatedAt: item.updatedAt.toISOString(),
      attachedProjects: item.attachedProjects,
      resolved: item.resolved,
      resolveError: item.resolveError,
      metrics: item.resolved ? await getBlueprintMetrics(db, item.id) : null,
    })),
  );

  return (
    <AppShell wide>
      <div className="mb-6">
        <h1 className="text-2xl font-semibold">Factory Blueprints</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Define software factory workflows as code: stages, semantic transitions, explicit human gates, decoupled workers, and reusable base templates.
        </p>
      </div>
      <BlueprintsWorkbench
        blueprints={summaries}
        projects={projectRows.map((project) => ({
          id: project.id,
          repo: project.repoFullName,
          blueprintId: project.blueprintId ?? null,
        }))}
        pendingGates={gates.map((gate) => ({
          id: gate.id,
          ticketId: gate.ticketId,
          stage: gate.stage,
          targetStage: gate.targetStage,
          timing: gate.timing,
          status: gate.status,
          question: gate.question,
          artifact: gate.artifact,
          approvers: gate.approvers,
          createdAt: gate.createdAt.toISOString(),
          blueprintName: gate.blueprintName,
          ticket: gate.ticket,
        }))}
      />
    </AppShell>
  );
}
