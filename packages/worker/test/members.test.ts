/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { verifyPassword } from "../src/adapters/cloudflare/passwords";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import {
  auditLogs,
  apiTokens,
  memberships,
  setupState,
  tenants,
  users,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import { sessionCookieOf } from "./helpers";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const password = "correct-horse-battery-staple";

type InviteRole = "member" | "viewer";

interface InvitedMember {
  id: string;
  email: string;
  name: string;
  role: InviteRole;
  initialPassword: string;
}

interface ListedMember {
  id: string;
  email: string;
  name: string;
  role: "tenant_admin" | InviteRole;
  status: "active" | "disabled";
  createdAt: string;
}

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

function action(
  name: string,
  body: unknown,
  cookie: string,
): Promise<Response> {
  return postJson(`/api/actions/${name}`, body, cookie);
}

function getWithCookie(path: string, cookie: string): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, { headers: { cookie } });
}

async function registerAdmin(): Promise<string> {
  const response = await postJson("/api/auth/register", {
    name: "Admin",
    email: "admin@example.com",
    password,
  });
  expect(response.status).toBe(200);
  return sessionCookieOf(response);
}

async function login(email: string, loginPassword: string): Promise<Response> {
  return postJson("/api/auth/login", { email, password: loginPassword });
}

async function invite(
  cookie: string,
  email: string,
  name: string,
  role: InviteRole,
): Promise<Response> {
  return action("member.invite", { email, name, role }, cookie);
}

async function loginAsMember(
  email: string,
  initialPassword: string,
): Promise<string> {
  const response = await login(email, initialPassword);
  expect(response.status).toBe(200);
  return sessionCookieOf(response);
}

/** Seed a foreign tenant/user/membership directly: registration is closed. */
async function seedForeignMember(): Promise<{ userId: string }> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await db.insert(tenants).values({ id: tenantId, name: "Foreign team" });
  await db.insert(users).values({
    id: userId,
    email: "foreign@example.com",
    name: "Foreign",
    passwordHash: "unused-foreign-hash",
  });
  await db.insert(memberships).values({
    id: crypto.randomUUID(),
    userId,
    tenantId,
    role: "member",
  });
  return { userId };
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

