import { and, desc, eq, isNull, or } from "drizzle-orm";
import type { NormalizedItem } from "../connector/rest";
import type { DrizzleDb } from "../db/client";
import { attributions, caseEvents, cases, snapshots } from "../db/schema";
import { parseItems } from "./capture";
import type { PlaybookStep, PlaybookStepType } from "./playbook";
import { computeDiff } from "./snapshot-diff";

export type StepStatus = "completed" | "skipped" | "failed";

export interface StepResult {
  type: PlaybookStepType;
  status: StepStatus;
  /** Human-readable Chinese reason; set for skipped and failed steps. */
  reason?: string;
  /** Compact, JSON-serializable evidence for the LLM hypothesis step. */
  evidence?: unknown;
}

/** Matches the snapshot capture fetch size — evidence is one page, not a dump. */
const EVIDENCE_ITEM_LIMIT = 20;

/** Timeline is summarized, not replayed: the newest events plus a total count. */
const TIMELINE_EVENT_LIMIT = 20;

type SnapshotRow = typeof snapshots.$inferSelect;

interface SnapshotGroup {
  connectorId: string;
  query: string;
  /** Newest first; only the first two entries are ever needed. */
  rows: SnapshotRow[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * `parseItems` deliberately degrades invalid JSON to an empty array, which is
 * right for capture but wrong here: a corrupt snapshot must fail its evidence
 * step instead of masquerading as a legitimately empty result set. Validate
 * the raw column first, then hand the decode to the shared parser.
 */
function readItems(raw: string): NormalizedItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("快照条目 JSON 损坏");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("快照条目格式非法");
  }
  return parseItems(raw);
}

