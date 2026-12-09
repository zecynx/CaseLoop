/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { auditLogs, cases } from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const tenantId = "tenant-a";

const memberActor: Actor = {
  type: "user",
  userId: "user-a",
  tenantId,
  role: "member",
  authMethod: "session",
  scopes: ["*"],
};

function seedCase(
  id: string,
  tenant: string,
  status: "new" | "triaged" | "closed",
  severity: "low" | "medium" | "high" | "critical",
  source: "manual" | "webhook" | "patrol",
) {
  return {
    id,
    tenantId: tenant,
    query: `query-${id}`,
    source,
    status,
    severity,
  };
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as Parameters<typeof applyD1Migrations>[1],
  );
});

describe("case reporting", () => {
  it("summarizes cases by status, severity and source within the tenant", async () => {
    await db.delete(cases);
    await db.insert(cases).values([
      seedCase("a1", tenantId, "new", "high", "patrol"),
      seedCase("a2", tenantId, "closed", "low", "manual"),
      seedCase("a3", tenantId, "triaged", "medium", "webhook"),
      seedCase("b1", "tenant-b", "new", "high", "manual"),
    ]);

    const summary = (await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "case.summary",
      {},
    )) as {
      total: number;
      open: number;
      closed: number;
      reopened: number;
      awaitingAttribution: number;
      byStatus: Record<string, number>;
      bySeverity: Record<string, number>;
      bySource: Record<string, number>;
    };

    expect(summary).toMatchObject({
      total: 3,
      open: 2,
      closed: 1,
      reopened: 0,
      awaitingAttribution: 1,
      byStatus: { new: 1, triaged: 1, closed: 1 },
      bySeverity: { high: 1, low: 1, medium: 1, critical: 0 },
      bySource: { patrol: 1, manual: 1, webhook: 1 },
    });
  });

  it("exports filtered cases as CSV with BOM, row cap and audit detail", async () => {
    await db.delete(cases);
    await db.insert(cases).values([
      {
        ...seedCase("e1", tenantId, "new", "high", "patrol"),
        title: '=HYPERLINK("http://x","click")',
        createdAt: new Date("2026-12-08T10:00:03Z"),
      },
      {
        ...seedCase("e2", tenantId, "triaged", "medium", "webhook"),
        createdAt: new Date("2026-12-08T10:00:02Z"),
      },
      {
        ...seedCase("e3", tenantId, "closed", "low", "manual"),
        createdAt: new Date("2026-12-08T10:00:01Z"),
      },
      {
        ...seedCase("b2", "tenant-b", "new", "high", "manual"),
        createdAt: new Date("2026-12-08T10:00:04Z"),
      },
    ]);

    const output = (await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "case.export",
      { maxRows: 2 },
    )) as { content: string; rowCount: number; truncated: boolean };

    expect(output.rowCount).toBe(2);
    expect(output.truncated).toBe(true);
    expect(output.content.startsWith("\uFEFFid,query,title,")).toBe(true);
    expect(output.content).toContain("\"'=HYPERLINK");
    expect(output.content).not.toContain("tenant-b");

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "case.export"));
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toContain('"rowCount":2');
  });

  it("treats a date-only `to` as the inclusive end of that UTC day", async () => {
    await db.delete(cases);
    await db.insert(cases).values([
      {
        ...seedCase("d1", tenantId, "new", "medium", "manual"),
        createdAt: new Date("2026-12-08T12:00:00Z"),
      },
      {
        ...seedCase("d2", tenantId, "new", "medium", "manual"),
        createdAt: new Date("2026-12-09T00:00:00Z"),
      },
    ]);

    const output = (await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "case.export",
      { from: "2026-12-08", to: "2026-12-08" },
    )) as { content: string; rowCount: number };

    expect(output.rowCount).toBe(1);
    expect(output.content).toContain("query-d1");
    expect(output.content).not.toContain("query-d2");
  });

  it("rejects a from date after the to date", async () => {
    const error = await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "case.export",
      { from: "2026-12-09", to: "2026-12-08" },
    ).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ status: 400, code: "invalid_params" });
  });
});
