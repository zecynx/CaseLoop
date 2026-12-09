/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processRegressionMessage } from "@caseloop/core/regression/consumer";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import {
  auditLogs,
  caseEvents,
  cases,
  patrolHits,
  patrolTasks,
  qjIntegrations,
  regressionRuns,
  searchConnectors,
  snapshots,
  type CaseStatus,
} from "@caseloop/core/db/schema";
import type { Env, RegressionQueueMessage } from "../src/env";
import type { ActionServices, JobQueue } from "@caseloop/core/runtime/services";
import type { NormalizedItem } from "@caseloop/core/connector/rest";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const tenantId = "tenant-qj-track";
const HEX_KEY = "0123456789abcdef".repeat(4);
const QJ_TOKEN = "qj-track-secret";

const actor: Actor = {
  type: "user",
  userId: "user-qj-track",
  tenantId,
  role: "tenant_admin",
  authMethod: "session",
  scopes: ["*"],
};

function action(
  name: string,
  input: unknown,
  services: ActionServices = { credentialKey: HEX_KEY },
): Promise<unknown> {
  return dispatchAction(
    { db, services, passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

async function createConnector(): Promise<string> {
  const result = (await action("connector.create", {
    name: "QJ search",
    type: "generic",
    endpoint: "https://search.example.com",
    authConfig: {
      type: "header",
      name: "X-API-Key",
      value: "qj-search-secret",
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
  })) as { id: string };
  return result.id;
}

async function configureQj(): Promise<void> {
  await action("qjsIntegration.set", {
    baseUrl: "https://qj.example.com",
    projectId: "p1",
    token: QJ_TOKEN,
    judgingMode: "llm_panel",
    llmConfigIds: ["a", "b"],
  });
}

function makeItem(id: string): NormalizedItem {
  return {
    item_id: id,
    title: `商品 ${id}`,
    category: "鞋类",
    imageUrl: null,
    price: "100",
    attrs: null,
    rank: 1,
  };
}

async function seedCase(
  status: CaseStatus = "pending_regression",
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(cases).values({
    id,
    tenantId,
    query: "蓝牙耳机 延迟",
    source: "patrol",
    status,
    severity: "medium",
    recurrenceCount: 0,
  });
  return id;
}

async function seedRun(
  caseId: string,
  overrides: Partial<typeof regressionRuns.$inferInsert> = {},
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(regressionRuns).values({
    id,
    tenantId,
    caseId,
    status: "running",
    startedAt: new Date(),
    ...overrides,
  });
  return id;
}

async function seedSnapshot(
  caseId: string,
  connectorId: string,
  items: NormalizedItem[],
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(snapshots).values({
    id,
    tenantId,
    caseId,
    connectorId,
    query: "蓝牙耳机 延迟",
    items: JSON.stringify(items),
    rawJson: null,
    truncated: false,
    diffSummary: null,
    trigger: "patrol",
  });
  return id;
}

async function seedTask(connectorId: string): Promise<string> {
  const id = `task-${crypto.randomUUID()}`;
  const now = new Date();
  await db.insert(patrolTasks).values({
    id,
    tenantId,
    name: "QJ 回归任务",
    connectorId,
    layers: JSON.stringify(["鞋类"]),
    intervalMinutes: 60,
    enabled: true,
    ruleConfig: JSON.stringify({ zeroResults: true }),
    llmJudge: false,
    sampleSize: 10,
    llmThreshold: 2,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function seedHit(input: {
  caseId: string;
  taskId: string;
  snapshotId?: string;
  rule?: string;
}): Promise<void> {
  await db.insert(patrolHits).values({
    id: crypto.randomUUID(),
    tenantId,
    runId: crypto.randomUUID(),
    taskId: input.taskId,
    query: "蓝牙耳机 延迟",
    rule: input.rule ?? "zero_results",
    detail: JSON.stringify({}),
    caseId: input.caseId,
    snapshotId: input.snapshotId ?? null,
    ruleConfig: JSON.stringify({
      ruleConfig: { zeroResults: true },
      llmThreshold: 2,
      sampleSize: 10,
    }),
  });
}

interface SentMessage {
  body: RegressionQueueMessage;
  options?: { delaySeconds?: number };
}

function fakeQueue(): JobQueue<RegressionQueueMessage> & {
  sent: SentMessage[];
} {
  const sent: SentMessage[] = [];
  return {
    sent,
    async send(body, options) {
      sent.push({ body, options });
    },
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function searchResponse(items: NormalizedItem[]): Response {
  return jsonResponse({
    items: items.map((item) => ({
      id: item.item_id,
      title: item.title,
      category: item.category,
    })),
  });
}

interface QjFetchOptions {
  createRound?: () => Response;
  progress?: () => Response;
  metrics?: () => Response;
}

function routedFetch(options: QjFetchOptions = {}): {
  fetchFn: typeof fetch;
  qjCalls: string[];
} {
  const qjCalls: string[] = [];
  const fetchFn = (async (request: RequestInfo | URL) => {
    const url = String(request);
    if (url.startsWith("https://search.example.com")) {
      return searchResponse([makeItem("1")]);
    }
    if (!url.startsWith("https://qj.example.com")) {
      throw new Error(`unexpected fetch ${url}`);
    }

    qjCalls.push(url);
    if (url.endsWith("/queries/import")) return jsonResponse({ imported: 1 }, 201);
    if (url.endsWith("/projects/p1/rounds")) {
      return options.createRound?.() ?? jsonResponse({ round: { id: "round-1" } }, 201);
    }
    if (url.endsWith("/import-results")) return jsonResponse({ imported: 1 }, 201);
    if (url.endsWith("/start")) return jsonResponse({ round: { id: "round-1" } });
    if (url.endsWith("/progress")) {
      return options.progress?.() ?? jsonResponse({ status: "done", percent: 100 });
    }
    if (url.endsWith("/metrics")) {
      return options.metrics?.() ?? jsonResponse({ ndcg: { "5": 0.9 } });
    }
    throw new Error(`unexpected QJ fetch ${url}`);
  }) as typeof fetch;
  return { fetchFn, qjCalls };
}

async function process(
  caseId: string,
  runId: string,
  fetchFn: typeof fetch,
  services: ActionServices,
  extra: Partial<RegressionQueueMessage> = {},
): Promise<void> {
  await processRegressionMessage(
    { db, services, fetchFn },
    { caseId, tenantId, runId, ...extra },
  );
}

async function runOf(runId: string) {
  const [row] = await db
    .select()
    .from(regressionRuns)
    .where(eq(regressionRuns.id, runId));
  return row;
}

async function qjEvidence(caseId: string) {
  const events = await db
    .select()
    .from(caseEvents)
    .where(
      and(eq(caseEvents.caseId, caseId), eq(caseEvents.kind, "evidence")),
    );
  return events
    .map((event) => JSON.parse(event.payload ?? "{}") as Record<string, unknown>)
    .filter((payload) => payload.type === "qj_metrics" || payload.type === "qj_failed");
}

async function seedRuleReplayPass(): Promise<{
  caseId: string;
  runId: string;
  queue: ReturnType<typeof fakeQueue>;
}> {
  const connectorId = await createConnector();
  const taskId = await seedTask(connectorId);
  const caseId = await seedCase();
  const runId = await seedRun(caseId);
  const baseline = await seedSnapshot(caseId, connectorId, [makeItem("1")]);
  await seedHit({ caseId, taskId, snapshotId: baseline });
  return { caseId, runId, queue: fakeQueue() };
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(regressionRuns);
  await db.delete(auditLogs);
  await db.delete(caseEvents);
  await db.delete(snapshots);
  await db.delete(patrolHits);
  await db.delete(patrolTasks);
  await db.delete(qjIntegrations);
  await db.delete(searchConnectors);
  await db.delete(cases);
});

describe("regression queryjudge track", () => {
  it("creates the round, imports, starts, and polls until metrics are written", async () => {
    const { caseId, runId, queue } = await seedRuleReplayPass();
    await configureQj();
    const { fetchFn, qjCalls } = routedFetch();

    await process(caseId, runId, fetchFn, {
      credentialKey: HEX_KEY,
      regressionQueue: queue,
    });

    const afterLocal = await runOf(runId);
    expect(afterLocal).toMatchObject({
      status: "passed",
      qjRoundId: "round-1",
      qjStatus: "pending",
    });
    expect(qjCalls.map((url) => new URL(url).pathname)).toEqual([
      "/v1/projects/p1/queries/import",
      "/v1/projects/p1/rounds",
      "/v1/rounds/round-1/import-results",
      "/v1/rounds/round-1/start",
    ]);
    expect(queue.sent).toEqual([
      {
        body: {
          caseId,
          tenantId,
          runId,
          qjPoll: true,
          qjPollAttempts: 1,
        },
        options: { delaySeconds: 60 },
      },
    ]);

    await process(
      caseId,
      runId,
      fetchFn,
      { credentialKey: HEX_KEY, regressionQueue: queue },
      { qjPoll: true, qjPollAttempts: 1 },
    );

    const done = await runOf(runId);
    expect(done).toMatchObject({ status: "passed", qjStatus: "done" });
    expect(JSON.parse(done?.qjMetrics ?? "null")).toEqual({
      ndcg: { "5": 0.9 },
    });
    expect((await qjEvidence(caseId)).at(-1)).toMatchObject({
      type: "qj_metrics",
      runId,
    });
    const [caseRow] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(caseRow?.status).toBe("pending_regression");
  });

  it("starts the QJ track after a local failure too, without changing the verdict", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask(connectorId);
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    await seedHit({ caseId, taskId });
    await configureQj();
    const queue = fakeQueue();
    const fetchFn = (async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("https://search.example.com")) {
        return searchResponse([]);
      }
      if (url.endsWith("/queries/import")) return jsonResponse({}, 201);
      if (url.endsWith("/projects/p1/rounds")) {
        return jsonResponse({ round: { id: "round-fail" } }, 201);
      }
      if (url.endsWith("/import-results")) return jsonResponse({}, 201);
      if (url.endsWith("/start")) return jsonResponse({}, 200);
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await process(caseId, runId, fetchFn, {
      credentialKey: HEX_KEY,
      regressionQueue: queue,
    });

    expect(await runOf(runId)).toMatchObject({
      status: "failed",
      qjStatus: "pending",
    });
    expect(queue.sent).toHaveLength(1);
  });

  it("marks only qjStatus failed when QueryJudge is unreachable", async () => {
    const { caseId, runId, queue } = await seedRuleReplayPass();
    await configureQj();
    const { fetchFn } = routedFetch({
      createRound: () => new Response("boom", { status: 500 }),
    });

    await process(caseId, runId, fetchFn, {
      credentialKey: HEX_KEY,
      regressionQueue: queue,
    });

    const run = await runOf(runId);
    expect(run).toMatchObject({ status: "passed", qjStatus: "failed" });
    expect((await qjEvidence(caseId)).at(-1)).toMatchObject({
      type: "qj_failed",
      runId,
      code: "http_500",
    });
  });

  it("skips the QJ track entirely when the integration is not configured", async () => {
    const { caseId, runId, queue } = await seedRuleReplayPass();
    const { fetchFn, qjCalls } = routedFetch();

    await process(caseId, runId, fetchFn, {
      credentialKey: HEX_KEY,
      regressionQueue: queue,
    });

    expect(await runOf(runId)).toMatchObject({
      status: "passed",
      qjStatus: null,
      qjRoundId: null,
    });
    expect(qjCalls).toEqual([]);
    expect(queue.sent).toEqual([]);
  });

  it("re-enqueues an unfinished poll and stops at the 30-attempt budget", async () => {
    await configureQj();
    const caseId = await seedCase();
    const runId = await seedRun(caseId, {
      status: "passed",
      qjRoundId: "round-poll",
      qjStatus: "pending",
    });
    const queue = fakeQueue();
    const fetchFn = (async (request: RequestInfo | URL) => {
      const url = String(request);
      if (url.endsWith("/progress")) {
        return jsonResponse({ status: "rating", percent: 40 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    await process(
      caseId,
      runId,
      fetchFn,
      { credentialKey: HEX_KEY, regressionQueue: queue },
      { qjPoll: true, qjPollAttempts: 5 },
    );

    expect(queue.sent).toEqual([
      {
        body: {
          caseId,
          tenantId,
          runId,
          qjPoll: true,
          qjPollAttempts: 6,
        },
        options: { delaySeconds: 60 },
      },
    ]);
    expect((await runOf(runId))?.qjStatus).toBe("pending");

    await process(
      caseId,
      runId,
      fetchFn,
      { credentialKey: HEX_KEY, regressionQueue: queue },
      { qjPoll: true, qjPollAttempts: 30 },
    );

    expect((await runOf(runId))?.qjStatus).toBe("failed");
    expect(queue.sent).toHaveLength(1);
    expect((await qjEvidence(caseId)).at(-1)).toMatchObject({
      type: "qj_failed",
      code: "timeout",
    });
  });

  it("acks a poll for a run already done without QJ calls", async () => {
    await configureQj();
    const caseId = await seedCase();
    const runId = await seedRun(caseId, {
      status: "passed",
      qjRoundId: "round-done",
      qjStatus: "done",
    });
    const queue = fakeQueue();
    const { fetchFn, qjCalls } = routedFetch();

    await process(
      caseId,
      runId,
      fetchFn,
      { credentialKey: HEX_KEY, regressionQueue: queue },
      { qjPoll: true, qjPollAttempts: 1 },
    );

    expect(qjCalls).toEqual([]);
    expect(queue.sent).toEqual([]);
  });

  it("skips QJ when there is no regression queue to poll with", async () => {
    const { caseId, runId } = await seedRuleReplayPass();
    await configureQj();
    const { fetchFn, qjCalls } = routedFetch();

    await process(caseId, runId, fetchFn, { credentialKey: HEX_KEY });

    expect(await runOf(runId)).toMatchObject({
      status: "passed",
      qjStatus: null,
    });
    expect(qjCalls).toEqual([]);
  });
});
