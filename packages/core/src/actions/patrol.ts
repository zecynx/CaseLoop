import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../db/database";
import {
  caseEvents,
  patrolHits,
  patrolQueries,
  patrolTasks,
  type CaseSeverity,
} from "../db/schema";
import type { PatrolRuleConfig } from "../domain/patrol-rules";
import {
  CASE_SEVERITIES,
  caseWritePermission,
  createCaseCore,
  eventActor,
} from "./case";
import { findConnector } from "./connector";
import type { ActionServices } from "../runtime/services";
import {
  ActionError,
  defineAction,
  type Actor,
  type Permission,
} from "./types";

const readPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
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
  db: Database;
  services: ActionServices;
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
    { db: deps.db, services: deps.services },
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
      { db: ctx.db, services: ctx.services, actor: ctx.actor },
      input,
    ),
});

// ---------------------------------------------------------------------------
// Query pool
// ---------------------------------------------------------------------------

const layerSchema = z.string().trim().min(1).max(50);
const querySchema = z.string().trim().min(1).max(500);

const queryCreateInput = z.object({
  query: querySchema,
  layer: layerSchema,
});

const queryListInput = z.object({
  layer: layerSchema.optional(),
});

const idInput = z.object({
  id: z.string().min(1),
});

export interface PatrolQueryDto {
  id: string;
  tenantId: string;
  query: string;
  layer: string;
  createdAt: Date;
}

export const createPatrolQueryAction = defineAction<
  z.infer<typeof queryCreateInput>,
  PatrolQueryDto
>({
  name: "patrolQuery.create",
  description: "Add one query to the patrol pool.",
  input: queryCreateInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "patrol_query", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row: PatrolQueryDto = {
      id: crypto.randomUUID(),
      tenantId: ctx.actor.tenantId,
      query: input.query,
      layer: input.layer,
      createdAt: new Date(),
    };
    await ctx.db.insert(patrolQueries).values(row);
    return row;
  },
});

export const listPatrolQueriesAction = defineAction<
  z.infer<typeof queryListInput>,
  PatrolQueryDto[]
>({
  name: "patrolQuery.list",
  description: "List queries in the patrol pool, optionally by layer.",
  input: queryListInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: { entity: "patrol_query" },
  handler: async (ctx, input) => {
    const conditions: SQL[] = [eq(patrolQueries.tenantId, ctx.actor.tenantId)];
    if (input.layer !== undefined) {
      conditions.push(eq(patrolQueries.layer, input.layer));
    }
    return ctx.db
      .select()
      .from(patrolQueries)
      .where(and(...conditions))
      .orderBy(desc(patrolQueries.createdAt), desc(patrolQueries.id));
  },
});

export const deletePatrolQueryAction = defineAction<
  z.infer<typeof idInput>,
  { ok: true }
