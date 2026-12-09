import { and, asc, desc, eq, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/database";
import {
  attributions,
  attributionRuns,
  caseEvents,
  cases,
  regressionRuns,
  type CaseSeverity,
  type CaseSource,
  type CaseStatus,
} from "../db/schema";
import {
  assertTransition,
  InvalidTransition,
  serializeCase,
  type CaseDto,
} from "../domain/case-machine";
import type { ActionServices } from "../runtime/services";
import { startRegressionRunCore } from "./regression";
import {
  ActionError,
  defineAction,
  type Actor,
  type Permission,
} from "./types";

export const CASE_PAGE_SIZE = 50;

// The zod tuples stay structurally tied to the schema unions at compile time.
const CASE_STATUSES = [
  "new",
  "triaged",
  "attributed",
  "fixing",
  "pending_regression",
  "closed",
  "reopened",
] as const satisfies readonly CaseStatus[];

const CASE_SOURCES = [
  "manual",
  "webhook",
  "patrol",
] as const satisfies readonly CaseSource[];

export const CASE_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const satisfies readonly CaseSeverity[];

export const caseReadPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

export const caseWritePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

const createInput = z.object({
  query: z.string().trim().min(1).max(500),
  title: z.string().optional(),
  description: z.string().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
  source: z.enum(CASE_SOURCES).default("manual"),
  variantId: z.string().trim().min(1).max(200).optional(),
  variantKey: z.string().trim().min(1).max(200).optional(),
}).superRefine((value, ctx) => {
  if (value.variantKey !== undefined && value.variantId === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["variantKey"],
      message: "variantKey requires variantId",
    });
  }
});

const listInput = z.object({
  status: z.enum(CASE_STATUSES).optional(),
  source: z.enum(CASE_SOURCES).optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
  // Filters are ANDed at the same level; a key-only filter is intentionally
  // allowed so callers can search one variant key across experiments.
  variantId: z.string().trim().min(1).max(200).optional(),
  variantKey: z.string().trim().min(1).max(200).optional(),
  // `<unix-seconds>:<row-id>` — the id breaks ties within the same second.
  cursor: z
    .string()
    .regex(/^\d{1,10}:.+$/)
    .optional(),
});

const getInput = z.object({
  id: z.string().min(1),
});

const transitionInput = z.object({
  id: z.string().min(1),
  to: z.enum(CASE_STATUSES),
});

export interface CaseListOutput {
  rows: CaseDto[];
  nextCursor?: string;
}

export function eventActor(actor: Actor): {
  actorType: Actor["type"];
  actorId: string | null;
} {
  return { actorType: actor.type, actorId: actor.userId };
}

function cursorCondition(cursor: string): SQL | undefined {
  const separator = cursor.indexOf(":");
  const createdAt = new Date(Number(cursor.slice(0, separator)) * 1_000);
  const id = cursor.slice(separator + 1);
  return or(
    lt(cases.createdAt, createdAt),
    and(eq(cases.createdAt, createdAt), lt(cases.id, id)),
  );
}

/** Tenant-scoped lookup; a foreign id and a missing id are both 404. */
export async function findCase(
  db: Database,
  tenantId: string,
  id: string,
) {
  const [row] = await db
    .select()
    .from(cases)
    .where(and(eq(cases.id, id), eq(cases.tenantId, tenantId)))
    .limit(1);
  return row;
}

/** Dedupe target: same tenant, exact query, and not closed (reopened counts). */
async function findOpenCase(db: Database, tenantId: string, query: string) {
  const [row] = await db
    .select()
    .from(cases)
    .where(
      and(
        eq(cases.tenantId, tenantId),
        eq(cases.query, query),
        ne(cases.status, "closed"),
      ),
    )
    .orderBy(asc(cases.createdAt), asc(cases.id))
    .limit(1);
  return row;
}

export interface CreateCaseDeps {
  db: Database;
  services: ActionServices;
}

