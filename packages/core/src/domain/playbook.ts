import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/database";
import { playbooks } from "../db/schema";

export const PLAYBOOK_STEP_TYPES = [
  "latest_snapshot",
  "snapshot_diff",
  "query_features",
  "case_history",
  "llm_hypothesis",
] as const;

export type PlaybookStepType = (typeof PLAYBOOK_STEP_TYPES)[number];

export interface PlaybookStep {
  type: PlaybookStepType;
  enabled: boolean;
  params?: Record<string, unknown>;
}

/** v1 ships every built-in step enabled, with llm_hypothesis as the closer. */
export const DEFAULT_PLAYBOOK_STEPS: PlaybookStep[] = PLAYBOOK_STEP_TYPES.map(
  (type) => ({ type, enabled: true }),
);

const playbookStepSchema = z.object({
  type: z.enum(PLAYBOOK_STEP_TYPES),
  enabled: z.boolean(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Steps are tenant-editable, but the v1 playbook always ends with an enabled
 * llm_hypothesis step: without it a run has no way to produce a hypothesis.
 */
export const playbookStepsSchema = z
  .array(playbookStepSchema)
  .superRefine((steps, ctx) => {
    const last = steps[steps.length - 1];
    if (last?.type !== "llm_hypothesis") {
      ctx.addIssue({
        code: "custom",
        message: "llm_hypothesis must be the last playbook step",
        path: steps.length > 0 ? [steps.length - 1] : [],
      });
      return;
    }
    if (!last.enabled) {
      ctx.addIssue({
        code: "custom",
        message: "llm_hypothesis cannot be disabled",
        path: [steps.length - 1, "enabled"],
      });
    }
  });

function defaultSteps(): PlaybookStep[] {
  return DEFAULT_PLAYBOOK_STEPS.map((step) => ({ ...step }));
}

/**
 * JSON columns are read defensively: corrupt or stale-step data would
 * otherwise take the attribution pipeline down, so it falls back to the
 * built-in default playbook instead.
 */
export function parsePlaybookSteps(raw: string): PlaybookStep[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultSteps();
  }
  const result = playbookStepsSchema.safeParse(parsed);
  return result.success ? result.data : defaultSteps();
}

/**
 * The tenant's playbook, lazily seeded on first use (the design avoids a
 * migration-time cross-tenant backfill). There is no unique constraint on
 * (tenant_id, is_default), so two concurrent first reads may both insert a
 * default row; that is harmless for v1 because the reads deterministically
 * pick the same first row by (createdAt, id).
 */
export async function getOrSeedDefaultPlaybook(
  db: Database,
  tenantId: string,
) {
  const findFirst = async () => {
    const [row] = await db
      .select()
      .from(playbooks)
      .where(eq(playbooks.tenantId, tenantId))
      .orderBy(asc(playbooks.createdAt), asc(playbooks.id))
      .limit(1);
    return row;
  };

  const existing = await findFirst();
  if (existing !== undefined) {
    return existing;
  }

  const now = new Date();
  await db.insert(playbooks).values({
    id: crypto.randomUUID(),
    tenantId,
    name: "默认 playbook",
    steps: JSON.stringify(DEFAULT_PLAYBOOK_STEPS),
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });

  const seeded = await findFirst();
  if (seeded === undefined) {
    throw new Error("failed to seed the default playbook");
  }
  return seeded;
}
