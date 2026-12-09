/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { dispatchDuePatrolTasks } from "@caseloop/core/cron/patrol-dispatch";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  caseEvents,
  cases,
  llmProviders,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
  searchConnectors,
  snapshots,
  trustPolicies,
} from "@caseloop/core/db/schema";
import { PATROL_QUERY_CAP } from "@caseloop/core/domain/patrol-rules";
import { handleQueue } from "../src/queue";
import type { Env, PatrolQueueMessage } from "../src/env";
import { processPatrolMessage } from "@caseloop/core/patrol/consumer";

// Valid test-only key material; never asserted in a response or error.
const HEX_KEY = "0123456789abcdef".repeat(4);
const tenantId = "tenant-patrol-consumer";
const foreignTenantId = "tenant-patrol-consumer-foreign";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const agentEnv: Env = { ...testEnv, CREDENTIAL_KEY: HEX_KEY };

function makeActor(tenant = tenantId): Actor {
  return {
    type: "user",
    userId: "user-patrol-consumer",
    tenantId: tenant,
    role: "tenant_admin",
    authMethod: "session",
    scopes: ["*"],
  };
}

const actor = makeActor();

function run(
  name: string,
  input: unknown,
  actionEnv: { CREDENTIAL_KEY: string } & Partial<Env> = {
    CREDENTIAL_KEY: HEX_KEY,
  },
): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices(actionEnv), passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

async function createConnector(tenant = tenantId): Promise<string> {
  const connector = (await dispatchAction(
    {
      db,
      services: actionServices({ CREDENTIAL_KEY: HEX_KEY }),
      passwords: passwordHasher,
    },
    makeActor(tenant),
    "connector.create",
    {
      name: "Patrol search",
      type: "generic",
      endpoint: "https://search.example.com",
      authConfig: {
        type: "header",
        name: "X-API-Key",
        value: "patrol-secret",
      },
      requestTpl: {
        method: "GET",
        path: "/search",
        headers: {},
        queryParams: { q: "{{query}}", size: "{{size}}" },
        body: null,
      },
      responseMap: {
        items: "$.items",
        fields: {
          item_id: "$.id",
          title: "$.title",
          category: "$.category",
        },
      },
    },
  )) as { id: string };
  return connector.id;
}

async function createLlmProvider(): Promise<void> {
  await run("llmProvider.create", {
    name: "Patrol LLM",
    purpose: "patrol",
    type: "openai_compat",
    baseUrl: "https://llm.example.com/v1",
    model: "test-model",
    apiKey: "sk-test-key",
  });
}

