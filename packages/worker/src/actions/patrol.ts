import { z } from "zod";
import type { DrizzleDb } from "../db/client";
import { caseEvents, type CaseSeverity } from "../db/schema";
import { CASE_SEVERITIES, createCaseCore, eventActor } from "./case";
import {
  defineAction,
  type ActionEnvironment,
  type Actor,
  type Permission,
} from "./types";

const caseWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

const ruleHitSchema = z.object({
  rule: z.string().min(1),
  detail: z.string(),
});

const openCaseInput = z.object({
  query: z.string().trim().min(1).max(500),
  description: z.string().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
  hits: z.array(ruleHitSchema),
  snapshotId: z.string().min(1).optional(),
});

export interface PatrolOpenCaseDeps {
  db: DrizzleDb;
  env: ActionEnvironment;
  actor: Actor;
}

export interface PatrolOpenCaseInput {
  query: string;
  description?: string;
  severity?: CaseSeverity;
  hits: { rule: string; detail: string }[];
  snapshotId?: string;
}

export interface PatrolOpenCaseResult {
  caseId: string;
  deduped: boolean;
}

/**
 * Shared patrol path: open (or dedupe onto) the case for a query, then append
 * the patrol's evidence event. Both branches append evidence so a deduped hit
 * still lands on the existing case's timeline.
 */
export async function patrolOpenCaseCore(
  deps: PatrolOpenCaseDeps,
  input: PatrolOpenCaseInput,
): Promise<PatrolOpenCaseResult> {
  const { case: created, deduped } = await createCaseCore(
    { db: deps.db, env: deps.env },
    deps.actor,
    {
      query: input.query,
      description: input.description,
      severity: input.severity,
      source: "patrol",
    },
  );

  await deps.db.insert(caseEvents).values({
    id: crypto.randomUUID(),
    caseId: created.id,
    ...eventActor(deps.actor),
    kind: "evidence",
    payload: JSON.stringify({
      patrol: true,
      hits: input.hits,
      snapshotId: input.snapshotId,
    }),
    createdAt: new Date(),
  });

  return { caseId: created.id, deduped };
}

export const openPatrolCaseAction = defineAction<
  z.infer<typeof openCaseInput>,
  PatrolOpenCaseResult
>({
  name: "patrol.openCase",
  description: "Open or dedupe a search bad case from patrol evidence.",
  input: openCaseInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "case", entityId: (out) => out.caseId },
  handler: async (ctx, input) =>
    patrolOpenCaseCore(
      { db: ctx.db, env: ctx.env, actor: ctx.actor },
      input,
    ),
});
