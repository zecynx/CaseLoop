/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  env,
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
import { beforeAll, describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  patrolHits,
  qjIntegrations,
  regressionRuns,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("m6 schema", () => {
  it("regression_runs roundtrips status, JSON fields and nullable columns", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const caseId = crypto.randomUUID();
    const startedAt = new Date();

    await db.insert(regressionRuns).values({
      id,
      tenantId,
      caseId,
      status: "running",
      startedAt,
    });

    const [row] = await db
      .select()
      .from(regressionRuns)
      .where(eq(regressionRuns.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      caseId,
      status: "running",
      verdictMethod: null,
      baselineSnapshotId: null,
      candidateSnapshotId: null,
      verdict: null,
      reason: null,
      qjRoundId: null,
      qjStatus: null,
      qjMetrics: null,
      finishedAt: null,
    });
    expect(row.startedAt.getTime()).toBe(
      Math.floor(startedAt.getTime() / 1000) * 1000,
    );

    const verdict = JSON.stringify({
      method: "rule_replay",
      hits: [{ rule: "zero_results", detail: { count: 0 } }],
    });
    const qjMetrics = JSON.stringify({ ndcgAt10: 0.82 });
    await db
      .update(regressionRuns)
      .set({
        status: "passed",
        verdictMethod: "rule_replay",
        baselineSnapshotId: "snap-before",
        candidateSnapshotId: "snap-after",
        verdict,
        qjRoundId: "round-1",
        qjStatus: "done",
        qjMetrics,
        finishedAt: new Date(),
      })
      .where(eq(regressionRuns.id, id));

    const [updated] = await db
      .select()
      .from(regressionRuns)
      .where(eq(regressionRuns.id, id));
    expect(updated.status).toBe("passed");
    expect(updated.verdictMethod).toBe("rule_replay");
    expect(updated.qjStatus).toBe("done");
    expect(updated.finishedAt).not.toBeNull();
    expect(JSON.parse(updated.verdict ?? "null")).toEqual({
      method: "rule_replay",
      hits: [{ rule: "zero_results", detail: { count: 0 } }],
    });
    expect(JSON.parse(updated.qjMetrics ?? "null")).toEqual({
      ndcgAt10: 0.82,
    });
  });

  it("qj_integrations stores one encrypted config row per tenant", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();
    const config = "enc:v1:iv:ciphertext";

    await db.insert(qjIntegrations).values({ tenantId, config });

    const [row] = await db
      .select()
      .from(qjIntegrations)
      .where(eq(qjIntegrations.tenantId, tenantId));
    expect(row).toMatchObject({ tenantId, config });
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(row.updatedAt).toBeInstanceOf(Date);
  });

  it("patrol_hits roundtrips the frozen snapshot and rule config", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const ruleConfig = JSON.stringify({
      ruleConfig: { countDropRatio: 0.3 },
      llmThreshold: 2,
      sampleSize: 10,
    });

    await db.insert(patrolHits).values({
      id,
      tenantId,
      runId: crypto.randomUUID(),
      taskId: crypto.randomUUID(),
      query: "蓝牙耳机",
      rule: "zero_results",
      detail: JSON.stringify({ count: 0 }),
      snapshotId: "snap-frozen",
      ruleConfig,
    });

    const [row] = await db
      .select()
      .from(patrolHits)
      .where(eq(patrolHits.id, id));
    expect(row.snapshotId).toBe("snap-frozen");
    expect(JSON.parse(row.ruleConfig ?? "null")).toEqual({
      ruleConfig: { countDropRatio: 0.3 },
      llmThreshold: 2,
      sampleSize: 10,
    });
  });
});