export interface CreateCaseCoreInput {
  query: string;
  title?: string;
  description?: string;
  severity?: CaseSeverity;
  source: CaseSource;
  variantId?: string;
  variantKey?: string;
}

export interface CreateCaseResult {
  case: CaseDto;
  deduped: boolean;
}

/**
 * Shared case-creation path for `case.create` and the patrol consumer: atomic
 * conditional-insert dedupe, the dedupe evidence event, and the best-effort
 * CASE_ENRICH trigger for a newly created case.
 */
export async function createCaseCore(
  deps: CreateCaseDeps,
  actor: Actor,
  input: CreateCaseCoreInput,
): Promise<CreateCaseResult> {
  const { db, services } = deps;
  const id = crypto.randomUUID();

  // Best-effort enrichment trigger: a missing binding or a send failure must
  // never turn a successful create into an error.
  const enqueueEnrich = async (caseId: string): Promise<void> => {
    if (services.enrichQueue === undefined) {
      console.warn(
        "createCaseCore: CASE_ENRICH binding missing; enrichment skipped",
      );
      return;
    }
    try {
      await services.enrichQueue.send({ caseId, tenantId: actor.tenantId });
    } catch (error) {
      console.error("createCaseCore: enrichment enqueue failed", error);
    }
  };

  // Dedupe is decided inside the write, so two concurrent creates cannot
  // both observe "no open case" and insert duplicates. A reopened case is
  // still open and therefore a valid dedupe target.
  const result = await db.runSql(sql`
    INSERT INTO cases (id, tenant_id, query, title, description, source, severity, variant_id, variant_key)
    SELECT ${id}, ${actor.tenantId}, ${input.query}, ${input.title ?? null},
           ${input.description ?? null}, ${input.source},
           ${input.severity ?? "medium"}, ${input.variantId ?? null},
           ${input.variantKey ?? null}
    WHERE NOT EXISTS (
      SELECT 1 FROM cases
      WHERE tenant_id = ${actor.tenantId}
        AND query = ${input.query}
        AND status <> 'closed'
    )
  `);

  if (result.changes > 0) {
    const row = await findCase(db, actor.tenantId, id);
    if (row === undefined) {
      throw new ActionError(500, "internal_server_error");
    }
    const created = serializeCase(row);
    await enqueueEnrich(created.id);
    return { case: created, deduped: false };
  }

  const existing = await findOpenCase(db, actor.tenantId, input.query);
  if (existing === undefined) {
    // The matching open case closed between the conditional insert and this
    // read; the caller's case is genuinely new.
    const now = new Date();
    await db.insert(cases).values({
      id,
      tenantId: actor.tenantId,
      query: input.query,
      title: input.title,
      description: input.description,
      source: input.source,
      severity: input.severity,
      variantId: input.variantId ?? null,
      variantKey: input.variantKey ?? null,
      status: "new",
      createdAt: now,
      updatedAt: now,
    });
    const row = await findCase(db, actor.tenantId, id);
    if (row === undefined) {
      throw new ActionError(500, "internal_server_error");
    }
    const created = serializeCase(row);
    await enqueueEnrich(created.id);
    return { case: created, deduped: false };
  }

  const now = new Date();
  await db.unitOfWork((tx) => [
    tx.insert(caseEvents).values({
      id: crypto.randomUUID(),
      caseId: existing.id,
      ...eventActor(actor),
      kind: "evidence",
      payload: JSON.stringify({
        deduped: true,
        query: input.query,
        ...(input.variantId === undefined ? {} : { variantId: input.variantId }),
        ...(input.variantKey === undefined ? {} : { variantKey: input.variantKey }),
      }),
      createdAt: now,
    }),
    tx
      .update(cases)
      .set({ updatedAt: now })
      .where(eq(cases.id, existing.id)),
  ]);

  return {
    case: serializeCase({ ...existing, updatedAt: now }),
    deduped: true,
  };
}

export const createCaseAction = defineAction<
  z.infer<typeof createInput>,
  CaseDto
