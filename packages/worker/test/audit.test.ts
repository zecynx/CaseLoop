/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  applyD1Migrations,
  env,
  SELF,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  apiTokens,
  auditLogs,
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

interface AuditRow {
  id: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  detail: unknown;
  createdAt: string;
}

interface AuditPage {
  rows: AuditRow[];
  nextCursor?: string;
}

interface InvitedMember {
  id: string;
  email: string;
  name: string;
  initialPassword: string;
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

function getAudit(cookie: string, query = ""): Promise<Response> {
  return SELF.fetch(`https://example.com/api/audit-logs${query}`, {
    headers: { cookie },
  });
}

async function registerAdmin(): Promise<{ cookie: string; userId: string }> {
  const response = await postJson("/api/auth/register", {
    name: "Admin",
    email: "admin@example.com",
    password,
  });
  expect(response.status).toBe(200);
  const cookie = sessionCookieOf(response);

  const me = await SELF.fetch("https://example.com/api/auth/me", {
    headers: { cookie },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: string } };
  return { cookie, userId: body.user.id };
}

async function inviteMember(cookie: string): Promise<InvitedMember> {
  const response = await action(
    "member.invite",
    { email: "member@example.com", name: "Member", role: "member" },
    cookie,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as InvitedMember;
}

/** Seed a complete foreign tenant directly: registration_closed blocks HTTP. */
async function seedForeignTenant(): Promise<{
  tenantId: string;
  userId: string;
}> {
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
    role: "tenant_admin",
  });
  return { tenantId, userId };
}

interface AuditSeed {
  tenantId: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId?: string;
  createdAt: Date;
}

/**
 * Insert audit rows in chunks of 10 so each statement stays under D1's bound
 * parameter limit.
 */