async function seedTask(
  overrides: Partial<typeof patrolTasks.$inferInsert> = {},
): Promise<string> {
  const id = `task-${crypto.randomUUID()}`;
  const now = new Date();
  await db.insert(patrolTasks).values({
    id,
    tenantId,
    name: "巡检任务",
    connectorId: "conn-missing",
    layers: JSON.stringify(["A"]),
    intervalMinutes: 5,
    enabled: true,
    ruleConfig: null,
    llmJudge: false,
    sampleSize: 10,
    llmThreshold: 2,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
  return id;
}

async function seedQueries(
  rows: { query: string; layer: string }[],
): Promise<void> {
  const now = new Date();
  // D1 caps bound parameters per statement; keep inserts small.
  const chunkSize = 20;
  for (let start = 0; start < rows.length; start += chunkSize) {
    await db.insert(patrolQueries).values(
      rows.slice(start, start + chunkSize).map((row) => ({
        id: `query-${crypto.randomUUID()}`,
        tenantId,
        query: row.query,
        layer: row.layer,
        createdAt: now,
      })),
    );
  }
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function chatResponse(content: string): Response {
  return jsonResponse({
    choices: [{ message: { role: "assistant", content } }],
  });
}

function searchResponse(
  items: { id: string; title: string; category?: string }[],
): Response {
  return jsonResponse({ items });
}

function stubFetch(
  impl: (url: string, init: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    impl(String(input), init ?? {})) as typeof fetch;
}

async function deps(fetchFn: typeof fetch) {
  return {
    db,
    services: actionServices(agentEnv),
    fetchFn,
  };
}

async function latestRun(taskId: string) {
  const [row] = await db
    .select()
    .from(patrolRuns)
    .where(eq(patrolRuns.taskId, taskId));
  return row;
}

function parsedStats(stats: string | null): Record<string, unknown> {
  return JSON.parse(stats ?? "{}") as Record<string, unknown>;
}

async function hitsOf(taskId: string) {
  return db.select().from(patrolHits).where(eq(patrolHits.taskId, taskId));
}

async function patrolEvidence(caseId: string) {
  const events = await db
    .select()
    .from(caseEvents)
    .where(
      and(eq(caseEvents.caseId, caseId), eq(caseEvents.kind, "evidence")),
    );
  return events
    .map((event) => JSON.parse(event.payload ?? "{}") as Record<string, unknown>)
    .filter((payload) => payload.patrol === true);
}

function expectAround(actual: Date | null, minutes: number): void {
  expect(actual).not.toBeNull();
  const delta = Math.abs(
    (actual as Date).getTime() - (Date.now() + minutes * 60_000),
  );
  // Drizzle stores unix seconds, so a few seconds of truncation is expected.
  expect(delta).toBeLessThanOrEqual(5_000);
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(trustPolicies);
  await db.delete(patrolHits);
  await db.delete(patrolRuns);
  await db.delete(patrolTasks);
  await db.delete(patrolQueries);
  await db.delete(llmProviders);
  await db.delete(searchConnectors);
  await db.delete(snapshots);
  await db.delete(caseEvents);
  await db.delete(cases);
});

describe("patrol dispatcher", () => {
  function fakePatrolQueue(sent: PatrolQueueMessage[]): NonNullable<
    Env["CASE_PATROL"]
  > {
    return {
      send: async (body: PatrolQueueMessage) => {
        sent.push(body);
      },
    } as unknown as NonNullable<Env["CASE_PATROL"]>;
  }

  it("enqueues only due enabled tasks and optimistically advances nextRunAt", async () => {
    const past = new Date(Date.now() - 60_000);
    const due = await seedTask({
      intervalMinutes: 15,
      nextRunAt: past,
    });
    const future = await seedTask({
      nextRunAt: new Date(Date.now() + 60 * 60_000),
    });
    const disabled = await seedTask({
      enabled: false,
      nextRunAt: past,
    });

    const sent: PatrolQueueMessage[] = [];
    const envWithQueue: Env = {
      ...agentEnv,
      CASE_PATROL: fakePatrolQueue(sent),
    };

    await expect(
      dispatchDuePatrolTasks(db, envWithQueue.CASE_PATROL),
    ).resolves.toBe(1);
    expect(sent).toEqual([{ taskId: due, tenantId }]);

    const [dueRow] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, due));
    expectAround(dueRow?.nextRunAt ?? null, 15);

    const [futureRow] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, future));
    expectAround(
      futureRow?.nextRunAt ?? null,
      60,
    );
    const [disabledRow] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, disabled));
    expect(disabledRow?.nextRunAt?.getTime()).toBe(
      Math.floor(past.getTime() / 1000) * 1000,
    );

    // The optimistic update happened before enqueue, so an overlapping cron
    // tick sees the task as not due.
    await expect(
      dispatchDuePatrolTasks(db, envWithQueue.CASE_PATROL),
    ).resolves.toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("warns and skips everything when CASE_PATROL is missing", async () => {
    const past = new Date(Date.now() - 60_000);
    const task = await seedTask({ nextRunAt: past });

    await expect(
      dispatchDuePatrolTasks(db, undefined),
    ).resolves.toBe(0);

    const [row] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, task));
    expect(row?.nextRunAt?.getTime()).toBe(
      Math.floor(past.getTime() / 1000) * 1000,
    );
  });
});