function safeParseJson(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function payloadObject(raw: string | null): Record<string, unknown> | null {
  const parsed = safeParseJson(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * The evidence set (design §4): this case's snapshots UNION case-less patrol
 * snapshots with the same (tenant, query). Grouping by (connectorId, query)
 * keeps diffs from mixing connectors.
 */
async function loadSnapshotGroups(
  db: DrizzleDb,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
): Promise<SnapshotGroup[]> {
  const rows = await db
    .select()
    .from(snapshots)
    .where(
      and(
        eq(snapshots.tenantId, tenantId),
        or(
          eq(snapshots.caseId, caseRow.id),
          and(
            isNull(snapshots.caseId),
            eq(snapshots.query, caseRow.query),
            eq(snapshots.trigger, "patrol"),
          ),
        ),
      ),
    )
    .orderBy(desc(snapshots.createdAt), desc(snapshots.id));

  const groups = new Map<string, SnapshotGroup>();
  for (const row of rows) {
    const key = `${row.connectorId}\u0000${row.query}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        connectorId: row.connectorId,
        query: row.query,
        rows: [row],
      });
    } else {
      group.rows.push(row);
    }
  }
  return [...groups.values()];
}

function snapshotMeta(row: SnapshotRow) {
  return {
    snapshotId: row.id,
    connectorId: row.connectorId,
    query: row.query,
    createdAt: row.createdAt.toISOString(),
  };
}

function queryShape(query: string) {
  const chars = Array.from(query);
  const specialChars = [
    ...new Set(chars.filter((char) => /[^A-Za-z0-9\u4e00-\u9fff\s]/.test(char))),
  ];
  return {
    length: chars.length,
    hasSpecialChars: specialChars.length > 0,
    specialChars,
  };
}

function categoryTop5(items: NormalizedItem[]) {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.category !== null && item.category.length > 0) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.category < b.category ? -1 : a.category > b.category ? 1 : 0),
    )
    .slice(0, 5);
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

async function latestSnapshotStep(
  db: DrizzleDb,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
): Promise<StepResult> {
  const groups = await loadSnapshotGroups(db, tenantId, caseRow);
  if (groups.length === 0) {
    return { type: "latest_snapshot", status: "skipped", reason: "无可用快照" };
  }

  const evidence = groups.map((group) => {
    const latest = group.rows[0];
    return {
      ...snapshotMeta(latest),
      items: readItems(latest.items).slice(0, EVIDENCE_ITEM_LIMIT),
    };
  });

  return { type: "latest_snapshot", status: "completed", evidence };
}

async function snapshotDiffStep(
  db: DrizzleDb,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
): Promise<StepResult> {
  const groups = await loadSnapshotGroups(db, tenantId, caseRow);

  const evidence = groups
    .filter((group) => group.rows.length >= 2)
    .map((group) => {
      const [latest, previous] = group.rows;
      const diff = computeDiff(
        readItems(previous.items),
        readItems(latest.items),
      );
      if (diff === null) {
        // Unreachable: the filter guarantees a previous snapshot. Fail the
        // step instead of silently reporting an empty diff.
        throw new Error("快照差异计算失败");
      }
      return {
        connectorId: group.connectorId,
        query: group.query,
        snapshotId: latest.id,
        previousSnapshotId: previous.id,
        added: diff.added,
        removed: diff.removed,
        rankChanged: diff.rankChanged,
        total: diff.total,
      };
    });

  if (evidence.length === 0) {
    return { type: "snapshot_diff", status: "skipped", reason: "快照不足两条" };
  }
  return { type: "snapshot_diff", status: "completed", evidence };
}

async function queryFeaturesStep(
  db: DrizzleDb,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
): Promise<StepResult> {
  const groups = await loadSnapshotGroups(db, tenantId, caseRow);
  const newest = groups[0]?.rows[0];

  // The step must always produce something: with no snapshot the query text
  // alone still yields length/special-character features.
  const evidence = {
    ...queryShape(caseRow.query),
    categoryTop5:
      newest === undefined ? [] : categoryTop5(readItems(newest.items)),
  };
  return { type: "query_features", status: "completed", evidence };
}

async function caseHistoryStep(
  db: DrizzleDb,
  caseRow: typeof cases.$inferSelect,
): Promise<StepResult> {
  const events = await db
    .select()
    .from(caseEvents)
    .where(eq(caseEvents.caseId, caseRow.id))
    .orderBy(desc(caseEvents.createdAt), desc(caseEvents.id));
  const history = await db
    .select()
    .from(attributions)
    .where(eq(attributions.caseId, caseRow.id))
    .orderBy(desc(attributions.createdAt), desc(attributions.id));

  if (events.length === 0 && history.length === 0) {
    return { type: "case_history", status: "skipped", reason: "无历史" };
  }

  // Rejection reasons live on the attribution timeline event, not the row.
  // Events arrive newest first, so the first reason seen for an attribution
  // is the latest one.
  const reasons = new Map<string, string>();
  for (const event of events) {
    const payload = payloadObject(event.payload);
    const attributionId = payload?.attributionId;
    const reason = payload?.reason;
    if (
      typeof attributionId === "string" &&
      typeof reason === "string" &&
      !reasons.has(attributionId)
    ) {
      reasons.set(attributionId, reason);
    }
  }

  const evidence = {
    status: caseRow.status,
    severity: caseRow.severity,
    source: caseRow.source,
    recurrenceCount: caseRow.recurrenceCount,
    eventCount: events.length,
    recentEvents: events.slice(0, TIMELINE_EVENT_LIMIT).map((event) => ({
      kind: event.kind,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      createdAt: event.createdAt.toISOString(),
    })),
    attributions: history.map((attribution) => {
      const summary: {
        category: string;
        status: string;
        reason?: string;
      } = {
        category: attribution.category,
        status: attribution.status,
      };
      const reason = reasons.get(attribution.id);
      if (reason !== undefined) {
        summary.reason = reason;
      }
      return summary;
    }),
  };

  return { type: "case_history", status: "completed", evidence };
}

async function executeStep(
  db: DrizzleDb,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
  type: PlaybookStepType,
): Promise<StepResult> {
  switch (type) {
    case "latest_snapshot":
      return latestSnapshotStep(db, tenantId, caseRow);
    case "snapshot_diff":
      return snapshotDiffStep(db, tenantId, caseRow);
    case "query_features":
      return queryFeaturesStep(db, tenantId, caseRow);
    case "case_history":
      return caseHistoryStep(db, caseRow);
    case "llm_hypothesis":
      // Never an evidence step; the caller filters it out. Defensive only.
      return { type, status: "skipped", reason: "非证据步骤" };
  }
}

/**
 * Runs the enabled evidence steps in order. Each step is isolated: one throw
 * records that step as failed and the run continues with the remaining steps.
 * `llm_hypothesis` is not executed here (the caller runs it last).
 */
export async function runEvidenceSteps(
  db: DrizzleDb,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
  steps: PlaybookStep[],
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const step of steps) {
    if (!step.enabled || step.type === "llm_hypothesis") continue;
    try {
      results.push(await executeStep(db, tenantId, caseRow, step.type));
    } catch (error) {
      results.push({
        type: step.type,
        status: "failed",
        reason: `步骤执行失败：${
          error instanceof Error ? error.message : "未知错误"
        }`,
      });
    }
  }
  return results;
}
