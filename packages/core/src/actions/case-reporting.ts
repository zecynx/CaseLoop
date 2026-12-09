import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { buildCsv } from "../domain/csv";
import type {
  CaseSeverity,
  CaseSource,
  CaseStatus,
} from "../db/schema";
import { attributions, cases } from "../db/schema";
import { caseReadPermission } from "./case";
import { ActionError, defineAction } from "./types";

const CASE_STATUSES = [
  "new",
  "triaged",
  "attributed",
  "fixing",
  "pending_regression",
  "closed",
  "reopened",
] as const satisfies readonly CaseStatus[];

const CASE_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const satisfies readonly CaseSeverity[];

const CASE_SOURCES = [
  "manual",
  "webhook",
  "patrol",
] as const satisfies readonly CaseSource[];

export interface CaseSummary {
  total: number;
  open: number;
  closed: number;
  reopened: number;
  awaitingAttribution: number;
  recurrenceTotal: number;
  byStatus: Record<CaseStatus, number>;
  bySeverity: Record<CaseSeverity, number>;
  bySource: Record<CaseSource, number>;
}

function emptyCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

/** A date-only filter (`YYYY-MM-DD`) means the whole UTC day, not midnight. */
function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function nextUtcDay(value: Date): Date {
  const next = new Date(value.getTime());
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

const summaryInput = z.object({});

const isoDate = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "invalid date");

const exportInput = z.object({
  status: z.enum(CASE_STATUSES).optional(),
  source: z.enum(CASE_SOURCES).optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  maxRows: z.number().int().min(1).max(5000).optional(),
});

export interface CaseExportOutput {
  filename: string;
  contentType: "text/csv; charset=utf-8";
  content: string;
  rowCount: number;
  truncated: boolean;
}

const EXPORT_COLUMNS = [
  "id",
  "query",
  "title",
  "description",
  "source",
  "status",
  "severity",
  "assignee_id",
  "recurrence_count",
  "attribution_category",
  "created_at",
  "updated_at",
];

export const caseSummaryAction = defineAction<
  z.infer<typeof summaryInput>,
  CaseSummary
>({
  name: "case.summary",
  description: "Summarize cases by status, severity and source.",
  input: summaryInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: { entity: "case" },
  handler: async (ctx) => {
    const tenant = ctx.actor.tenantId;

    const [statusRows, severityRows, sourceRows, recurrenceRows] =
      await Promise.all([
        ctx.db
          .select({
            status: cases.status,
            count: sql<number>`count(*)`,
          })
          .from(cases)
          .where(eq(cases.tenantId, tenant))
          .groupBy(cases.status),
        ctx.db
          .select({
            severity: cases.severity,
            count: sql<number>`count(*)`,
          })
          .from(cases)
          .where(eq(cases.tenantId, tenant))
          .groupBy(cases.severity),
        ctx.db
          .select({
            source: cases.source,
            count: sql<number>`count(*)`,
          })
          .from(cases)
          .where(eq(cases.tenantId, tenant))
          .groupBy(cases.source),
        ctx.db
          .select({
            total: sql<number>`coalesce(sum(${cases.recurrenceCount}), 0)`,
          })
          .from(cases)
          .where(eq(cases.tenantId, tenant)),
      ]);

    const byStatus = emptyCounts(CASE_STATUSES);
    for (const row of statusRows) {
      byStatus[row.status] = Number(row.count);
    }

    const bySeverity = emptyCounts(CASE_SEVERITIES);
    for (const row of severityRows) {
      bySeverity[row.severity] = Number(row.count);
    }

    const bySource = emptyCounts(CASE_SOURCES);
    for (const row of sourceRows) {
      bySource[row.source] = Number(row.count);
    }

    const total = CASE_STATUSES.reduce((sum, status) => sum + byStatus[status], 0);

    return {
      total,
      open: total - byStatus.closed,
      closed: byStatus.closed,
      reopened: byStatus.reopened,
      awaitingAttribution: byStatus.triaged,
      recurrenceTotal: Number(recurrenceRows[0]?.total ?? 0),
      byStatus,
      bySeverity,
      bySource,
    };
  },
});