describe("patrol consumer", () => {
  it("captures, records a zero-result hit, and opens a patrol case", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      layers: JSON.stringify(["鞋类"]),
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "跑鞋", layer: "鞋类" }]);

    const fetchFn = stubFetch(() => searchResponse([]));
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const [snapshot] = await db
      .select()
      .from(snapshots)
      .where(eq(snapshots.query, "跑鞋"));
    expect(snapshot).toMatchObject({
      tenantId,
      connectorId,
      query: "跑鞋",
      caseId: null,
      trigger: "patrol",
    });

    const run = await latestRun(taskId);
    expect(run?.status).toBe("completed");
    expect(parsedStats(run?.stats ?? null)).toEqual({
      queries: 1,
      hits: 1,
      casesCreated: 1,
      deduped: 0,
      reopened: 0,
      errors: 0,
    });

    const hits = await hitsOf(taskId);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      runId: run?.id,
      query: "跑鞋",
      rule: "zero_results",
    });
    expect(JSON.parse(hits[0]?.detail ?? "null")).toBe("结果数为 0");
    expect(hits[0]?.caseId).toEqual(expect.any(String));
    expect(hits[0]?.snapshotId).toBe(snapshot?.id);
    expect(JSON.parse(hits[0]?.ruleConfig ?? "null")).toEqual({
      ruleConfig: { zeroResults: true },
      llmThreshold: 2,
      sampleSize: 10,
    });

    const [caseRow] = await db
      .select()
      .from(cases)
      .where(eq(cases.id, hits[0]?.caseId as string));
    expect(caseRow).toMatchObject({
      tenantId,
      query: "跑鞋",
      source: "patrol",
      severity: "medium",
      description: "跑鞋：结果数为 0",
    });

    const evidence = await patrolEvidence(caseRow?.id as string);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toEqual({
      patrol: true,
      hits: [{ rule: "zero_results", detail: "结果数为 0" }],
      snapshotId: snapshot?.id,
    });

    const [taskRow] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, taskId));
    expect(taskRow?.lastRunAt).toBeInstanceOf(Date);

    const patrolAudits = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "patrol.openCase"));
    expect(patrolAudits).toHaveLength(1);
    expect(patrolAudits[0]).toMatchObject({
      tenantId,
      userId: null,
      action: "patrol.openCase",
      entity: "case",
      entityId: caseRow?.id,
    });
    expect(JSON.parse(patrolAudits[0]?.detail ?? "null")).toEqual({
      deduped: false,
      hitCount: 1,
      runId: run?.id,
    });
  });

  it("does not flag a result-count drop on the first run", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({
        zeroResults: false,
        resultCountDropPct: 50,
      }),
    });
    await seedQueries([{ query: "第一次", layer: "A" }]);

    const fetchFn = stubFetch(() =>
      searchResponse([
        { id: "a", title: "A" },
        { id: "b", title: "B" },
      ]),
    );
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const run = await latestRun(taskId);
    expect(run?.status).toBe("completed");
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      queries: 1,
      hits: 0,
      casesCreated: 0,
      errors: 0,
    });
    expect(await hitsOf(taskId)).toHaveLength(0);
    expect(await db.select().from(cases)).toHaveLength(0);
  });

  it("records a real drop against a previous patrol snapshot", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({
        zeroResults: false,
        resultCountDropPct: 50,
      }),
    });
    await seedQueries([{ query: "骤降", layer: "A" }]);

    const previousItems = Array.from({ length: 20 }, (_, index) => ({
      item_id: `old-${index}`,
      title: `Old ${index}`,
      category: "鞋",
      imageUrl: null,
      price: null,
      attrs: null,
      rank: index + 1,
    }));
    await db.insert(snapshots).values({
      id: `snap-${crypto.randomUUID()}`,
      tenantId,
      caseId: null,
      connectorId,
      query: "骤降",
      items: JSON.stringify(previousItems),
      rawJson: null,
      truncated: false,
      diffSummary: null,
      trigger: "patrol",
      createdAt: new Date(Date.now() - 60_000),
    });

    const fetchFn = stubFetch(() =>
      searchResponse([{ id: "only", title: "Only" }]),
    );
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const hits = await hitsOf(taskId);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ query: "骤降", rule: "result_count_drop" });
    expect(JSON.parse(hits[0]?.detail ?? "null")).toContain("20");
    expect(hits[0]?.caseId).toEqual(expect.any(String));
    expect(await db.select().from(cases)).toHaveLength(1);
  });

  it("trust confirm records hits without opening a case", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "待确认", layer: "A" }]);
    const now = new Date();
    await db.insert(trustPolicies).values({
      tenantId,
      action: "patrol.openCase",
      trust: "confirm",
      createdAt: now,
      updatedAt: now,
    });

    const fetchFn = stubFetch(() => searchResponse([]));
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const hits = await hitsOf(taskId);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.caseId).toBeNull();
    expect(await db.select().from(cases)).toHaveLength(0);

    const run = await latestRun(taskId);
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      hits: 1,
      casesCreated: 0,
      deduped: 0,
    });

    const patrolAudits = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "patrol.openCase"));
    expect(patrolAudits).toHaveLength(0);
  });

  it("counts a deduped case separately from casesCreated", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "已有 case", layer: "A" }]);

    const firstFetch = stubFetch(() => searchResponse([]));
    await processPatrolMessage(await deps(firstFetch), { taskId, tenantId });

    // A manual/other run against the same query hits the open case.
    const secondFetch = stubFetch(() => searchResponse([]));
    await processPatrolMessage(await deps(secondFetch), { taskId, tenantId });

    const runs = await db
      .select()
      .from(patrolRuns)
      .where(eq(patrolRuns.taskId, taskId));
    const stats = runs.map((row) => parsedStats(row.stats));
    expect(stats).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ casesCreated: 1, deduped: 0 }),
        expect.objectContaining({ casesCreated: 0, deduped: 1 }),
      ]),
    );
    expect(await db.select().from(cases)).toHaveLength(1);
  });

  it("llmJudge without a provider still runs rules and records llmError", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      llmJudge: true,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "无 LLM", layer: "A" }]);

    const fetchFn = stubFetch(() => searchResponse([]));
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const run = await latestRun(taskId);
    expect(run?.status).toBe("completed");
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      hits: 1,
      casesCreated: 1,
      llmError: "llm_not_configured",
    });
    expect(await db.select().from(cases)).toHaveLength(1);
  });

  it("LLM bad output records llmError but does not block rule hits", async () => {
    const connectorId = await createConnector();
    await createLlmProvider();
    const taskId = await seedTask({
      connectorId,
      llmJudge: true,
      llmThreshold: 2,
      ruleConfig: JSON.stringify({
        zeroResults: false,
        resultCountDropPct: 50,
      }),
    });
    await seedQueries([{ query: "坏输出", layer: "A" }]);

    const previousItems = Array.from({ length: 20 }, (_, index) => ({
      item_id: `old-${index}`,
      title: `Old ${index}`,
      category: "鞋",
      imageUrl: null,
      price: null,
      attrs: null,
      rank: index + 1,
    }));
    await db.insert(snapshots).values({
      id: `snap-${crypto.randomUUID()}`,
      tenantId,
      caseId: null,
      connectorId,
      query: "坏输出",
      items: JSON.stringify(previousItems),
      rawJson: null,
      truncated: false,
      diffSummary: null,
      trigger: "patrol",
      createdAt: new Date(Date.now() - 60_000),
    });

    let llmCalls = 0;
    const fetchFn = stubFetch((url) => {
      if (url.startsWith("https://llm.example.com")) {
        llmCalls += 1;
        return chatResponse('{"scores":[]}');
      }
      return searchResponse([{ id: "only", title: "Only" }]);
    });
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const run = await latestRun(taskId);
    expect(run?.status).toBe("completed");
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      hits: 1,
      casesCreated: 1,
      llmError: "llm_bad_response",
    });
    // The judge failure disables LLM for the rest of the run (description
    // included), so exactly one LLM call was made.
    expect(llmCalls).toBe(1);
    expect((await hitsOf(taskId))[0]).toMatchObject({
      rule: "result_count_drop",
    });
    expect(await db.select().from(cases)).toHaveLength(1);
  });

  it("adds an llm_low_relevance hit, uses LLM description, and marks high severity", async () => {
    const connectorId = await createConnector();
    await createLlmProvider();
    const taskId = await seedTask({
      connectorId,
      llmJudge: true,
      llmThreshold: 2,
      ruleConfig: JSON.stringify({
        zeroResults: false,
        resultCountDropPct: 50,
      }),
    });
    await seedQueries([{ query: "低相关", layer: "A" }]);

    const previousItems = Array.from({ length: 20 }, (_, index) => ({
      item_id: `old-${index}`,
      title: `Old ${index}`,
      category: "鞋",
      imageUrl: null,
      price: null,
      attrs: null,
      rank: index + 1,
    }));
    await db.insert(snapshots).values({
      id: `snap-${crypto.randomUUID()}`,
      tenantId,
      caseId: null,
      connectorId,
      query: "低相关",
      items: JSON.stringify(previousItems),
      rawJson: null,
      truncated: false,
      diffSummary: null,
      trigger: "patrol",
      createdAt: new Date(Date.now() - 60_000),
    });

    const fetchFn = stubFetch((url, init) => {
      if (url.startsWith("https://llm.example.com")) {
        const body = JSON.parse(String(init.body)) as {
          messages: { content: string }[];
        };
        return body.messages[0]?.content.includes("异常描述") === true
          ? chatResponse('{"description":"巡检发现相关性偏低"}')
          : chatResponse('{"scores":[0]}');
      }
      return searchResponse([{ id: "only", title: "Only" }]);
    });
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const hits = await hitsOf(taskId);
    expect(hits.map((hit) => hit.rule).sort()).toEqual([
      "llm_low_relevance",
      "result_count_drop",
    ]);
    const llmHit = hits.find((hit) => hit.rule === "llm_low_relevance");
    expect(JSON.parse(llmHit?.detail ?? "null")).toContain("0");

    const [caseRow] = await db.select().from(cases);
    expect(caseRow).toMatchObject({
      query: "低相关",
      description: "巡检发现相关性偏低",
      severity: "high",
    });

    const run = await latestRun(taskId);
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      hits: 2,
      casesCreated: 1,
    });
    expect(parsedStats(run?.stats ?? null)).not.toHaveProperty("llmError");
  });

  it("judges only sampleSize items from the snapshot", async () => {
    const connectorId = await createConnector();
    await createLlmProvider();
    const taskId = await seedTask({
      connectorId,
      llmJudge: true,
      sampleSize: 2,
      llmThreshold: 2,
      ruleConfig: JSON.stringify({ zeroResults: false }),
    });
    await seedQueries([{ query: "抽样", layer: "A" }]);

    let judgedItems: unknown[] | undefined;
    const fetchFn = stubFetch((url, init) => {
      if (url.startsWith("https://llm.example.com")) {
        const body = JSON.parse(String(init.body)) as {
          messages: { content: string }[];
        };
        if (body.messages[0]?.content.includes("异常描述") === true) {
          return chatResponse('{"description":"抽样相关性偏低"}');
        }
        const fenced = body.messages[1]?.content ?? "";
        const json = fenced.slice(
          fenced.indexOf("```json") + "```json".length,
          fenced.lastIndexOf("```"),
        );
        judgedItems = (
          JSON.parse(json) as { items: unknown[] }
        ).items;
        return chatResponse('{"scores":[0,0]}');
      }
      return searchResponse(
        Array.from({ length: 5 }, (_, index) => ({
          id: `item-${index}`,
          title: `Item ${index}`,
        })),
      );
    });

    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    expect(judgedItems).toHaveLength(2);
    const hits = await hitsOf(taskId);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.rule).toBe("llm_low_relevance");
    const [caseRow] = await db.select().from(cases);
    expect(caseRow).toMatchObject({
      query: "抽样",
      description: "抽样相关性偏低",
      severity: "high",
    });
  });

  it("isolates a failing query and continues the rest of the run", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      layers: JSON.stringify(["A"]),
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([
      { query: "坏查询", layer: "A" },
      { query: "好查询", layer: "A" },
    ]);

    const fetchFn = stubFetch((url) => {
      if (url.includes("q=%E5%9D%8F%E6%9F%A5%E8%AF%A2")) {
        return new Response("boom", { status: 500 });
      }
      return searchResponse([]);
    });
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const run = await latestRun(taskId);
    expect(run?.status).toBe("completed");
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      queries: 2,
      hits: 1,
      casesCreated: 1,
      errors: 1,
    });
    const hits = await hitsOf(taskId);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.query).toBe("好查询");
  });

  it("continues to a disabled task (manual intent) but skips a deleted task", async () => {
    // Pre-flight ruling: the dispatcher owns the enabled filter; the consumer
    // treats every message as explicit intent (manual run included).
    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId: "task-does-not-exist",
      tenantId,
    });
    expect(await db.select().from(patrolRuns)).toHaveLength(0);

    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      enabled: false,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "禁用但手动", layer: "A" }]);

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });
    expect((await latestRun(taskId))?.status).toBe("completed");
    expect(await db.select().from(cases)).toHaveLength(1);
  });

  it("truncates the query pool at PATROL_QUERY_CAP", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: false }),
    });
    const rows = Array.from({ length: PATROL_QUERY_CAP + 1 }, (_, index) => ({
      query: `查询-${index}`,
      layer: "A",
    }));
    await seedQueries(rows);

    const fetchFn = stubFetch(() =>
      searchResponse([{ id: "a", title: "A" }]),
    );
    await processPatrolMessage(await deps(fetchFn), { taskId, tenantId });

    const run = await latestRun(taskId);
    expect(parsedStats(run?.stats ?? null)).toMatchObject({
      queries: PATROL_QUERY_CAP,
      hits: 0,
      truncated: 1,
    });
    expect(await db.select().from(snapshots)).toHaveLength(PATROL_QUERY_CAP);
  });

  it("handleQueue routes case-patrol messages and acks them", async () => {
    const taskId = await seedTask({ layers: JSON.stringify(["empty"]) });

    const acked: unknown[] = [];
    const retried: unknown[] = [];
    const body: PatrolQueueMessage = { taskId, tenantId };
    const batch = {
      queue: "case-patrol",
      messages: [
        {
          id: "msg-1",
          timestamp: new Date(),
          attempts: 1,
          body,
          ack() {
            acked.push(body);
          },
          retry() {
            retried.push(body);
          },
        },
      ],
      ackAll() {},
      retryAll() {},
    } as unknown as MessageBatch;

    await handleQueue(batch, agentEnv, {} as ExecutionContext);

    expect(acked).toEqual([body]);
    expect(retried).toHaveLength(0);
    expect((await latestRun(taskId))?.status).toBe("completed");
    expect(parsedStats((await latestRun(taskId))?.stats ?? null)).toMatchObject(
      { queries: 0 },
    );
  });

  it("is tenant scoped", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({ connectorId });

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId: foreignTenantId,
    });

    expect(await db.select().from(patrolRuns)).toHaveLength(0);
  });

  it("reopens a closed case on the same rule and counts the recurrence", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "复发查询", layer: "A" }]);

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });
    const [created] = await db.select().from(cases);
    await db
      .update(cases)
      .set({ status: "closed" })
      .where(eq(cases.id, created.id));

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });

    const [after] = await db
      .select()
      .from(cases)
      .where(eq(cases.id, created.id));
    expect(after.status).toBe("reopened");
    expect(after.recurrenceCount).toBe(1);

    const hits = await hitsOf(taskId);
    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.caseId === created.id)).toBe(true);

    const evidence = await patrolEvidence(created.id);
    expect(evidence.some((payload) => payload.recurrence === true)).toBe(true);

    const audits = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "patrol.reopenCase"));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      entity: "case",
      entityId: created.id,
    });

    const runs = await db
      .select()
      .from(patrolRuns)
      .where(eq(patrolRuns.taskId, taskId));
    expect(parsedStats(runs.at(-1)?.stats ?? null)).toMatchObject({
      reopened: 1,
    });
  });

  it("dedupes onto a reopened case instead of reopening it again", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "复发去重", layer: "A" }]);

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });
    const [created] = await db.select().from(cases);
    await db
      .update(cases)
      .set({ status: "closed" })
      .where(eq(cases.id, created.id));
    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });
    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });

    const [after] = await db
      .select()
      .from(cases)
      .where(eq(cases.id, created.id));
    expect(after.status).toBe("reopened");
    expect(after.recurrenceCount).toBe(1);
    expect(await db.select().from(cases)).toHaveLength(1);

    const runs = await db
      .select()
      .from(patrolRuns)
      .where(eq(patrolRuns.taskId, taskId));
    expect(parsedStats(runs.at(-1)?.stats ?? null)).toMatchObject({
      deduped: 1,
      reopened: 0,
    });
  });

  it("opens a new case when a closed case is hit by a different rule", async () => {
    const connectorId = await createConnector();
    const zeroTask = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "不同规则", layer: "A" }]);

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId: zeroTask,
      tenantId,
    });
    const [closed] = await db.select().from(cases);
    await db
      .update(cases)
      .set({ status: "closed" })
      .where(eq(cases.id, closed.id));

    // A previous non-empty snapshot makes the count-drop rule hit. Drop the
    // first run's empty snapshots so the previous lookup cannot pick them.
    await db.delete(snapshots).where(eq(snapshots.query, "不同规则"));
    const previousItems = Array.from({ length: 20 }, (_, index) => ({
      item_id: `old-${index}`,
      title: `Old ${index}`,
      category: "鞋类",
      imageUrl: null,
      price: "100",
      attrs: null,
      rank: index + 1,
    }));
    await db.insert(snapshots).values({
      id: crypto.randomUUID(),
      tenantId,
      caseId: null,
      connectorId,
      query: "不同规则",
      items: JSON.stringify(previousItems),
      rawJson: null,
      truncated: false,
      diffSummary: null,
      trigger: "patrol",
    });

    const dropTask = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({
        zeroResults: false,
        resultCountDropPct: 30,
      }),
    });
    const candidate = Array.from({ length: 10 }, (_, index) => ({
      id: `new-${index}`,
      title: `New ${index}`,
      category: "鞋类",
    }));
    await processPatrolMessage(
      await deps(stubFetch(() => searchResponse(candidate))),
      { taskId: dropTask, tenantId },
    );

    const [stillClosed] = await db
      .select()
      .from(cases)
      .where(eq(cases.id, closed.id));
    expect(stillClosed.status).toBe("closed");
    expect(stillClosed.recurrenceCount).toBe(0);
    expect(await db.select().from(cases)).toHaveLength(2);

    const runs = await db
      .select()
      .from(patrolRuns)
      .where(eq(patrolRuns.taskId, dropTask));
    expect(parsedStats(runs.at(-1)?.stats ?? null)).toMatchObject({
      casesCreated: 1,
      reopened: 0,
    });
  });

  it("reopens a closed manual case with no patrol history", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    await seedQueries([{ query: "人工复发", layer: "A" }]);

    const caseId = crypto.randomUUID();
    await db.insert(cases).values({
      id: caseId,
      tenantId,
      query: "人工复发",
      source: "manual",
      status: "closed",
      severity: "medium",
      recurrenceCount: 0,
    });

    await processPatrolMessage(await deps(stubFetch(() => searchResponse([]))), {
      taskId,
      tenantId,
    });

    const [after] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(after.status).toBe("reopened");
    expect(after.recurrenceCount).toBe(1);
  });
});
