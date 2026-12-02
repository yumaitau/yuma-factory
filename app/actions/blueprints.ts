'use server';

import { revalidatePath } from 'next/cache';
import { getDb } from '@/lib/db';
import { requireSession } from '@/lib/session';
import { GATE_DECISIONS, type GateDecision } from '@/lib/blueprint';
import {
  assignProjectBlueprint,
  decideBlueprintGate,
  overrideTicketBlueprintStage,
  saveBlueprint,
} from '@/lib/blueprint-store';

export type BlueprintActionResult = { ok: true; message: string; id?: string } | { ok: false; error: string };

export async function saveBlueprintAction(input: {
  id?: string;
  slug: string;
  name?: string;
  description?: string;
  kind: 'base' | 'project';
  projectId?: string | null;
  yaml: string;
}): Promise<BlueprintActionResult> {
  try {
    const session = await requireSession();
    const db = await getDb();
    const saved = await saveBlueprint(db, {
      id: input.id,
      slug: input.slug,
      name: input.name,
      description: input.description,
      kind: input.kind,
      projectId: input.kind === 'project' ? (input.projectId ?? null) : null,
      yaml: input.yaml,
      userId: session.user.id,
    });
    revalidatePath('/blueprints');
    revalidatePath('/work');
    return {
      ok: true,
      id: saved.row.id,
      message: `Saved ${saved.row.name} (v${saved.row.version}).`,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not save blueprint.' };
  }
}

export async function assignProjectBlueprintAction(projectId: string, blueprintId: string | null): Promise<BlueprintActionResult> {
  try {
    await requireSession();
    const db = await getDb();
    await assignProjectBlueprint(db, projectId, blueprintId);
    revalidatePath('/blueprints');
    revalidatePath('/work');
    revalidatePath(`/projects/${projectId}`);
    return {
      ok: true,
      message: blueprintId ? 'Blueprint attached to project.' : 'Project switched to pure dynamic orchestration.',
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not update project blueprint.' };
  }
}

export async function decideBlueprintGateAction(input: {
  gateId: string;
  decision: string;
  feedback?: string;
}): Promise<BlueprintActionResult> {
  try {
    const session = await requireSession();
    if (!(GATE_DECISIONS as readonly string[]).includes(input.decision)) {
      return { ok: false, error: 'Invalid gate decision.' };
    }
    const db = await getDb();
    const outcome = await decideBlueprintGate(db, {
      gateId: input.gateId,
      decision: input.decision as GateDecision,
      feedback: input.feedback,
      userId: session.user.id,
    });
    revalidatePath('/blueprints');
    revalidatePath('/work');
    return {
      ok: true,
      message: outcome.toStage === 'end'
        ? `Gate ${input.decision}; flow completed.`
        : `Gate ${input.decision}; ticket moved to "${outcome.toStage}".`,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not decide gate.' };
  }
}

export async function overrideTicketStageAction(input: {
  ticketId: string;
  toStage: string;
  reason: string;
}): Promise<BlueprintActionResult> {
  try {
    const session = await requireSession();
    const db = await getDb();
    const outcome = await overrideTicketBlueprintStage(db, {
      ticketId: input.ticketId,
      toStage: input.toStage,
      reason: input.reason,
      userId: session.user.id,
    });
    revalidatePath('/blueprints');
    revalidatePath('/work');
    return { ok: true, message: `Routed ticket to "${outcome.toStage}".` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not override stage.' };
  }
}
