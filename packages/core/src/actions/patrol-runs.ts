import { and, desc, eq, lt, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { patrolRuns, patrolTasks } from "../db/schema";
import { caseReadPermission } from "./case";
import { defineAction } from "./types";

export const PATROL_RUN_PAGE_SIZE = 50;

const runStatus = ["running", "completed", "failed"] as const;

const listInput = z.object({
  taskId: z.string().min(1).optional(),
  status: z.enum(runStatus).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,10}:.+$/)
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export interface PatrolRunDto {
  id: string;
  taskId: string;
  taskName: string | null;
  status: (typeof runStatus)[number];
  stats: unknown;
  startedAt: Date;
  finishedAt: Date | null;
  createdAt: Date;
}

export interface PatrolRunListOutput {
  rows: PatrolRunDto[];
  nextCursor?: string;
}

function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function cursorCondition(cursor: string): SQL | undefined {
  const separator = cursor.indexOf(":");
  const startedAt = new Date(Number(cursor.slice(0, separator)) * 1_000);
  const id = cursor.slice(separator + 1);
  return or(
    lt(patrolRuns.startedAt, startedAt),
    and(eq(patrolRuns.startedAt, startedAt), lt(patrolRuns.id, id)),
  );
}

export const listPatrolRunsAction = defineAction<
  z.infer<typeof listInput>,
  PatrolRunListOutput
>({
  name: "patrolRun.list",
  description: "List patrol runs in the current tenant, newest first.",
  input: listInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: { entity: "patrol_run" },
  handler: async (ctx, input) => {
    const conditions: SQL[] = [eq(patrolRuns.tenantId, ctx.actor.tenantId)];
    if (input.taskId !== undefined) {
      conditions.push(eq(patrolRuns.taskId, input.taskId));
    }
    if (input.status !== undefined) {
      conditions.push(eq(patrolRuns.status, input.status));
    }
    if (input.cursor !== undefined) {
      const condition = cursorCondition(input.cursor);
      if (condition !== undefined) conditions.push(condition);
    }

    const pageSize = input.limit ?? PATROL_RUN_PAGE_SIZE;
    const rows = await ctx.db
      .select({
        id: patrolRuns.id,
        taskId: patrolRuns.taskId,
        taskName: patrolTasks.name,
        status: patrolRuns.status,
        stats: patrolRuns.stats,
        startedAt: patrolRuns.startedAt,
        finishedAt: patrolRuns.finishedAt,
        createdAt: patrolRuns.createdAt,
      })
      .from(patrolRuns)
      .leftJoin(patrolTasks, eq(patrolRuns.taskId, patrolTasks.id))
      .where(and(...conditions))
      .orderBy(desc(patrolRuns.startedAt), desc(patrolRuns.id))
      .limit(pageSize + 1);

    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];

    return {
      rows: page.map((row) => ({
        ...row,
        taskName: row.taskName ?? null,
        stats: parseJson(row.stats),
      })),
      ...(rows.length > pageSize && last !== undefined
        ? {
            nextCursor: `${Math.floor(last.startedAt.getTime() / 1_000)}:${last.id}`,
          }
        : {}),
    };
  },
});