>({
  name: "patrolQuery.delete",
  description: "Remove one query from the patrol pool.",
  input: idInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "patrol_query", entityId: (_out, input) => input.id },
  handler: async (ctx, input) => {
    const deleted = await ctx.db
      .delete(patrolQueries)
      .where(
        and(
          eq(patrolQueries.id, input.id),
          eq(patrolQueries.tenantId, ctx.actor.tenantId),
        ),
      )
      .returning({ id: patrolQueries.id });
    if (deleted.length === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});

// ---------------------------------------------------------------------------
// Patrol tasks
// ---------------------------------------------------------------------------

const ruleConfigSchema = z.object({
  zeroResults: z.boolean().optional(),
  // A zero/negative threshold makes the rule fire trivially; percentages are
  // validated here, at the config-parse boundary, not inside the pure engine.
  resultCountDropPct: z.number().min(1).max(100).optional(),
  categoryConcentrationPct: z.number().min(1).max(100).optional(),
});

const taskNameSchema = z.string().trim().min(1).max(128);
const layersSchema = z.array(layerSchema).min(1);
const intervalMinutesSchema = z.number().int().min(5);
const sampleSizeSchema = z.number().int().min(1).max(20);
const llmThresholdSchema = z.number().int().min(1).max(3);

const taskCreateInput = z.object({
  name: taskNameSchema,
  connectorId: z.string().min(1),
  layers: layersSchema,
  intervalMinutes: intervalMinutesSchema.optional(),
  ruleConfig: ruleConfigSchema.optional(),
  llmJudge: z.boolean().optional(),
  sampleSize: sampleSizeSchema.optional(),
  llmThreshold: llmThresholdSchema.optional(),
});

const taskUpdateInput = z.object({
  id: z.string().min(1),
  name: taskNameSchema.optional(),
  connectorId: z.string().min(1).optional(),
  layers: layersSchema.optional(),
  intervalMinutes: intervalMinutesSchema.optional(),
  enabled: z.boolean().optional(),
  ruleConfig: ruleConfigSchema.optional(),
  llmJudge: z.boolean().optional(),
  sampleSize: sampleSizeSchema.optional(),
  llmThreshold: llmThresholdSchema.optional(),
});

const taskListInput = z.object({});

const hitListInput = z.object({
  taskId: z.string().min(1).optional(),
  caseId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const DEFAULT_INTERVAL_MINUTES = 60;
const DEFAULT_SAMPLE_SIZE = 10;
const DEFAULT_LLM_THRESHOLD = 2;
const HIT_LIST_MAX = 100;

export interface PatrolTaskDto {
  id: string;
  tenantId: string;
  name: string;
  connectorId: string;
  layers: string[];
  intervalMinutes: number;
  enabled: boolean;
  ruleConfig: PatrolRuleConfig | null;
  llmJudge: boolean;
  sampleSize: number;
  llmThreshold: number;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PatrolHitDto {
  id: string;
  tenantId: string;
  runId: string;
  taskId: string;
  query: string;
  rule: string;
  /** Parsed JSON when the stored column is JSON, otherwise the raw string. */
  detail: unknown;
  caseId: string | null;
  createdAt: Date;
}

export interface PatrolTaskRunOutput {
  ok: true;
  /** false when the queue binding is missing or the send failed. */
  enqueued: boolean;
}

/** JSON columns are written by this module; reads stay defensive. */
function parseLayers(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function parseRuleConfig(raw: string | null): PatrolRuleConfig | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    return parsed as PatrolRuleConfig;
  } catch {
    return null;
  }
}

function parseHitDetail(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function addMinutes(from: Date, minutes: number): Date {
  return new Date(from.getTime() + minutes * 60_000);
}

function toTaskDto(row: typeof patrolTasks.$inferSelect): PatrolTaskDto {
  return {
    ...row,
    layers: parseLayers(row.layers),
    ruleConfig: parseRuleConfig(row.ruleConfig),
  };
}

function toHitDto(row: typeof patrolHits.$inferSelect): PatrolHitDto {
  return { ...row, detail: parseHitDetail(row.detail) };
}

/** Tenant-scoped lookup; a foreign id and a missing id are both 404. */
async function findPatrolTask(
  db: Database,
  tenantId: string,
  id: string,
) {
  const [row] = await db
    .select()
    .from(patrolTasks)
    .where(
      and(eq(patrolTasks.id, id), eq(patrolTasks.tenantId, tenantId)),
    )
    .limit(1);
  return row;
}

/** A task may only reference a connector that exists in the same tenant. */
async function requireConnector(
  db: Database,
  tenantId: string,
  connectorId: string,
): Promise<void> {
  const connector = await findConnector(db, tenantId, connectorId);
  if (connector === undefined) {
    throw new ActionError(400, "invalid_params");
  }
}

export const createPatrolTaskAction = defineAction<
  z.infer<typeof taskCreateInput>,
  PatrolTaskDto
>({
  name: "patrolTask.create",
  description: "Create a scheduled patrol task.",
  input: taskCreateInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "patrol_task", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    await requireConnector(ctx.db, ctx.actor.tenantId, input.connectorId);

    const id = crypto.randomUUID();
    const now = new Date();
    const intervalMinutes = input.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES;

    await ctx.db.insert(patrolTasks).values({
      id,
      tenantId: ctx.actor.tenantId,
      name: input.name,
      connectorId: input.connectorId,
      layers: JSON.stringify(input.layers),
      intervalMinutes,
      enabled: true,
      ruleConfig:
        input.ruleConfig === undefined
          ? null
          : JSON.stringify(input.ruleConfig),
      llmJudge: input.llmJudge ?? false,
      sampleSize: input.sampleSize ?? DEFAULT_SAMPLE_SIZE,
      llmThreshold: input.llmThreshold ?? DEFAULT_LLM_THRESHOLD,
      lastRunAt: null,
      // A fresh task waits one full interval before the dispatcher may pick it
      // up; a disabled task (only possible via update) has no next run.
      nextRunAt: addMinutes(now, intervalMinutes),
      createdAt: now,
      updatedAt: now,
    });

    const row = await findPatrolTask(ctx.db, ctx.actor.tenantId, id);
    if (row === undefined) {
      throw new ActionError(500, "internal_server_error");
    }
    return toTaskDto(row);
  },
});

export const listPatrolTasksAction = defineAction<
  z.infer<typeof taskListInput>,
  PatrolTaskDto[]
>({
  name: "patrolTask.list",
  description: "List patrol tasks in the current tenant.",
  input: taskListInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: { entity: "patrol_task" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.tenantId, ctx.actor.tenantId))
      .orderBy(desc(patrolTasks.createdAt), desc(patrolTasks.id));
    return rows.map(toTaskDto);
  },
});

export const getPatrolTaskAction = defineAction<
  z.infer<typeof idInput>,
  PatrolTaskDto
>({
  name: "patrolTask.get",
  description: "Get one patrol task.",
  input: idInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: { entity: "patrol_task", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const row = await findPatrolTask(ctx.db, ctx.actor.tenantId, input.id);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }
    return toTaskDto(row);
  },
});

export const updatePatrolTaskAction = defineAction<
  z.infer<typeof taskUpdateInput>,
  PatrolTaskDto
