import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { ActionError } from "../actions/types";
import { bootstrapTenant } from "../auth/bootstrap";
import { verifyPassword } from "../auth/crypto";
import { createSession, destroySession } from "../auth/session";
import { createDb } from "../db/client";
import { memberships, setupState, tenants, users } from "../db/schema";
import {
  buildSessionCookie,
  clearSessionCookie,
  parseSessionCookie,
  requireAuth,
  type AppEnv,
} from "../middleware/auth";
import { zValidator } from "../validation";

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
});

const registerSchema = z.object({
  email: z.string().trim().email(),
  name: z.string().trim().min(1),
  password: z.string().min(8).max(128),
});

export const authRoutes = new Hono<AppEnv>();

authRoutes.post(
  "/register",
  zValidator("json", registerSchema),
  async (c) => {
    const db = createDb(c.env);

    // Fast-path rejection; the setup_state UNIQUE constraint is the real guard
    // for concurrent first registrations.
    const [existing] = await db
      .select({ id: setupState.id })
      .from(setupState)
      .limit(1);
    if (existing !== undefined) {
      return c.json({ error: "registration_closed" }, 403);
    }

    const input = c.req.valid("json");
    let result;
    try {
      result = await bootstrapTenant(db, input);
    } catch (error) {
      if (error instanceof ActionError) {
        return c.json(
          { error: error.code },
          error.status as ContentfulStatusCode,
        );
      }
      throw error;
    }

    const token = await createSession(c.env.SESSIONS, result);
    c.header("Set-Cookie", buildSessionCookie(token));
    return c.json({ ok: true });
  },
);

authRoutes.post("/login", zValidator("json", loginSchema), async (c) => {
  const db = createDb(c.env);
  const { password } = c.req.valid("json");
  // Emails are stored lowercase; login must match the normalized form.
  const email = c.req.valid("json").email.trim().toLowerCase();

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  // Unknown email, wrong password, disabled user, and missing membership all
  // return the same envelope so login cannot be used to enumerate accounts.
  if (user === undefined || user.status !== "active") {
    return c.json({ error: "invalid_credentials" }, 401);
  }
  if (!(await verifyPassword(user.passwordHash, password))) {
    return c.json({ error: "invalid_credentials" }, 401);
  }

  const [membership] = await db
    .select()
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .limit(1);
  if (membership === undefined) {
    return c.json({ error: "invalid_credentials" }, 401);
  }

  const token = await createSession(c.env.SESSIONS, {
    userId: user.id,
    tenantId: membership.tenantId,
  });
  c.header("Set-Cookie", buildSessionCookie(token));
  return c.json({ ok: true });
});

authRoutes.post("/logout", async (c) => {
  const token = parseSessionCookie(c.req.header("cookie"));
  if (token !== null) {
    await destroySession(c.env.SESSIONS, token);
  }
  c.header("Set-Cookie", clearSessionCookie());
  return c.body(null, 204);
});

authRoutes.get("/me", requireAuth, async (c) => {
  const actor = c.get("actor");
  if (actor === undefined || actor.userId === null || actor.role === null) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const db = createDb(c.env);
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);
  const [tenant] = await db
    .select({ id: tenants.id, name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, actor.tenantId))
    .limit(1);

  if (user === undefined || tenant === undefined) {
    return c.json({ error: "unauthorized" }, 401);
  }

  return c.json({
    user: { id: user.id, email: user.email, name: user.name },
    tenant: { id: tenant.id, name: tenant.name },
    role: actor.role,
  });
});

export const setupRoutes = new Hono<AppEnv>();

setupRoutes.get("/status", async (c) => {
  const [existing] = await createDb(c.env)
    .select({ id: setupState.id })
    .from(setupState)
    .limit(1);
  return c.json({ needsSetup: existing === undefined });
});
