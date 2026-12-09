/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createDb } from "../src/adapters/cloudflare/db";
import { users, memberships, tenants, auditLogs } from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("schema constraints", () => {
  it("rejects duplicate email", async () => {
    const db = createDb(testEnv);
    const row = {
      id: crypto.randomUUID(),
      email: "a@x.com",
      name: "A",
      passwordHash: "h",
    };
    await db.insert(users).values(row);
    await expect(
      db.insert(users).values({ ...row, id: crypto.randomUUID() }),
    ).rejects.toThrow();
  });

  it("rejects duplicate (user, tenant) membership", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await db.insert(tenants).values({ id: tenantId, name: "T" });
    await db.insert(users).values({
      id: userId,
      email: "b@x.com",
      name: "B",
      passwordHash: "h",
    });
    const membership = {
      id: crypto.randomUUID(),
      userId,
      tenantId,
      role: "member" as const,
    };
    await db.insert(memberships).values(membership);
    await expect(
      db
        .insert(memberships)
        .values({ ...membership, id: crypto.randomUUID() }),
    ).rejects.toThrow();
  });

  it("audit_logs survive user deletion", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const auditId = crypto.randomUUID();
    await db.insert(tenants).values({ id: tenantId, name: "T" });
    await db.insert(users).values({
      id: userId,
      email: "c@x.com",
      name: "C",
      passwordHash: "h",
    });
    await db.insert(auditLogs).values({
      id: auditId,
      tenantId,
      userId,
      action: "token.create",
      entity: "api_token",
      entityId: crypto.randomUUID(),
    });

    await db.delete(users).where(eq(users.id, userId));

    const rows = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.id, auditId));
    expect(rows).toHaveLength(1);
  });
});
