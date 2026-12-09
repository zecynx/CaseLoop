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
  llmProviders,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

describe("m4 schema", () => {
  it("llm_providers roundtrips nullable fields and boolean enabled", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();

    const id = crypto.randomUUID();
    await db.insert(llmProviders).values({
      id,
      tenantId,
      name: "Workers AI",
      purpose: "patrol",
      type: "workers_ai",
      model: "@cf/meta/llama-3.1-8b-instruct",
    });

    const [row] = await db
      .select()
      .from(llmProviders)
      .where(eq(llmProviders.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      name: "Workers AI",
      purpose: "patrol",
      type: "workers_ai",
      baseUrl: null,
      model: "@cf/meta/llama-3.1-8b-instruct",
      apiKey: null,
      enabled: true,
    });

    const openaiId = crypto.randomUUID();
    await db.insert(llmProviders).values({
      id: openaiId,
      tenantId,
      name: "OpenAI compat",
      purpose: "attribution",
      type: "openai_compat",
      baseUrl: "https://api.example.com/v1",
      model: "gpt-4o-mini",
      apiKey: "enc:v1:iv:ct",
      enabled: false,
    });

    const [openai] = await db
      .select()
      .from(llmProviders)
      .where(eq(llmProviders.id, openaiId));
    expect(openai.baseUrl).toBe("https://api.example.com/v1");
    expect(openai.apiKey).toBe("enc:v1:iv:ct");
    expect(openai.enabled).toBe(false);
  });

  it("patrol_queries roundtrips tenant/layer pool entries", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();

    await db.insert(patrolQueries).values({
      id,
      tenantId,
      query: "蓝牙耳机",
      layer: "category",
    });

    const [row] = await db
      .select()
      .from(patrolQueries)
      .where(eq(patrolQueries.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      query: "蓝牙耳机",
      layer: "category",
    });
  });

  it("patrol_tasks defaults and JSON columns roundtrip", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const connectorId = crypto.randomUUID();
    const layers = JSON.stringify(["brand", "category"]);

    await db.insert(patrolTasks).values({
      id,
      tenantId,
      name: "Nightly sweep",
      connectorId,
      layers,
    });

    const [row] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      name: "Nightly sweep",
      connectorId,
      enabled: true,
      intervalMinutes: 60,
      llmJudge: false,
      sampleSize: 10,
      llmThreshold: 2,
      ruleConfig: null,
      lastRunAt: null,
      nextRunAt: null,
    });
    expect(JSON.parse(row.layers)).toEqual(["brand", "category"]);

    const ruleConfig = JSON.stringify({
      zeroResults: true,
      resultCountDropPct: 30,
    });
    await db
      .update(patrolTasks)
      .set({ ruleConfig })
      .where(eq(patrolTasks.id, id));

    const [updated] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, id));
    expect(JSON.parse(updated.ruleConfig ?? "null")).toEqual({
      zeroResults: true,
      resultCountDropPct: 30,
    });
  });

  it("patrol_runs roundtrips status and nullable stats", async () => {
    const db = createDb(testEnv);
    const id = crypto.randomUUID();
    const tenantId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const startedAt = new Date();

    await db.insert(patrolRuns).values({
      id,
      tenantId,
      taskId,
      status: "running",
      startedAt,
    });

    const [row] = await db
      .select()
      .from(patrolRuns)
      .where(eq(patrolRuns.id, id));
    expect(row).toMatchObject({
      id,
      tenantId,
      taskId,
      status: "running",
      stats: null,
      finishedAt: null,
    });
    expect(row.startedAt.getTime()).toBe(
      Math.floor(startedAt.getTime() / 1000) * 1000,
    );

    const stats = JSON.stringify({ queries: 3, hits: 1, casesCreated: 1 });
    await db
      .update(patrolRuns)
      .set({ status: "completed", stats, finishedAt: new Date() })
      .where(eq(patrolRuns.id, id));

    const [updated] = await db
      .select()
      .from(patrolRuns)
      .where(eq(patrolRuns.id, id));
    expect(updated.status).toBe("completed");
    expect(JSON.parse(updated.stats ?? "null")).toEqual({
      queries: 3,
      hits: 1,
      casesCreated: 1,
    });
    expect(updated.finishedAt).not.toBeNull();
  });

  it("patrol_hits keeps case_id nullable for trust-confirm hits", async () => {
    const db = createDb(testEnv);
    const tenantId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const detail = JSON.stringify({ current: 0, previous: 12 });

    const autoId = crypto.randomUUID();
    await db.insert(patrolHits).values({
      id: autoId,
      tenantId,
      runId,
      taskId,
      query: "蓝牙耳机",
      rule: "zero_results",
      detail,
      caseId: crypto.randomUUID(),
    });

    const confirmId = crypto.randomUUID();
    await db.insert(patrolHits).values({
      id: confirmId,
      tenantId,
      runId,
      taskId,
      query: "降噪耳机",
      rule: "result_count_drop",
      detail,
      caseId: null,
    });

    const [autoHit] = await db
      .select()
      .from(patrolHits)
      .where(eq(patrolHits.id, autoId));
    expect(autoHit.caseId).not.toBeNull();
    expect(JSON.parse(autoHit.detail)).toEqual({ current: 0, previous: 12 });

    const [confirmHit] = await db
      .select()
      .from(patrolHits)
      .where(eq(patrolHits.id, confirmId));
    expect(confirmHit.caseId).toBeNull();
  });
});
