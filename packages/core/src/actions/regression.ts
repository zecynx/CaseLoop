import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/database";
import { regressionRuns } from "../db/schema";
import type { ActionServices } from "../runtime/services";
import { findCase } from "./case";
import { ActionError, defineAction, type Permission } from "./types";

const readPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

const writePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

/** Stored JSON columns tolerate legacy/plain-text values, as the case DTO does. */
function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export interface RegressionRunDto {
  id: string;
  status: (typeof regressionRuns.$inferSelect)["status"];
  verdictMethod: (typeof regressionRuns.$inferSelect)["verdictMethod"];
  verdict: unknown;
  reason: string | null;
  qjStatus: (typeof regressionRuns.$inferSelect)["qjStatus"];
  qjMetrics: unknown;
  startedAt: Date;
  finishedAt: Date | null;
  createdAt: Date;
}

/** Shared by regression.list, case.get and the consumer's tests. */
export function serializeRegressionRun(
  row: typeof regressionRuns.$inferSelect,
): RegressionRunDto {
  return {
    id: row.id,
    status: row.status,
    verdictMethod: row.verdictMethod,
    verdict: parseJson(row.verdict),
    reason: row.reason,
    qjStatus: row.qjStatus,
    qjMetrics: parseJson(row.qjMetrics),
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
  };
}

export interface RegressionRunDeps {
  db: Database;
  services: ActionServices;
}

/**
 * Create a running regression row and enqueue it. A missing binding or a send
 * failure is logged and reported, never turned into an action error: the row
 * stays running so a human can retry it.
 */
export async function startRegressionRunCore(
  deps: RegressionRunDeps,
  tenantId: string,
  caseId: string,
): Promise<{ runId: string; enqueued: boolean }> {
  const runId = crypto.randomUUID();
  await deps.db.insert(regressionRuns).values({
    id: runId,
    tenantId,
    caseId,
    status: "running",
    startedAt: new Date(),
  });

  if (deps.services.regressionQueue === undefined) {
    console.warn(
      "startRegressionRunCore: CASE_REGRESSION binding missing; run skipped",
    );
    return { runId, enqueued: false };
  }

  try {
    await deps.services.regressionQueue.send({ caseId, tenantId, runId });
    return { runId, enqueued: true };
  } catch (error) {
    console.error("startRegressionRunCore: regression enqueue failed", error);
    return { runId, enqueued: false };
  }
}

const caseIdInput = z.object({ caseId: z.string().min(1) });

export const runRegressionAction = defineAction<
  z.infer<typeof caseIdInput>,
  { runId: string; enqueued: boolean }
>({
  name: "regression.run",
  description: "Run regression verification for a case waiting on it.",
  input: caseIdInput,
  permission: writePermission,
  trustDefault: "auto",
  audit: {
    entity: "case",
    entityId: (_out, input) => input.caseId,
  },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }
    if (row.status !== "pending_regression") {
      throw new ActionError(400, "invalid_params");
    }

    return startRegressionRunCore(
      { db: ctx.db, services: ctx.services },
      ctx.actor.tenantId,
      row.id,
    );
  },
});

export const listRegressionRunsAction = defineAction<
  z.infer<typeof caseIdInput>,
  RegressionRunDto[]
>({
  name: "regression.list",
  description: "List regression runs for one case, newest first.",
  input: caseIdInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: {
    entity: "case",
    entityId: (_out, input) => input.caseId,
  },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.caseId);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    const rows = await ctx.db
      .select()
      .from(regressionRuns)
      .where(
        and(
          eq(regressionRuns.tenantId, ctx.actor.tenantId),
          eq(regressionRuns.caseId, row.id),
        ),
      )
      .orderBy(desc(regressionRuns.createdAt), sql`rowid desc`);

    return rows.map(serializeRegressionRun);
  },
});