>({
  name: "patrolTask.update",
  description: "Update a scheduled patrol task.",
  input: taskUpdateInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "patrol_task", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const existing = await findPatrolTask(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (existing === undefined) {
      throw new ActionError(404, "not_found");
    }
    if (input.connectorId !== undefined) {
      await requireConnector(ctx.db, ctx.actor.tenantId, input.connectorId);
    }

    const now = new Date();
    const intervalMinutes =
      input.intervalMinutes ?? existing.intervalMinutes;
    const enabled = input.enabled ?? existing.enabled;

    const set: {
      updatedAt: Date;
      name?: string;
      connectorId?: string;
      layers?: string;
      intervalMinutes?: number;
      enabled?: boolean;
      ruleConfig?: string;
      llmJudge?: boolean;
      sampleSize?: number;
      llmThreshold?: number;
      nextRunAt?: Date | null;
    } = { updatedAt: now };

    if (input.name !== undefined) set.name = input.name;
    if (input.connectorId !== undefined) set.connectorId = input.connectorId;
    if (input.layers !== undefined) set.layers = JSON.stringify(input.layers);
    if (input.intervalMinutes !== undefined) {
      set.intervalMinutes = input.intervalMinutes;
    }
    if (input.enabled !== undefined) set.enabled = input.enabled;
    if (input.ruleConfig !== undefined) {
      set.ruleConfig = JSON.stringify(input.ruleConfig);
    }
    if (input.llmJudge !== undefined) set.llmJudge = input.llmJudge;
    if (input.sampleSize !== undefined) set.sampleSize = input.sampleSize;
    if (input.llmThreshold !== undefined) {
      set.llmThreshold = input.llmThreshold;
    }

    // nextRunAt follows the schedule controls: disabling clears it, while an
    // explicit enable or an interval change restarts the countdown from now.
    if (!enabled) {
      if (input.enabled === false) set.nextRunAt = null;
    } else if (input.enabled === true || input.intervalMinutes !== undefined) {
      set.nextRunAt = addMinutes(now, intervalMinutes);
    }

    await ctx.db
      .update(patrolTasks)
      .set(set)
      .where(
        and(
          eq(patrolTasks.id, input.id),
          eq(patrolTasks.tenantId, ctx.actor.tenantId),
        ),
      );

    const updated = await findPatrolTask(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (updated === undefined) {
      throw new ActionError(404, "not_found");
    }
    return toTaskDto(updated);
  },
});

export const deletePatrolTaskAction = defineAction<
  z.infer<typeof idInput>,
  { ok: true }
>({
  name: "patrolTask.delete",
  description:
    "Delete a patrol task; its runs and hits are kept for retention.",
  input: idInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "patrol_task", entityId: (_out, input) => input.id },
  handler: async (ctx, input) => {
    const deleted = await ctx.db
      .delete(patrolTasks)
      .where(
        and(
          eq(patrolTasks.id, input.id),
          eq(patrolTasks.tenantId, ctx.actor.tenantId),
        ),
      )
      .returning({ id: patrolTasks.id });
    if (deleted.length === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});

export const runPatrolTaskAction = defineAction<
  z.infer<typeof idInput>,
  PatrolTaskRunOutput
>({
  name: "patrolTask.run",
  description: "Run a patrol task now by enqueuing it for the patrol agent.",
  input: idInput,
  permission: caseWritePermission,
  trustDefault: "auto",
  audit: { entity: "patrol_task", entityId: (_out, input) => input.id },
  handler: async (ctx, input) => {
    const task = await findPatrolTask(ctx.db, ctx.actor.tenantId, input.id);
    if (task === undefined) {
      throw new ActionError(404, "not_found");
    }

    // Manual run is explicit human intent and always enqueues, even for a
    // disabled task; the enabled filter lives in the cron dispatcher.
    if (ctx.services.patrolQueue === undefined) {
      console.warn(
        "patrolTask.run: CASE_PATROL binding missing; run skipped",
      );
      return { ok: true, enqueued: false };
    }
    try {
      await ctx.services.patrolQueue.send({
        taskId: task.id,
        tenantId: ctx.actor.tenantId,
      });
      return { ok: true, enqueued: true };
    } catch (error) {
      console.error("patrolTask.run: patrol enqueue failed", error);
      return { ok: true, enqueued: false };
    }
  },
});

// ---------------------------------------------------------------------------
// Patrol hits
// ---------------------------------------------------------------------------

export const listPatrolHitsAction = defineAction<
  z.infer<typeof hitListInput>,
  PatrolHitDto[]
>({
  name: "patrolHit.list",
  description: "List the most recent patrol hits, newest first.",
  input: hitListInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: { entity: "patrol_hit" },
  handler: async (ctx, input) => {
    const conditions: SQL[] = [eq(patrolHits.tenantId, ctx.actor.tenantId)];
    if (input.taskId !== undefined) {
      conditions.push(eq(patrolHits.taskId, input.taskId));
    }
    if (input.caseId !== undefined) {
      conditions.push(eq(patrolHits.caseId, input.caseId));
    }

    const rows = await ctx.db
      .select()
      .from(patrolHits)
      .where(and(...conditions))
      .orderBy(desc(patrolHits.createdAt), sql`rowid desc`)
      .limit(input.limit ?? HIT_LIST_MAX);

    return rows.map(toHitDto);
  },
});