export const caseExportAction = defineAction<
  z.infer<typeof exportInput>,
  CaseExportOutput
>({
  name: "case.export",
  description: "Export cases as CSV with optional filters.",
  input: exportInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: {
    entity: "case",
    detail: (out, input) => ({
      filters: {
        status: input.status,
        source: input.source,
        severity: input.severity,
        from: input.from,
        to: input.to,
        maxRows: input.maxRows,
      },
      rowCount: out.rowCount,
      truncated: out.truncated,
    }),
  },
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
    const from = input.from === undefined ? undefined : new Date(input.from);
    const to = input.to === undefined ? undefined : new Date(input.to);
    const toExclusive =
      to !== undefined && input.to !== undefined && isDateOnly(input.to)
        ? nextUtcDay(to)
        : undefined;

    if (from !== undefined && to !== undefined) {
      const upper = toExclusive ?? to;
      if (toExclusive !== undefined ? from >= upper : from > upper) {
        throw new ActionError(400, "invalid_params");
      }
    }
    if (from !== undefined) {
      conditions.push(gte(cases.createdAt, from));
    }
    if (toExclusive !== undefined) {
      conditions.push(lt(cases.createdAt, toExclusive));
    } else if (to !== undefined) {
      conditions.push(lte(cases.createdAt, to));
    }

    const maxRows = input.maxRows ?? 5000;
    const rows = await ctx.db
      .select({
        id: cases.id,
        query: cases.query,
        title: cases.title,
        description: cases.description,
        source: cases.source,
        status: cases.status,
        severity: cases.severity,
        assigneeId: cases.assigneeId,
        recurrenceCount: cases.recurrenceCount,
        category: attributions.category,
        createdAt: cases.createdAt,
        updatedAt: cases.updatedAt,
      })
      .from(cases)
      .leftJoin(
        attributions,
        eq(cases.currentAttributionId, attributions.id),
      )
      .where(and(...conditions))
      .orderBy(desc(cases.createdAt), desc(cases.id))
      .limit(maxRows + 1);

    const truncated = rows.length > maxRows;
    const page = truncated ? rows.slice(0, maxRows) : rows;
    const content = buildCsv(
      EXPORT_COLUMNS,
      page.map((row) => [
        row.id,
        row.query,
        row.title,
        row.description,
        row.source,
        row.status,
        row.severity,
        row.assigneeId,
        row.recurrenceCount,
        row.category,
        row.createdAt.toISOString(),
        row.updatedAt.toISOString(),
      ]),
    );

    return {
      filename: `caseloop-cases-${new Date().toISOString().slice(0, 10)}.csv`,
      contentType: "text/csv; charset=utf-8",
      content,
      rowCount: page.length,
      truncated,
    };
  },
});

const MAX_VARIANT_IDS = 80;

const statsByVariantInput = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  variantIds: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(MAX_VARIANT_IDS)
    .optional(),
  statuses: z.array(z.enum(CASE_STATUSES)).min(1).max(7).optional(),
  openOnly: z.boolean().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
});

export interface VariantStatusCounts {
  new: number;
  triaged: number;
  attributed: number;
  fixing: number;
  pending_regression: number;
  closed: number;
  reopened: number;
}

export interface VariantSeverityCounts {
  low: number;
  medium: number;
  high: number;
  critical: number;
}

export interface VariantStatsRow {
  variantId: string;
  variantKey: string | null;
  total: number;
  byStatus: VariantStatusCounts;
  bySeverity: VariantSeverityCounts;
}

export interface CaseStatsByVariantOutput {
  variants: VariantStatsRow[];
  untagged: {
    total: number;
    byStatus: VariantStatusCounts;
    bySeverity: VariantSeverityCounts;
  };
}

export const caseStatsByVariantAction = defineAction<
  z.infer<typeof statsByVariantInput>,
  CaseStatsByVariantOutput
