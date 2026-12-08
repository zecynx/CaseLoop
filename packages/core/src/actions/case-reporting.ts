import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type {
  CaseSeverity,
  CaseSource,
  CaseStatus,
} from "../db/schema";
import { cases } from "../db/schema";
import { caseReadPermission } from "./case";
import { defineAction } from "./types";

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

const summaryInput = z.object({});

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
