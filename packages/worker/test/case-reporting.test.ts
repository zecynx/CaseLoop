/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { auditLogs, cases } from "@caseloop/core/db/schema";
import type { CaseStatus } from "@caseloop/core/db/schema";
import type { CaseStatsByVariantOutput } from "@caseloop/core/actions/case-reporting";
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

const runStats = (input: unknown, actor: Actor = memberActor) =>
  dispatchAction(
    { db, services: {}, passwords: passwordHasher },
    actor,
    "case.statsByVariant",
    input,
  ) as Promise<CaseStatsByVariantOutput>;

function seedCase(
  id: string,
  tenant: string,
  status: CaseStatus,
  severity: "low" | "medium" | "high" | "critical",
  source: "manual" | "webhook" | "patrol",
  options: {
    variantId?: string | null;
    variantKey?: string | null;
    createdAt?: Date;
  } = {},
) {
  return {
    id,
    tenantId: tenant,
    query: `query-${id}`,
    source,
    status,
    severity,
    variantId: options.variantId ?? null,
    variantKey: options.variantKey ?? null,
    ...(options.createdAt === undefined
      ? {}
      : { createdAt: options.createdAt }),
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

  it("summarizes cases by variant with status, severity and date filters", async () => {
    await db.delete(cases);
    const base = new Date("2026-12-01T00:00:00.000Z");
    await db.insert(cases).values([
      {
        ...seedCase("a1", tenantId, "new", "high", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
        createdAt: new Date("2026-12-01T00:00:00Z"),
      },
      {
        ...seedCase("a2", tenantId, "closed", "low", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
        createdAt: new Date("2026-12-02T00:00:00Z"),
      },
      {
        ...seedCase("b1", tenantId, "triaged", "medium", "webhook"),
        variantId: "exp-1:B",
        variantKey: "B",
        createdAt: new Date("2026-12-03T00:00:00Z"),
      },
      {
        ...seedCase("b2", tenantId, "new", "critical", "manual"),
        variantId: "exp-2:B",
        variantKey: "B",
        createdAt: new Date("2026-12-04T00:00:00Z"),
      },
      {
        ...seedCase("u1", tenantId, "fixing", "high", "patrol"),
        variantId: null,
        variantKey: null,
        createdAt: new Date("2026-12-05T00:00:00Z"),
      },
      {
        ...seedCase("foreign", "tenant-b", "new", "high", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
        createdAt: base,
      },
    ]);

    const stats = await runStats({});
    const variantTotals = (output: CaseStatsByVariantOutput) =>
      output.variants.map((row) => [row.variantId, row.variantKey, row.total]);
    const totals = (output: CaseStatsByVariantOutput) =>
      output.variants.map((row) => [row.variantId, row.total]);
    const findVariant = (output: CaseStatsByVariantOutput, variantId: string) =>
      output.variants.find((row) => row.variantId === variantId);

    expect(variantTotals(stats)).toEqual([
      ["exp-1:A", "A", 2],
      ["exp-1:B", "B", 1],
      ["exp-2:B", "B", 1],
    ]);
    expect(stats.variants[0]).toMatchObject({
      byStatus: { new: 1, closed: 1, triaged: 0 },
      bySeverity: { low: 1, medium: 0, high: 1, critical: 0 },
    });
    expect(stats.untagged).toMatchObject({
      total: 1,
      byStatus: { fixing: 1 },
      bySeverity: { high: 1, low: 0, medium: 0, critical: 0 },
    });

    const filtered = await runStats({ variantIds: ["exp-1:A"] });
    expect(filtered.variants).toHaveLength(1);
    expect(filtered.untagged.total).toBe(0);

    const open = await runStats({ openOnly: true });
    expect(findVariant(open, "exp-1:A")?.total).toBe(1);
    expect(findVariant(open, "exp-1:A")?.byStatus.closed).toBe(0);

    const closed = await runStats({ statuses: ["closed"] });
    expect(totals(closed)).toEqual([["exp-1:A", 1]]);
    expect(closed.untagged.total).toBe(0);

    const both = await runStats({
      openOnly: true,
      statuses: ["new", "closed"],
    });
    expect(findVariant(both, "exp-1:A")?.total).toBe(1);
    expect(findVariant(both, "exp-1:A")?.byStatus.closed).toBe(0);

    const high = await runStats({ severity: "high" });
    expect(findVariant(high, "exp-1:A")?.total).toBe(1);
    expect(high.untagged.total).toBe(1);

    const dateOnly = await runStats({
      from: "2026-12-02",
      to: "2026-12-02",
    });
    expect(totals(dateOnly)).toEqual([["exp-1:A", 1]]);

    const isoWindow = await runStats({
      from: "2026-12-02T00:00:00.000Z",
      to: "2026-12-03T00:00:00.000Z",
    });
    expect(totals(isoWindow)).toEqual([
      ["exp-1:A", 1],
      ["exp-1:B", 1],
    ]);

    await expect(runStats({ from: "nope" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_params",
    });
    await expect(
      runStats({ from: "2026-12-05", to: "2026-12-01" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    const empty = await runStats({ variantIds: ["missing"] });
    expect(empty).toEqual({
      variants: [],
      untagged: {
        total: 0,
        byStatus: {
          new: 0,
          triaged: 0,
          attributed: 0,
          fixing: 0,
          pending_regression: 0,
          closed: 0,
          reopened: 0,
        },
        bySeverity: { low: 0, medium: 0, high: 0, critical: 0 },
      },
    });

    const viewerStats = await runStats(
      {},
      {
        ...memberActor,
        userId: "user-viewer",
        role: "viewer",
      },
    );
    expect(totals(viewerStats)).toEqual(totals(stats));
    expect(viewerStats.untagged).toEqual(stats.untagged);

    const tokenActor: Actor = {
      ...memberActor,
      type: "token",
      authMethod: "token",
      scopes: ["case.*"],
    };
    const tokenStats = await runStats({}, tokenActor);
    expect(totals(tokenStats)).toEqual(totals(stats));

    await expect(
      runStats({}, { ...tokenActor, scopes: ["case.list"] }),
    ).rejects.toMatchObject({ status: 403, code: "token_scope_denied" });
  });

  it("includes the whole UTC day for a date-only `to` in variant stats", async () => {
    await db.delete(cases);
    await db.insert(cases).values([
      {
        ...seedCase("late", tenantId, "new", "high", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
        createdAt: new Date("2026-12-02T23:59:59.999Z"),
      },
      {
        ...seedCase("next", tenantId, "new", "high", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
        createdAt: new Date("2026-12-03T00:00:00.000Z"),
      },
    ]);

    const output = await runStats({
      from: "2026-12-02",
      to: "2026-12-02",
    });

    expect(output.variants).toHaveLength(1);
    expect(output.variants[0]).toMatchObject({
      variantId: "exp-1:A",
      total: 1,
    });
  });

  it("counts reopened cases as open in variant stats", async () => {
    await db.delete(cases);
    await db.insert(cases).values([
      {
        ...seedCase("open", tenantId, "reopened", "high", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
      },
      {
        ...seedCase("closed", tenantId, "closed", "low", "manual"),
        variantId: "exp-1:A",
        variantKey: "A",
      },
    ]);

    const output = await runStats({ openOnly: true });

    expect(output.variants).toHaveLength(1);
    expect(output.variants[0]).toMatchObject({
      variantId: "exp-1:A",
      total: 1,
      byStatus: { reopened: 1, closed: 0 },
    });
  });

  it("bounds variantIds to stay under D1's bound-parameter limit", async () => {
    await db.delete(cases);
    await db.insert(cases).values(
      seedCase("s1", tenantId, "new", "high", "manual"),
    );

    const tooMany = Array.from({ length: 81 }, (_, index) => `v${index}`);
    await expect(runStats({ variantIds: tooMany })).rejects.toMatchObject({
      status: 400,
      code: "invalid_params",
    });

    const atLimit = Array.from({ length: 80 }, (_, index) => `v${index}`);
    const accepted = await runStats({ variantIds: atLimit });
    expect(accepted.variants).toEqual([]);
    expect(accepted.untagged.total).toBe(0);
  });
});