async function seedAuditRows(rows: AuditSeed[]): Promise<void> {
  for (let index = 0; index < rows.length; index += 10) {
    await db.insert(auditLogs).values(
      rows.slice(index, index + 10).map((row) => ({
        id: crypto.randomUUID(),
        tenantId: row.tenantId,
        userId: row.userId,
        action: row.action,
        entity: row.entity,
        entityId: row.entityId ?? null,
        detail: JSON.stringify({ seeded: true }),
        createdAt: row.createdAt,
      })),
    );
  }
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

describe("audit-logs read API", () => {
  it("tenant_admin sees own tenant rows only, newest first", async () => {
    const admin = await registerAdmin();
    const invited = await inviteMember(admin.cookie);
    const foreign = await seedForeignTenant();

    const now = Date.now();
    await seedAuditRows([
      {
        tenantId: foreign.tenantId,
        userId: foreign.userId,
        action: "token.create",
        entity: "api_token",
        entityId: "foreign-token",
        // Newer than every own-tenant row: a tenant leak would surface first.
        createdAt: new Date(now + 60_000),
      },
      {
        tenantId: foreign.tenantId,
        userId: foreign.userId,
        action: "member.invite",
        entity: "user",
        entityId: "foreign-user",
        createdAt: new Date(now - 120_000),
      },
    ]);

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { cookie: admin.cookie },
    });
    const { tenant } = (await me.json()) as { tenant: { id: string } };
    // The member.invite above already wrote one own-tenant audit row; add two
    // older rows so the ordering assertion is deterministic to the second.
    expect(invited.id).toEqual(expect.any(String));
    const tenantId = tenant.id;
    await seedAuditRows([
      {
        tenantId,
        userId: admin.userId,
        action: "member.list",
        entity: "user",
        entityId: "own-list",
        createdAt: new Date(now - 60_000),
      },
      {
        tenantId,
        userId: admin.userId,
        action: "token.list",
        entity: "api_token",
        entityId: "own-tokens",
        createdAt: new Date(now - 120_000),
      },
    ]);

    const response = await getAudit(admin.cookie);
    expect(response.status).toBe(200);
    const page = (await response.json()) as AuditPage;

    expect(page.rows.map((row) => row.action)).toEqual([
      "member.invite",
      "member.list",
      "token.list",
    ]);
    expect(
      page.rows.some(
        (row) =>
          row.entityId === "foreign-token" || row.entityId === "foreign-user",
      ),
    ).toBe(false);

    // Newest first across all rows, including same-second ties.
    const timestamps = page.rows.map((row) =>
      new Date(row.createdAt).getTime(),
    );
    expect(timestamps).toEqual([...timestamps].sort((a, b) => b - a));
  });

  it("member role → 403 forbidden", async () => {
    const admin = await registerAdmin();
    const invited = await inviteMember(admin.cookie);

    const login = await postJson("/api/auth/login", {
      email: invited.email,
      password: invited.initialPassword,
    });
    expect(login.status).toBe(200);
    const memberCookie = sessionCookieOf(login);

    const response = await getAudit(memberCookie);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });

  it("action and entity filters narrow rows; from/to bound the window", async () => {
    const admin = await registerAdmin();

    const created = await action("token.create", { name: "cli" }, admin.cookie);
    expect(created.status).toBe(200);
    await inviteMember(admin.cookie);

    const byAction = await getAudit(admin.cookie, "?action=token.create");
    expect(byAction.status).toBe(200);
    const actionPage = (await byAction.json()) as AuditPage;
    expect(actionPage.rows).toHaveLength(1);
    expect(actionPage.rows[0].action).toBe("token.create");
    expect(actionPage.rows[0].entity).toBe("api_token");

    const byEntity = await getAudit(admin.cookie, "?entity=user");
    expect(byEntity.status).toBe(200);
    const entityPage = (await byEntity.json()) as AuditPage;
    expect(entityPage.rows).toHaveLength(1);
    expect(entityPage.rows[0].action).toBe("member.invite");

    // Both audits happened "now"; a future `from` and a past `to` exclude them.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const emptyFrom = await getAudit(
      admin.cookie,
      `?from=${encodeURIComponent(future)}`,
    );
    expect(((await emptyFrom.json()) as AuditPage).rows).toHaveLength(0);

    const past = new Date(Date.now() - 3_600_000).toISOString();
    const emptyTo = await getAudit(
      admin.cookie,
      `?to=${encodeURIComponent(past)}`,
    );
    expect(((await emptyTo.json()) as AuditPage).rows).toHaveLength(0);

    const wide = await getAudit(
      admin.cookie,
      `?from=${encodeURIComponent(past)}&to=${encodeURIComponent(future)}`,
    );
    expect(((await wide.json()) as AuditPage).rows).toHaveLength(2);
  });

  it("pages 50 rows at a time via the createdAt cursor", async () => {
    const admin = await registerAdmin();

    const me = await SELF.fetch("https://example.com/api/auth/me", {
      headers: { cookie: admin.cookie },
    });
    const { tenant } = (await me.json()) as { tenant: { id: string } };

    const base = Date.now();
    await seedAuditRows(
      Array.from({ length: 51 }, (_, index) => ({
        tenantId: tenant.id,
        userId: admin.userId,
        action: "audit.seed",
        entity: "test",
        entityId: `row-${String(index).padStart(2, "0")}`,
        createdAt: new Date(base - index * 1_000),
      })),
    );

    const firstResponse = await getAudit(admin.cookie);
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json()) as AuditPage;
    expect(first.rows).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    // Newest (base) first, oldest of the page (base - 49s) last.
    expect(first.rows[0].entityId).toBe("row-00");
    expect(first.rows[49].entityId).toBe("row-49");

    const secondResponse = await getAudit(
      admin.cookie,
      `?cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
    );
    expect(secondResponse.status).toBe(200);
    const second = (await secondResponse.json()) as AuditPage;
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0].entityId).toBe("row-50");
    expect(second.nextCursor).toBeUndefined();
  });
});