>({
  name: "case.statsByVariant",
  description: "Summarize cases by variant, status and severity.",
  input: statsByVariantInput,
  permission: caseReadPermission,
  trustDefault: "auto",
  audit: { entity: "case" },
  handler: async (ctx, input) => {
    const conditions: SQL[] = [eq(cases.tenantId, ctx.actor.tenantId)];

    const from = input.from === undefined ? undefined : new Date(input.from);
    const to = input.to === undefined ? undefined : new Date(input.to);
    const toExclusive =
      to !== undefined && input.to !== undefined && isDateOnly(input.to)
        ? nextUtcDay(to)
        : undefined;

    if (from !== undefined && to !== undefined) {
      const upper = toExclusive ?? to;
      if (toExclusive !== undefined ? from >= upper : from > upper) {
        throw new ActionError(400, "invalid_params");
      }
    }
    if (from !== undefined) {
      conditions.push(gte(cases.createdAt, from));
    }
    if (toExclusive !== undefined) {
      conditions.push(lt(cases.createdAt, toExclusive));
    } else if (to !== undefined) {
      conditions.push(lte(cases.createdAt, to));
    }
    if (input.statuses !== undefined) {
      conditions.push(inArray(cases.status, input.statuses));
    }
    if (input.openOnly === true) {
      conditions.push(ne(cases.status, "closed"));
    }
    if (input.severity !== undefined) {
      conditions.push(eq(cases.severity, input.severity));
    }

    const taggedConditions: SQL[] = [...conditions, isNotNull(cases.variantId)];
    if (input.variantIds !== undefined) {
      taggedConditions.push(inArray(cases.variantId, input.variantIds));
    }

    const taggedRows = await ctx.db
      .select({
        variantId: cases.variantId,
        variantKey: cases.variantKey,
        status: cases.status,
        severity: cases.severity,
        count: sql<number>`count(*)`,
      })
      .from(cases)
      .where(and(...taggedConditions))
      .groupBy(cases.variantId, cases.variantKey, cases.status, cases.severity);

    const untaggedRows =
      input.variantIds === undefined
        ? await ctx.db
            .select({
              status: cases.status,
              severity: cases.severity,
              count: sql<number>`count(*)`,
            })
            .from(cases)
            .where(and(...conditions, isNull(cases.variantId)))
            .groupBy(cases.status, cases.severity)
        : [];

    const variants = new Map<string, VariantStatsRow>();
    for (const row of taggedRows) {
      if (row.variantId === null) continue;
      const key = JSON.stringify([row.variantId, row.variantKey]);
      let entry = variants.get(key);
      if (entry === undefined) {
        entry = {
          variantId: row.variantId,
          variantKey: row.variantKey,
          total: 0,
          byStatus: emptyCounts(CASE_STATUSES),
          bySeverity: emptyCounts(CASE_SEVERITIES),
        };
        variants.set(key, entry);
      }
      const count = Number(row.count);
      entry.total += count;
      entry.byStatus[row.status] += count;
      entry.bySeverity[row.severity] += count;
    }

    const untagged = {
      total: 0,
      byStatus: emptyCounts(CASE_STATUSES),
      bySeverity: emptyCounts(CASE_SEVERITIES),
    };
    for (const row of untaggedRows) {
      const count = Number(row.count);
      untagged.total += count;
      untagged.byStatus[row.status] += count;
      untagged.bySeverity[row.severity] += count;
    }

    const sorted = [...variants.values()].sort((a, b) => {
      if (a.variantId < b.variantId) return -1;
      if (a.variantId > b.variantId) return 1;
      if (a.variantKey === b.variantKey) return 0;
      if (a.variantKey === null) return -1;
      if (b.variantKey === null) return 1;
      if (a.variantKey < b.variantKey) return -1;
      if (a.variantKey > b.variantKey) return 1;
      return 0;
    });

    return { variants: sorted, untagged };
  },
});
