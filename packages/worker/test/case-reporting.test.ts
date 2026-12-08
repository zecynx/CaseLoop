/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { createDb } from "../src/db/client";
import { cases } from "../src/db/schema";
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
      { db, services: {} },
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
});
