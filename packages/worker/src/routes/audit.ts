import {
  and,
  desc,
  eq,
  gte,
  lt,
  lte,
  or,
  type SQL,
} from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { createDb } from "../db/client";
import { auditLogs } from "../db/schema";
import {
  requireAuth,
  requireRole,
  type AppEnv,
} from "../middleware/auth";
import { tenantScope } from "../middleware/tenant";
import { zValidator } from "../validation";

export const AUDIT_PAGE_SIZE = 50;

/**
 * `from`/`to` are instants: anything `Date` can parse (ISO strings are what the
 * web app sends). Both bounds are inclusive.
 */
const querySchema = z.object({
  action: z.string().min(1).optional(),
  entity: z.string().min(1).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  // `<unix-seconds>:<row-id>` — the id breaks ties within the same second.
  cursor: z
    .string()
    .regex(/^\d{1,10}:.+$/)
    .optional(),
});

export interface AuditRow {
  id: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  detail: unknown;
  createdAt: Date;
}

/** `detail` is stored as JSON text; tolerate legacy/plain-text rows. */
function parseDetail(detail: string | null): unknown {
  if (detail === null) return null;
  try {
    return JSON.parse(detail) as unknown;
  } catch {
    return detail;
  }
}

function cursorCondition(cursor: string): SQL | undefined {
  const separator = cursor.indexOf(":");
  const createdAt = new Date(Number(cursor.slice(0, separator)) * 1_000);
  const id = cursor.slice(separator + 1);
  return or(
    lt(auditLogs.createdAt, createdAt),
    and(eq(auditLogs.createdAt, createdAt), lt(auditLogs.id, id)),
  );
}

export const auditRoutes = new Hono<AppEnv>();

auditRoutes.get(
  "/",
  requireAuth,
  tenantScope,
  requireRole("tenant_admin"),
  zValidator("query", querySchema),
  async (c) => {
    const actor = c.get("actor");
    if (actor === undefined) {
      return c.json({ error: "unauthorized" }, 401);
    }

    const { action, entity, from, to, cursor } = c.req.valid("query");
    const conditions: SQL[] = [eq(auditLogs.tenantId, actor.tenantId)];
    if (action !== undefined) {
      conditions.push(eq(auditLogs.action, action));
    }
    if (entity !== undefined) {
      conditions.push(eq(auditLogs.entity, entity));
    }
    if (from !== undefined) {
      conditions.push(gte(auditLogs.createdAt, from));
    }
    if (to !== undefined) {
      conditions.push(lte(auditLogs.createdAt, to));
    }
    if (cursor !== undefined) {
      const condition = cursorCondition(cursor);
      if (condition !== undefined) {
        conditions.push(condition);
      }
    }

    // One extra row tells us whether another page exists without a COUNT.
    const rows = await createDb(c.env)
      .select({
        id: auditLogs.id,
        userId: auditLogs.userId,
        action: auditLogs.action,
        entity: auditLogs.entity,
        entityId: auditLogs.entityId,
        detail: auditLogs.detail,
        createdAt: auditLogs.createdAt,
      })
      .from(auditLogs)
      .where(and(...conditions))
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(AUDIT_PAGE_SIZE + 1);

    const page = rows.slice(0, AUDIT_PAGE_SIZE).map(
      (row): AuditRow => ({ ...row, detail: parseDetail(row.detail) }),
    );
    const last = page[page.length - 1];

    return c.json({
      rows: page,
      ...(rows.length > AUDIT_PAGE_SIZE && last !== undefined
        ? {
            nextCursor: `${Math.floor(last.createdAt.getTime() / 1_000)}:${last.id}`,
          }
        : {}),
    });
  },
);