>({
  name: "case.create",
  description:
    "Create a search bad case in the current tenant, optionally tagged with a variant.",
  input: createInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: {
    entity: "case",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const { case: dto, deduped } = await createCaseCore(
      { db: ctx.db, services: ctx.services },
      ctx.actor,
      input,
    );
    // The action's external shape is unchanged: `deduped` only appears on a
    // dedupe hit, never as `false` on a fresh case.
    return deduped ? { ...dto, deduped: true } : dto;
  },
});

export const listCasesAction = defineAction<
  z.infer<typeof listInput>,
  CaseListOutput
>({
  name: "case.list",
  description: "List search bad cases in the current tenant.",
  input: listInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: { entity: "case" },
  handler: async (ctx, input) => {
    const conditions: SQL[] = [eq(cases.tenantId, ctx.actor.tenantId)];
    if (input.status !== undefined) {
      conditions.push(eq(cases.status, input.status));
    }
    if (input.source !== undefined) {
      conditions.push(eq(cases.source, input.source));
    }
    if (input.severity !== undefined) {
      conditions.push(eq(cases.severity, input.severity));
    }
    if (input.variantId !== undefined) {
      conditions.push(eq(cases.variantId, input.variantId));
    }
    if (input.variantKey !== undefined) {
      conditions.push(eq(cases.variantKey, input.variantKey));
    }
    if (input.cursor !== undefined) {
      const condition = cursorCondition(input.cursor);
      if (condition !== undefined) {
        conditions.push(condition);
      }
    }

    // One extra row tells us whether another page exists without a COUNT.
    const rows = await ctx.db
      .select()
      .from(cases)
      .where(and(...conditions))
      .orderBy(desc(cases.createdAt), desc(cases.id))
      .limit(CASE_PAGE_SIZE + 1);

    const page = rows.slice(0, CASE_PAGE_SIZE);
    const last = page[page.length - 1];

    return {
      rows: page.map((row) => serializeCase(row)),
      ...(rows.length > CASE_PAGE_SIZE && last !== undefined
        ? {
            nextCursor: `${Math.floor(last.createdAt.getTime() / 1_000)}:${last.id}`,
          }
        : {}),
    };
  },
});

export const getCaseAction = defineAction<z.infer<typeof getInput>, CaseDto>({
  name: "case.get",
  description: "Get one case with its timeline and current attribution.",
  input: getInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: { entity: "case", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row = await findCase(ctx.db, ctx.actor.tenantId, input.id);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    // rowid breaks same-second ties in insertion order.
    const events = await ctx.db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.caseId, row.id))
      .orderBy(asc(caseEvents.createdAt), sql`rowid asc`);

    let attribution: typeof attributions.$inferSelect | undefined;
    if (row.currentAttributionId !== null) {
      [attribution] = await ctx.db
        .select()
        .from(attributions)
        .where(
          and(
            eq(attributions.id, row.currentAttributionId),
            eq(attributions.caseId, row.id),
          ),
        )
        .limit(1);
    }

    // Pending proposals are independent of the current pointer: a newer
    // proposal may exist while an older attribution is still confirmed.
    const [pendingAttribution] = await ctx.db
      .select()
      .from(attributions)
      .where(
        and(
          eq(attributions.caseId, row.id),
          eq(attributions.status, "proposed"),
        ),
      )
      .orderBy(desc(attributions.createdAt), desc(attributions.id))
      .limit(1);

    // attribution_runs carries tenantId, so scope it directly (unlike
    // attributions, which is scoped through the case above).
    const [latestAttributionRun] = await ctx.db
      .select()
      .from(attributionRuns)
      .where(
        and(
          eq(attributionRuns.tenantId, ctx.actor.tenantId),
          eq(attributionRuns.caseId, row.id),
        ),
      )
      .orderBy(desc(attributionRuns.createdAt), sql`rowid desc`)
      .limit(1);

    const [latestRegressionRun] = await ctx.db
      .select()
      .from(regressionRuns)
      .where(
        and(
          eq(regressionRuns.tenantId, ctx.actor.tenantId),
          eq(regressionRuns.caseId, row.id),
        ),
      )
      .orderBy(desc(regressionRuns.createdAt), sql`rowid desc`)
      .limit(1);

    return serializeCase(
      row,
      events,
      attribution,
      pendingAttribution,
      latestAttributionRun,
      latestRegressionRun,
    );
  },
});

