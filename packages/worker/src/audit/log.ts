import type { DrizzleDb } from "../db/client";
import { auditLogs } from "../db/schema";

export interface AuditLogEntry {
  tenantId: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  detail?: unknown;
}

/**
 * Persist one audit row. Never throws: a failed audit write is logged and the
 * caller's business result is unaffected (append-only, best-effort audit).
 */
export async function writeAuditLog(
  db: DrizzleDb,
  entry: AuditLogEntry,
): Promise<void> {
  try {
    const detail =
      entry.detail === undefined ? null : (JSON.stringify(entry.detail) ?? null);
    await db.insert(auditLogs).values({
      id: crypto.randomUUID(),
      tenantId: entry.tenantId,
      userId: entry.userId,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      detail,
    });
  } catch (error) {
    console.error("audit log write failed", error);
  }
}

/**
 * Fire-and-forget audit helper for callers that must not wait. Dispatch uses
 * `writeAuditLog` directly so the row exists before the response is returned.
 */
export function auditLog(db: DrizzleDb, entry: AuditLogEntry): void {
  void writeAuditLog(db, entry);
}
