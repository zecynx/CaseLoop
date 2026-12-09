import { and, eq, isNull } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { parseScopes } from "../actions/scopes";
import type { Actor } from "../actions/types";
import { readSessionWithRenewal, SESSION_TTL_SECONDS } from "../auth/session";
import { hashApiToken } from "../auth/token";
import type { Database } from "../db/database";
import {
  apiTokens,
  memberships,
  users,
  type MembershipRole,
} from "../db/schema";
import { type AppEnv, dbFor, services } from "../runtime/context";
import type { SessionStore } from "../runtime/services";

export const SESSION_COOKIE = "cl_session";

/** Throttle token `last_used_at` writes to once per hour (KV/D1 write budget). */
const LAST_USED_WRITE_INTERVAL_MS = 3_600_000;

export interface AuthVariables {
  actor?: Actor;
  tenantId?: string;
}

export function buildSessionCookie(token: string, secure = true): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly;${secure ? " Secure;" : ""} SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
}

export function clearSessionCookie(secure = true): string {
  return `${SESSION_COOKIE}=; HttpOnly;${secure ? " Secure;" : ""} SameSite=Lax; Path=/; Max-Age=0`;
}

/** Extract the session token from a raw Cookie header, if present. */
export function parseSessionCookie(header: string | undefined): string | null {
  if (header === undefined) return null;
  for (const part of header.split(";")) {
    const pair = part.trim();
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    if (pair.slice(0, separator) === SESSION_COOKIE) {
      const value = pair.slice(separator + 1);
      return value === "" ? null : value;
    }
  }
  return null;
}

async function findActiveUser(db: Database, userId: string) {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user !== undefined && user.status === "active" ? user : null;
}

async function findMembershipRole(
  db: Database,
  userId: string,
  tenantId: string,
): Promise<MembershipRole | null> {
  const [membership] = await db
    .select()
    .from(memberships)
    .where(
      and(eq(memberships.userId, userId), eq(memberships.tenantId, tenantId)),
    )
    .limit(1);
  return membership?.role ?? null;
}

async function touchTokenUsage(
  db: Database,
  token: { id: string; lastUsedAt: Date | null },
): Promise<void> {
  const now = Date.now();
  if (
    token.lastUsedAt !== null &&
    now - token.lastUsedAt.getTime() < LAST_USED_WRITE_INTERVAL_MS
  ) {
    return;
  }
  try {
    await db
      .update(apiTokens)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(apiTokens.id, token.id));
  } catch (error) {
    // Usage bookkeeping is best-effort; the credential is still valid.
    console.error("api token last_used_at update failed", error);
  }
}

async function resolveTokenActor(
  db: Database,
  token: string,
): Promise<Actor | null> {
  if (token === "") return null;

  const tokenHash = await hashApiToken(token);
  const [apiToken] = await db
    .select()
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.tokenHash, tokenHash),
        isNull(apiTokens.revokedAt),
      ),
    )
    .limit(1);
  if (apiToken === undefined) return null;

  if ((await findActiveUser(db, apiToken.userId)) === null) return null;
  const role = await findMembershipRole(db, apiToken.userId, apiToken.tenantId);
  if (role === null) return null;

  await touchTokenUsage(db, apiToken);
  return {
    type: "token",
    userId: apiToken.userId,
    tenantId: apiToken.tenantId,
    role,
    authMethod: "token",
    scopes: parseScopes(apiToken.scopes),
  };
}

async function resolveSessionActor(
  db: Database,
  store: SessionStore,
  token: string,
): Promise<Actor | null> {
  const result = await readSessionWithRenewal(store, token);
  if (result === null) return null;

  const { session } = result;
  if ((await findActiveUser(db, session.userId)) === null) return null;
  const role = await findMembershipRole(db, session.userId, session.tenantId);
  if (role === null) return null;

  return {
    type: "user",
    userId: session.userId,
    tenantId: session.tenantId,
    role,
    authMethod: "session",
    scopes: ["*"],
  };
}

async function resolveActor(c: Context<AppEnv>): Promise<Actor | null> {
  const db = dbFor(c);
  try {
    const authorization = c.req.header("authorization");
    if (authorization?.toLowerCase().startsWith("bearer ")) {
      // Bearer credentials take priority: a bad token never falls back to a
      // still-present cookie.
      return await resolveTokenActor(db, authorization.slice(7).trim());
    }

    const token = parseSessionCookie(c.req.header("cookie"));
    if (token === null) return null;
    return await resolveSessionActor(db, services(c).sessions, token);
  } catch (error) {
    // Authentication must never turn into a 500.
    console.error("auth resolution failed", error);
    return null;
  }
}

/**
 * Dual-credential authentication. Bearer `cl_...` first, then the KV session
 * cookie. Both branches re-check `users.status` on every request so disabling a
 * user takes effect immediately even with a live session.
 */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const actor = await resolveActor(c);
  if (actor === null) return c.json({ error: "unauthorized" }, 401);

  c.set("actor", actor);
  await next();
});

/** Reject API-token actors on routes that must prove a live session. */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  const actor = c.get("actor");
  if (actor === undefined) return c.json({ error: "unauthorized" }, 401);
  if (actor.authMethod === "token") {
    return c.json({ error: "session_required" }, 403);
  }
  await next();
});

/** Require the actual membership row (not just the cached actor role). */
export function requireRole(...roles: MembershipRole[]) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const actor = c.get("actor");
    if (actor === undefined || actor.userId === null) {
      return c.json({ error: "unauthorized" }, 401);
    }

    const role = await findMembershipRole(
      dbFor(c),
      actor.userId,
      actor.tenantId,
    );
    if (role === null || !roles.includes(role)) {
      return c.json({ error: "forbidden" }, 403);
    }

    await next();
  });
}