/**
 * Best-effort attribution trigger shared by `case.transition` (entering
 * triaged) and `attribution.run`. A missing binding or a send failure is
 * logged and reported, never turned into an action error.
 */
export async function enqueueAttribution(
  services: ActionServices,
  caseId: string,
  tenantId: string,
): Promise<boolean> {
  if (services.attributionQueue === undefined) {
    console.warn(
      "enqueueAttribution: CASE_ATTRIBUTION binding missing; run skipped",
    );
    return false;
  }
  try {
    await services.attributionQueue.send({ caseId, tenantId });
    return true;
  } catch (error) {
    console.error("enqueueAttribution: attribution enqueue failed", error);
    return false;
  }
}

/**
 * Shared by the `case.transition` action and the background agents. The core
 * never writes the audit entry: callers decide (dispatch for humans, explicit
 * `writeAuditLog` for system actors).
 */
export async function transitionCaseCore(
  deps: { db: Database; services: ActionServices },
  actor: Actor,
  id: string,
  to: CaseStatus,
): Promise<CaseDto> {
  const row = await findCase(deps.db, actor.tenantId, id);
  if (row === undefined) {
    throw new ActionError(404, "not_found");
  }

  try {
    assertTransition(row.status, to);
  } catch (error) {
    if (error instanceof InvalidTransition) {
      throw new ActionError(409, "invalid_transition");
    }
    throw error;
  }

  // closed → reopened is a recurrence (复发): the bug came back. The
  // increment rides along with the status update and timeline event.
  const isRecurrence = row.status === "closed" && to === "reopened";
  const recurrenceCount = isRecurrence
    ? row.recurrenceCount + 1
    : row.recurrenceCount;

  // `triaged ⟺ no current attribution`: entering triaged (from new or
  // reopened) clears the pinned attribution, which stays in history.
  const currentAttributionId = to === "triaged" ? null : row.currentAttributionId;

  const now = new Date();
  await deps.db.unitOfWork((tx) => [
    tx
      .update(cases)
      .set({
        status: to,
        ...(to === "triaged" ? { currentAttributionId: null } : {}),
        ...(isRecurrence ? { recurrenceCount } : {}),
        updatedAt: now,
      })
      .where(eq(cases.id, row.id)),
    tx.insert(caseEvents).values({
      id: crypto.randomUUID(),
      caseId: row.id,
      ...eventActor(actor),
      kind: "transition",
      fromStatus: row.status,
      toStatus: to,
      createdAt: now,
    }),
  ]);

  // The only automatic attribution trigger: entering triaged. Enqueue
  // failure never fails the transition the human just made.
  if (to === "triaged") {
    await enqueueAttribution(deps.services, row.id, actor.tenantId);
  }

  // Entering pending_regression is the only automatic regression trigger.
  if (to === "pending_regression") {
    await startRegressionRunCore(deps, actor.tenantId, row.id);
  }

  return serializeCase({
    ...row,
    status: to,
    currentAttributionId,
    recurrenceCount,
    updatedAt: now,
  });
}

export const transitionCaseAction = defineAction<
  z.infer<typeof transitionInput>,
  CaseDto
>({
  name: "case.transition",
  description: "Move a case to another status via the state machine.",
  input: transitionInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "case", entityId: (out) => out.id },
  handler: (ctx, input) =>
    transitionCaseCore(
      { db: ctx.db, services: ctx.services },
      ctx.actor,
      input.id,
      input.to,
    ),
});
