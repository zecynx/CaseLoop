import { and, desc, eq, inArray, isNotNull, isNull, lt, or, type SQL } from "drizzle-orm";
import type { Database } from "../db/database";
import { snapshots } from "../db/schema";

/** Snapshots kept per retention group (case, or patrol query when case-less). */
export const SNAPSHOT_KEEP = 10;

/**
 * D1 caps bound parameters per statement (100); 50 ids plus the group and
 * cutoff predicates stays comfortably below it.
 */
const DELETE_CHUNK = 50;

type RetentionGroup =
  | { kind: "case"; tenantId: string; caseId: string }
  | {
      kind: "query";
      tenantId: string;
      connectorId: string;
      query: string;
    };

function groupCondition(group: RetentionGroup): SQL {
  if (group.kind === "case") {
    return and(
      eq(snapshots.tenantId, group.tenantId),
      eq(snapshots.caseId, group.caseId),
    ) as SQL;
  }
  return and(
    eq(snapshots.tenantId, group.tenantId),
    isNull(snapshots.caseId),
    eq(snapshots.connectorId, group.connectorId),
    eq(snapshots.query, group.query),
  ) as SQL;
}

/** Strictly older than the cutoff row in (createdAt desc, id desc) order. */
function olderThanCutoff(cutoff: { createdAt: Date; id: string }): SQL {
  return or(
    lt(snapshots.createdAt, cutoff.createdAt),
    and(
      eq(snapshots.createdAt, cutoff.createdAt),
      lt(snapshots.id, cutoff.id),
    ),
  ) as SQL;
}

/**
 * Keeps the newest SNAPSHOT_KEEP rows in one group. The DELETE re-applies the
 * cutoff predicate (not just the candidate ids), so a row inserted between the
 * candidate read and the delete is never accidentally removed.
 */
async function retainGroup(
  db: Database,
  group: RetentionGroup,
): Promise<number> {
  const newest = await db
    .select({ createdAt: snapshots.createdAt, id: snapshots.id })
    .from(snapshots)
    .where(groupCondition(group))
    .orderBy(desc(snapshots.createdAt), desc(snapshots.id))
    .limit(SNAPSHOT_KEEP);

  if (newest.length < SNAPSHOT_KEEP) return 0;
  const cutoff = newest[newest.length - 1];
  if (cutoff === undefined) return 0;

  let deleted = 0;
  for (;;) {
    const candidates = await db
      .select({ id: snapshots.id })
      .from(snapshots)
      .where(and(groupCondition(group), olderThanCutoff(cutoff)))
      .limit(DELETE_CHUNK);
    if (candidates.length === 0) break;

    const removed = await db
      .delete(snapshots)
      .where(
        and(
          groupCondition(group),
          olderThanCutoff(cutoff),
          inArray(
            snapshots.id,
            candidates.map((candidate) => candidate.id),
          ),
        ),
      )
      .returning({ id: snapshots.id });
    deleted += removed.length;

    if (candidates.length < DELETE_CHUNK) break;
  }

  return deleted;
}

/**
 * Cron retention: keep the latest SNAPSHOT_KEEP snapshots per case, or per
 * (tenant, connector, query) for snapshots without a case (patrol replay).
 * Idempotent: a second run over unchanged data deletes nothing.
 */
export async function runSnapshotRetention(
  db: Database,
): Promise<{ deleted: number }> {
  const caseGroups = await db
    .selectDistinct({
      tenantId: snapshots.tenantId,
      caseId: snapshots.caseId,
    })
    .from(snapshots)
    .where(isNotNull(snapshots.caseId));

  const queryGroups = await db
    .selectDistinct({
      tenantId: snapshots.tenantId,
      connectorId: snapshots.connectorId,
      query: snapshots.query,
    })
    .from(snapshots)
    .where(isNull(snapshots.caseId));

  let deleted = 0;
  for (const group of caseGroups) {
    if (group.caseId === null) continue;
    deleted += await retainGroup(db, {
      kind: "case",
      tenantId: group.tenantId,
      caseId: group.caseId,
    });
  }
  for (const group of queryGroups) {
    deleted += await retainGroup(db, {
      kind: "query",
      tenantId: group.tenantId,
      connectorId: group.connectorId,
      query: group.query,
    });
  }

  return { deleted };
}