describe("member actions", () => {
  it("member.update renames a member and writes an audit row", async () => {
    const adminCookie = await registerAdmin();
    const invited = (await (
      await invite(adminCookie, "m@example.com", "M", "member")
    ).json()) as InvitedMember;
    await loginAsMember(invited.email, invited.initialPassword);

    const response = await action(
      "member.update",
      { id: invited.id, name: "新名字" },
      adminCookie,
    );
    expect(response.status).toBe(200);

    const list = await action("member.list", {}, adminCookie);
    const rows = (await list.json()) as Array<{ id: string; name: string }>;
    expect(rows.find((row) => row.id === invited.id)?.name).toBe("新名字");

    const audits = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "member.update"));
    expect(audits).toHaveLength(1);
  });

  it("member.update is admin-only and 404s cross-tenant", async () => {
    const adminCookie = await registerAdmin();
    const invited = (await (
      await invite(adminCookie, "m@example.com", "M", "member")
    ).json()) as InvitedMember;
    const memberCookie = await loginAsMember(
      invited.email,
      invited.initialPassword,
    );
    const foreign = await seedForeignMember();

    expect(
      (await action("member.update", { id: invited.id, name: "x" }, memberCookie))
        .status,
    ).toBe(403);
    expect(
      (await action(
        "member.update",
        { id: foreign.userId, name: "x" },
        adminCookie,
      )).status,
    ).toBe(404);
  });

  it("invite returns initialPassword once and login with it works", async () => {
    const adminCookie = await registerAdmin();

    const response = await invite(
      adminCookie,
      "member@example.com",
      "Member",
      "member",
    );
    expect(response.status).toBe(200);
    const invited = (await response.json()) as InvitedMember;
    expect(invited).toMatchObject({
      id: expect.any(String),
      email: "member@example.com",
      name: "Member",
      role: "member",
    });
    // generateToken().slice(0, 12) → 12 lowercase hex characters.
    expect(invited.initialPassword).toMatch(/^[0-9a-f]{12}$/);

    // The plaintext is returned once; only its hash is persisted.
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.email, "member@example.com"));
    expect(row.id).toBe(invited.id);
    expect(row.status).toBe("active");
    expect(row.passwordHash).not.toContain(invited.initialPassword);
    expect(await verifyPassword(row.passwordHash, invited.initialPassword)).toBe(
      true,
    );

    // list is tenant-scoped and never exposes credentials.
    const foreign = await seedForeignMember();
    const listResponse = await action("member.list", {}, adminCookie);
    expect(listResponse.status).toBe(200);
    const list = (await listResponse.json()) as ListedMember[];
    expect(list).toHaveLength(2);
    const listed = list.find((member) => member.email === "member@example.com");
    expect(listed).toMatchObject({
      id: invited.id,
      email: "member@example.com",
      name: "Member",
      role: "member",
      status: "active",
    });
    expect(typeof listed?.createdAt).toBe("string");
    expect(listed).not.toHaveProperty("passwordHash");
    expect(listed).not.toHaveProperty("initialPassword");
    expect(list.some((member) => member.id === foreign.userId)).toBe(false);

    const loginResponse = await login(
      invited.email,
      invited.initialPassword,
    );
    expect(loginResponse.status).toBe(200);
    const memberCookie = sessionCookieOf(loginResponse);

    const me = await getWithCookie("/api/auth/me", memberCookie);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      user: { email: invited.email },
      role: "member",
    });
  });

  it("duplicate email → 409 email_taken", async () => {
    const adminCookie = await registerAdmin();
    const first = await invite(
      adminCookie,
      "member@example.com",
      "Member",
      "member",
    );
    expect(first.status).toBe(200);

    const duplicate = await invite(
      adminCookie,
      "member@example.com",
      "Another",
      "viewer",
    );
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ error: "email_taken" });

    const stored = await db
      .select()
      .from(users)
      .where(eq(users.email, "member@example.com"));
    expect(stored).toHaveLength(1);

    const allMemberships = await db.select().from(memberships);
    expect(allMemberships).toHaveLength(2); // admin + one invited member
  });

  it("member role calling member.invite → 403 forbidden", async () => {
    const adminCookie = await registerAdmin();
    const invitedResponse = await invite(
      adminCookie,
      "member@example.com",
      "Member",
      "member",
    );
    const invited = (await invitedResponse.json()) as InvitedMember;

    const loginResponse = await login(invited.email, invited.initialPassword);
    const memberCookie = sessionCookieOf(loginResponse);

    const forbidden = await invite(
      memberCookie,
      "another@example.com",
      "Another",
      "viewer",
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "forbidden" });

    // Nothing was created by the rejected call.
    expect(
      await db.select().from(users).where(eq(users.email, "another@example.com")),
    ).toHaveLength(0);
  });

  it("disable immediately invalidates the member's session", async () => {
    const adminCookie = await registerAdmin();
    const invitedResponse = await invite(
      adminCookie,
      "member@example.com",
      "Member",
      "member",
    );
    const invited = (await invitedResponse.json()) as InvitedMember;

    const loginResponse = await login(invited.email, invited.initialPassword);
    const memberCookie = sessionCookieOf(loginResponse);
    expect((await getWithCookie("/api/auth/me", memberCookie)).status).toBe(200);

    const disabled = await action(
      "member.disable",
      { id: invited.id },
      adminCookie,
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ ok: true });

    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.id, invited.id));
    expect(row.status).toBe("disabled");

    // The KV session still exists, but requireAuth re-checks users.status.
    const me = await getWithCookie("/api/auth/me", memberCookie);
    expect(me.status).toBe(401);
    expect(await me.json()).toEqual({ error: "unauthorized" });

    // Login is also refused after disable.
    expect((await login(invited.email, invited.initialPassword)).status).toBe(
      401,
    );
  });

  it("member.disable rejects self-disable → 409 cannot_disable_self", async () => {
    const adminCookie = await registerAdmin();
    const [admin] = await db
      .select()
      .from(users)
      .where(eq(users.email, "admin@example.com"));

    const response = await action(
      "member.disable",
      { id: admin.id },
      adminCookie,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "cannot_disable_self" });

    const [row] = await db.select().from(users).where(eq(users.id, admin.id));
    expect(row.status).toBe("active");
  });

  it("member.disable rejects the last active tenant_admin → 409 cannot_disable_last_admin", async () => {
    await registerAdmin();
    const [admin] = await db
      .select()
      .from(users)
      .where(eq(users.email, "admin@example.com"));
    const [membership] = await db
      .select()
      .from(memberships)
      .where(eq(memberships.userId, admin.id));

    // A separate acting admin (not the target) so the self-guard does not fire;
    // the target is nonetheless the only active tenant_admin in the tenant.
    const actor: Actor = {
      type: "user",
      userId: "another-admin",
      tenantId: membership.tenantId,
      role: "tenant_admin",
      authMethod: "session",
      scopes: ["*"],
    };

    await expect(
      dispatchAction(
        { db, services: {}, passwords: passwordHasher },
        actor,
        "member.disable",
        {
          id: admin.id,
        },
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "cannot_disable_last_admin",
    });

    const [row] = await db.select().from(users).where(eq(users.id, admin.id));
    expect(row.status).toBe("active");
  });

  it("resetPassword on unknown id → 404 not_found; cross-tenant ids → 404", async () => {
    const adminCookie = await registerAdmin();
    const invitedResponse = await invite(
      adminCookie,
      "member@example.com",
      "Member",
      "member",
    );
    const invited = (await invitedResponse.json()) as InvitedMember;

    const reset = await action(
      "member.resetPassword",
      { id: invited.id },
      adminCookie,
    );
    expect(reset.status).toBe(200);
    const { initialPassword } = (await reset.json()) as {
      initialPassword: string;
    };
    expect(initialPassword).toMatch(/^[0-9a-f]{12}$/);

    const [afterReset] = await db
      .select()
      .from(users)
      .where(eq(users.id, invited.id));
    expect(await verifyPassword(afterReset.passwordHash, initialPassword)).toBe(
      true,
    );

    const unknown = await action(
      "member.resetPassword",
      { id: crypto.randomUUID() },
      adminCookie,
    );
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });

    const foreign = await seedForeignMember();
    const foreignReset = await action(
      "member.resetPassword",
      { id: foreign.userId },
      adminCookie,
    );
    expect(foreignReset.status).toBe(404);
    expect(await foreignReset.json()).toEqual({ error: "not_found" });

    const [foreignUser] = await db
      .select()
      .from(users)
      .where(eq(users.id, foreign.userId));
    expect(foreignUser.passwordHash).toBe("unused-foreign-hash");

    const foreignDisable = await action(
      "member.disable",
      { id: foreign.userId },
      adminCookie,
    );
    expect(foreignDisable.status).toBe(404);
    expect(await foreignDisable.json()).toEqual({ error: "not_found" });

    const [stillActive] = await db
      .select()
      .from(users)
      .where(eq(users.id, foreign.userId));
    expect(stillActive.status).toBe("active");
  });
});
