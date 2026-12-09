/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapTenant } from "@caseloop/core/auth/bootstrap";
import { hashApiToken } from "@caseloop/core/auth/token";
import { readSession } from "@caseloop/core/auth/session";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import {
  apiTokens,
  auditLogs,
  memberships,
  setupState,
  tenants,
  users,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import { SESSION_COOKIE } from "@caseloop/core/middleware/auth";
import {
  sessionCookieOf,
  sessionSetCookieOf,
  sessionTokenOf,
} from "./helpers";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

function postJson(
  path: string,
  body: unknown,
  cookie?: string,
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: JSON.stringify(body),
  });
}

function getWithCookie(path: string, cookie: string): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, { headers: { cookie } });
}

async function register(
  name: string,
  email: string,
): Promise<{ response: Response; cookie: string }> {
  const response = await postJson("/api/auth/register", {
    name,
    email,
    password,
  });
  return { response, cookie: sessionCookieOf(response) };
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  // Child rows first, then parents; setup_state resets bootstrap.
  await db.delete(auditLogs);
  await db.delete(apiTokens);
  await db.delete(memberships);
  await db.delete(users);
  await db.delete(tenants);
  await db.delete(setupState);
});

describe("auth", () => {
  it("rejects a register password shorter than 8 characters", async () => {
    const response = await postJson("/api/auth/register", {
      name: "A",
      email: "short@example.com",
      password: "1234567",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_params" });
  });

  it("accepts an 8-character register password", async () => {
    const response = await postJson("/api/auth/register", {
      name: "A",
      email: "eight@example.com",
      password: "12345678",
    });
    expect(response.status).toBe(200);
  });

  it("first register bootstraps tenant and sets cookie; second register → 403 registration_closed", async () => {
    expect(await (await SELF.fetch("https://example.com/api/setup/status")).json())
      .toEqual({ needsSetup: true });

    const { response, cookie } = await register("A", "a@example.com");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const setCookie = sessionSetCookieOf(response);
    expect(setCookie).toContain(`${SESSION_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=604800");

    const me = await getWithCookie("/api/auth/me", cookie);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { name: "A", email: "a@example.com" },
      tenant: { name: "A 的团队" },
      role: "tenant_admin",
    });

    expect(
      await (await SELF.fetch("https://example.com/api/setup/status")).json(),
    ).toEqual({ needsSetup: false });

    const second = await postJson("/api/auth/register", {
      name: "B",
      email: "b@example.com",
      password,
    });
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual({ error: "registration_closed" });
  });

  it("concurrent bootstrap conflict maps to 409 bootstrap_conflict", async () => {
    const first = await bootstrapTenant(
      db,
      {
        name: "A",
        email: "a@example.com",
        password,
      },
      passwordHasher,
    );
    expect(first.userId).toEqual(expect.any(String));
    expect(first.tenantId).toEqual(expect.any(String));

    // The second entrant loses the setup_state UNIQUE race even with a fresh
    // email, so this must map to bootstrap_conflict (not email_taken).
    await expect(
      bootstrapTenant(
        db,
        {
          name: "B",
          email: "b@example.com",
          password,
        },
        passwordHasher,
      ),
    ).rejects.toMatchObject({ status: 409, code: "bootstrap_conflict" });

    expect(await db.select().from(tenants)).toHaveLength(1);
    expect(await db.select().from(users)).toHaveLength(1);
    expect(await db.select().from(memberships)).toHaveLength(1);
  });

  it("email collision maps to 409 email_taken and rolls the batch back", async () => {
    await bootstrapTenant(
      db,
      {
        name: "A",
        email: "a@example.com",
        password,
      },
      passwordHasher,
    );
    // Only reachable with the sentinel absent (the route pre-check masks it),
    // but the service must still map the users.email UNIQUE violation.
    await db.delete(setupState);

    await expect(
      bootstrapTenant(
        db,
        {
          name: "B",
          email: "a@example.com",
          password,
        },
        passwordHasher,
      ),
    ).rejects.toMatchObject({ status: 409, code: "email_taken" });

    // The failed batch must not leak the sentinel/tenant inserts.
    expect(await db.select().from(setupState)).toHaveLength(0);
    expect(await db.select().from(tenants)).toHaveLength(1);
  });

  it("login does not distinguish unknown email vs wrong password", async () => {
    await register("A", "a@example.com");

    const unknown = await postJson("/api/auth/login", {
      email: "nobody@example.com",
      password,
    });
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "invalid_credentials" });

    const wrongPassword = await postJson("/api/auth/login", {
      email: "a@example.com",
      password: "not-the-password",
    });
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({
      error: "invalid_credentials",
    });

    const ok = await postJson("/api/auth/login", {
      email: "a@example.com",
      password,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    const me = await getWithCookie("/api/auth/me", sessionCookieOf(ok));
    expect(me.status).toBe(200);
  });

  it("disabled user's session is rejected immediately", async () => {
    const { cookie } = await register("A", "a@example.com");
    expect((await getWithCookie("/api/auth/me", cookie)).status).toBe(200);

    await db
      .update(users)
      .set({ status: "disabled" })
      .where(eq(users.email, "a@example.com"));

    const me = await getWithCookie("/api/auth/me", cookie);
    expect(me.status).toBe(401);
    expect(await me.json()).toEqual({ error: "unauthorized" });
  });

  it("disabled user's bearer token is rejected immediately", async () => {
    await register("A", "a@example.com");
    const [user] = await db.select().from(users);
    const [membership] = await db.select().from(memberships);

    const plaintext = `cl_${"c".repeat(64)}`;
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      tenantId: membership.tenantId,
      userId: user.id,
      name: "test",
      prefix: plaintext.slice(0, 10),
      tokenHash: await hashApiToken(plaintext),
    });

    const before = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    expect(before.status).toBe(200);

    await db
      .update(users)
      .set({ status: "disabled" })
      .where(eq(users.id, user.id));

    // The token row itself is untouched; requireAuth's user-status check must
    // invalidate it immediately, exactly like the session branch.
    const rejected = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: "unauthorized" });
  });

  it("register normalizes email case; login with lowercase succeeds", async () => {
    const { response } = await register("A", "Admin@X.com");
    expect(response.status).toBe(200);

    const [user] = await db.select().from(users);
    expect(user.email).toBe("admin@x.com");

    const ok = await postJson("/api/auth/login", {
      email: "admin@x.com",
      password,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  });

  it("logout clears cookie and destroys session", async () => {
    const { response, cookie } = await register("A", "a@example.com");
    const token = sessionTokenOf(response);
    expect(await readSession(testEnv.SESSIONS, token)).not.toBeNull();

    const logout = await postJson("/api/auth/logout", {}, cookie);
    expect(logout.status).toBe(204);
    expect(sessionSetCookieOf(logout)).toContain("Max-Age=0");
    expect(await readSession(testEnv.SESSIONS, token)).toBeNull();

    expect((await getWithCookie("/api/auth/me", cookie)).status).toBe(401);
  });

  it("bearer token authenticates, records last_used_at, and revoked token is rejected", async () => {
    await register("A", "a@example.com");
    const [user] = await db.select().from(users);
    const [membership] = await db.select().from(memberships);

    const plaintext = `cl_${"a".repeat(64)}`;
    await db.insert(apiTokens).values({
      id: crypto.randomUUID(),
      tenantId: membership.tenantId,
      userId: user.id,
      name: "test",
      prefix: plaintext.slice(0, 10),
      tokenHash: await hashApiToken(plaintext),
    });

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    expect(me.status).toBe(200);

    const [used] = await db.select().from(apiTokens);
    expect(used.lastUsedAt).not.toBeNull();

    await db.update(apiTokens).set({ revokedAt: new Date() });
    const rejected = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { authorization: `Bearer ${plaintext}` },
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: "unauthorized" });
  });

  it("invalid register body → 400 invalid_params with issues", async () => {
    const response = await postJson("/api/auth/register", {
      name: "A",
      email: "not-an-email",
      password,
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as {
      error?: string;
      issues?: unknown[];
    };
    expect(body).toMatchObject({ error: "invalid_params" });
    expect(body.issues).toBeInstanceOf(Array);
  });
});
