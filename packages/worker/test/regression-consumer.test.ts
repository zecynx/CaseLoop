/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processRegressionMessage } from "@caseloop/core/regression/consumer";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  caseEvents,
  cases,
  llmProviders,
  patrolHits,
  patrolTasks,
  regressionRuns,
  searchConnectors,
  snapshots,
  type CaseStatus,
} from "@caseloop/core/db/schema";
import type { Env } from "../src/env";
import { handleQueue } from "../src/queue";
import type { NormalizedItem } from "@caseloop/core/connector/rest";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const tenantId = "tenant-regression-consumer";
const foreignTenantId = "tenant-regression-consumer-foreign";
const HEX_KEY = "0123456789abcdef".repeat(4);

const actor: Actor = {
  type: "user",
  userId: "user-regression-consumer",
  tenantId,
  role: "tenant_admin",
  authMethod: "session",
  scopes: ["*"],
};

function run(name: string, input: unknown): Promise<unknown> {
  return dispatchAction(
    {
      db,
      services: actionServices({ CREDENTIAL_KEY: HEX_KEY }),
      passwords: passwordHasher,
    },
    actor,
    name,
    input,
  );
}

async function createConnector(tenant = tenantId): Promise<string> {
  const result = (await dispatchAction(
    {
      db,
      services: actionServices({ CREDENTIAL_KEY: HEX_KEY }),
      passwords: passwordHasher,
    },
    { ...actor, tenantId: tenant },
    "connector.create",
    {
      name: "Regression search",
      type: "generic",
      endpoint: "https://search.example.com",
      authConfig: {
        type: "header",
        name: "X-API-Key",
        value: "regression-secret",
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
  return result.id;
}

async function createPatrolProvider(
  tenant = tenantId,
  purpose: "patrol" | "regression" = "patrol",
): Promise<void> {
  await dispatchAction(
    {
      db,
      services: actionServices({ CREDENTIAL_KEY: HEX_KEY }),
      passwords: passwordHasher,
    },
    { ...actor, tenantId: tenant },
    "llmProvider.create",
    {
      name: "Patrol LLM",
      purpose,
      type: "openai_compat",
      baseUrl: "https://llm.example.com/v1",
      model: "test-model",
      apiKey: "sk-test-key",
    },
  );
}

function makeItem(id: string, category = "鞋类"): NormalizedItem {
  return {
    item_id: id,
    title: `商品 ${id}`,
    category,
    imageUrl: null,
    price: "100",
    attrs: null,
    rank: 1,
  };
}

function manyItems(count: number): NormalizedItem[] {
  return Array.from({ length: count }, (_, index) =>
    makeItem(String(index + 1)),
  );
}

async function seedCase(
  status: CaseStatus = "pending_regression",
  tenant = tenantId,
  query = "蓝牙耳机 延迟",
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(cases).values({
    id,
    tenantId: tenant,
    query,
    source: "patrol",
    status,
    severity: "medium",
    recurrenceCount: 0,
  });
  return id;
}

async function seedRun(caseId: string, tenant = tenantId): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(regressionRuns).values({
    id,
    tenantId: tenant,
    caseId,
    status: "running",
    startedAt: new Date(),
  });
  return id;
}

async function seedSnapshot(input: {
  caseId?: string | null;
  connectorId: string;
  query?: string;
  items: NormalizedItem[];
  tenant?: string;
  trigger?: "patrol" | "enrichment" | "regression";
}): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(snapshots).values({
    id,
    tenantId: input.tenant ?? tenantId,
    caseId: input.caseId ?? null,
    connectorId: input.connectorId,
    query: input.query ?? "蓝牙耳机 延迟",
    items: JSON.stringify(input.items),
    rawJson: null,
    truncated: false,
    diffSummary: null,
    trigger: input.trigger ?? "patrol",
  });
  return id;
}

async function seedTask(input: {
  connectorId: string;
  ruleConfig?: string | null;
  sampleSize?: number;
  llmThreshold?: number;
  tenant?: string;
}): Promise<string> {
  const id = `task-${crypto.randomUUID()}`;
  const now = new Date();
  await db.insert(patrolTasks).values({
    id,
    tenantId: input.tenant ?? tenantId,
    name: "回归任务",
    connectorId: input.connectorId,
    layers: JSON.stringify(["鞋类"]),
    intervalMinutes: 60,
    enabled: true,
    ruleConfig: input.ruleConfig ?? null,
    llmJudge: false,
    sampleSize: input.sampleSize ?? 10,
    llmThreshold: input.llmThreshold ?? 2,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function seedHit(input: {
  caseId: string;
  taskId?: string;
  query?: string;
  rule?: string;
  snapshotId?: string | null;
  ruleConfig?: string | null;
  runId?: string;
  tenant?: string;
}): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(patrolHits).values({
    id,
    tenantId: input.tenant ?? tenantId,
    runId: input.runId ?? crypto.randomUUID(),
    taskId: input.taskId ?? crypto.randomUUID(),
    query: input.query ?? "蓝牙耳机 延迟",
    rule: input.rule ?? "zero_results",
    detail: JSON.stringify({}),
    caseId: input.caseId,
    snapshotId: input.snapshotId ?? null,
    ruleConfig: input.ruleConfig ?? null,
  });
  return id;
}

function frozen(
  ruleConfig: Record<string, unknown>,
  sampleSize = 10,
  llmThreshold = 2,
): string {
  return JSON.stringify({ ruleConfig, sampleSize, llmThreshold });
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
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

function chatContent(content: string): Response {
  return jsonResponse({
    choices: [{ message: { role: "assistant", content } }],
  });
}

function chatResponse(scores: number[]): Response {
  return chatContent(JSON.stringify({ scores }));
}

function regressionChat(
  overrides: Record<string, unknown> = {},
): Response {
  return chatContent(
    JSON.stringify({
      passed: true,
      confidence: 80,
      reasoning: "候选结果已恢复。",
      ...overrides,
    }),
  );
}

interface FetchCall {
  url: string;
  body: unknown;
}

function routedFetch(input: {
  search: () => Response;
  chat?: () => Response;
}): { fetchFn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchFn = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request);
    calls.push({ url, body: init?.body ?? null });
    if (url.startsWith("https://search.example.com")) return input.search();
    if (url.startsWith("https://llm.example.com")) {
      if (input.chat === undefined) throw new Error("unexpected LLM call");
      return input.chat();
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function services() {
  return { credentialKey: HEX_KEY };
}

async function process(
  caseId: string,
  runId: string,
  fetchFn: typeof fetch,
  tenant = tenantId,
): Promise<void> {
  await processRegressionMessage(
    { db, services: services(), fetchFn },
    { caseId, tenantId: tenant, runId },
  );
}

async function runOf(runId: string) {
  const [row] = await db
    .select()
    .from(regressionRuns)
    .where(eq(regressionRuns.id, runId));
  return row;
}

async function evidenceOf(caseId: string) {
  const events = await db
    .select()
    .from(caseEvents)
    .where(
      and(eq(caseEvents.caseId, caseId), eq(caseEvents.kind, "evidence")),
    );
  return events
    .map((event) => JSON.parse(event.payload ?? "{}") as Record<string, unknown>)
    .filter((payload) => payload.runId !== undefined);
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
  await db.delete(llmProviders);
  await db.delete(searchConnectors);
  await db.delete(cases);
});

describe("regression consumer rule replay", () => {
  it("passes zero_results when the candidate is no longer empty", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId,
      items: [makeItem("1")],
    });
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      snapshotId: baseline,
      ruleConfig: frozen({ zeroResults: true }),
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse([makeItem("2")]),
    });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run).toMatchObject({
      status: "passed",
      verdictMethod: "rule_replay",
      baselineSnapshotId: baseline,
      reason: null,
    });
    expect(run?.candidateSnapshotId).toEqual(expect.any(String));
    expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
      method: "rule_replay",
      hits: [],
      baselineSnapshotId: baseline,
    });
    expect((await evidenceOf(caseId)).at(-1)).toMatchObject({
      type: "regression_passed",
      runId,
      method: "rule_replay",
    });
    const [caseRow] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(caseRow?.status).toBe("pending_regression");
  });

  it("fails zero_results when the candidate is still empty and returns to fixing", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId,
      items: [makeItem("1")],
    });
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      snapshotId: baseline,
      ruleConfig: frozen({ zeroResults: true }),
    });
    const { fetchFn } = routedFetch({ search: () => searchResponse([]) });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run).toMatchObject({
      status: "failed",
      verdictMethod: "rule_replay",
    });
    expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
      method: "rule_replay",
      hits: [{ rule: "zero_results" }],
    });
    const [caseRow] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(caseRow?.status).toBe("fixing");
    const transition = await db
      .select()
      .from(caseEvents)
      .where(
        and(
          eq(caseEvents.caseId, caseId),
          eq(caseEvents.kind, "transition"),
        ),
      );
    expect(transition.at(-1)).toMatchObject({
      actorType: "system",
      fromStatus: "pending_regression",
      toStatus: "fixing",
    });
    const audits = await db.select().from(auditLogs);
    expect(audits.at(-1)).toMatchObject({
      action: "regression.run",
      entity: "case",
      entityId: caseId,
    });
  });

  it.each([
    { name: "fails", candidate: 6, status: "failed" },
    { name: "passes", candidate: 9, status: "passed" },
  ])(
    "$name result_count_drop against the frozen baseline",
    async ({ candidate, status }) => {
      const connectorId = await createConnector();
      const taskId = await seedTask({ connectorId });
      const caseId = await seedCase();
      const runId = await seedRun(caseId);
      const baseline = await seedSnapshot({
        caseId,
        connectorId,
        items: manyItems(10),
      });
      await seedHit({
        caseId,
        taskId,
        rule: "result_count_drop",
        snapshotId: baseline,
        ruleConfig: frozen({ resultCountDropPct: 30 }),
      });
      const { fetchFn } = routedFetch({
        search: () => searchResponse(manyItems(candidate)),
      });

      await process(caseId, runId, fetchFn);

      const run = await runOf(runId);
      expect(run?.status).toBe(status);
      expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
        method: "rule_replay",
        hits: status === "failed" ? [{ rule: "result_count_drop" }] : [],
      });
    },
  );

  it.each([
    { name: "passes", categories: ["鞋类", "鞋类", "服装", "服装"], status: "passed" },
    { name: "fails", categories: ["鞋类", "鞋类", "鞋类", "服装"], status: "failed" },
  ])(
    "$name category_concentration at the frozen threshold",
    async ({ categories, status }) => {
      const connectorId = await createConnector();
      const taskId = await seedTask({ connectorId });
      const caseId = await seedCase();
      const runId = await seedRun(caseId);
      await seedHit({
        caseId,
        taskId,
        rule: "category_concentration",
        snapshotId: null,
        ruleConfig: frozen({ categoryConcentrationPct: 70 }),
      });
      const items = categories.map((category, index) =>
        makeItem(String(index + 1), category),
      );
      const { fetchFn } = routedFetch({ search: () => searchResponse(items) });

      await process(caseId, runId, fetchFn);

      expect((await runOf(runId))?.status).toBe(status);
    },
  );

  it.each([
    { name: "fails", scores: [0, 1, 0], status: "failed" },
    { name: "passes", scores: [3, 3, 3], status: "passed" },
  ])(
    "$name llm_low_relevance with the patrol provider",
    async ({ scores, status }) => {
      const connectorId = await createConnector();
      await createPatrolProvider();
      const taskId = await seedTask({ connectorId });
      const caseId = await seedCase();
      const runId = await seedRun(caseId);
      await seedHit({
        caseId,
        taskId,
        rule: "llm_low_relevance",
        snapshotId: null,
        ruleConfig: frozen({ zeroResults: false }, 10, 2),
      });
      const { fetchFn, calls } = routedFetch({
        search: () => searchResponse(manyItems(3)),
        chat: () => chatResponse(scores),
      });

      await process(caseId, runId, fetchFn);

      const run = await runOf(runId);
      expect(run?.status).toBe(status);
      expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
        method: "rule_replay",
        hits: [],
        llm: { threshold: 2 },
      });
      expect(
        calls.some((call) => call.url.startsWith("https://llm.example.com")),
      ).toBe(true);
    },
  );

  it("does not call the LLM when a deterministic rule already hit", async () => {
    const connectorId = await createConnector();
    await createPatrolProvider();
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      snapshotId: null,
      ruleConfig: frozen({ zeroResults: true }),
    });
    const { fetchFn, calls } = routedFetch({ search: () => searchResponse([]) });

    await process(caseId, runId, fetchFn);

    expect((await runOf(runId))?.status).toBe("failed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.startsWith("https://search.example.com")).toBe(true);
  });

  it("degrades instead of passing when a drifted zero_results rule is disabled", async () => {
    const connectorId = await createConnector();
    await createPatrolProvider(tenantId, "regression");
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: false }),
    });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId,
      items: [makeItem("1")],
    });
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      snapshotId: baseline,
      ruleConfig: null,
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse([]),
      chat: () => regressionChat(),
    });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run).toMatchObject({
      status: "passed",
      verdictMethod: "llm_diff",
    });
    expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
      method: "llm_diff",
      degraded: true,
      degradedReason: "unjudgeable_rules",
    });
  });

  it("degrades category_concentration when fewer than three items are categorized", async () => {
    const connectorId = await createConnector();
    await createPatrolProvider(tenantId, "regression");
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    await seedHit({
      caseId,
      taskId,
      rule: "category_concentration",
      snapshotId: null,
      ruleConfig: frozen({ categoryConcentrationPct: 70 }),
    });
    const candidate = [
      makeItem("1", "鞋类"),
      makeItem("2", "鞋类"),
      { ...makeItem("3"), category: null },
      { ...makeItem("4"), category: null },
    ];
    const { fetchFn } = routedFetch({
      search: () => searchResponse(candidate),
      chat: () => regressionChat(),
    });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run).toMatchObject({
      status: "passed",
      verdictMethod: "llm_diff",
    });
    expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
      degraded: true,
      degradedReason: "unjudgeable_rules",
    });
  });

  it("recaptures the degraded candidate with the baseline connector", async () => {
    const baselineConnector = await createConnector();
    const taskConnector = await createConnector();
    await createPatrolProvider(tenantId, "regression");
    const taskId = await seedTask({
      connectorId: taskConnector,
      ruleConfig: JSON.stringify({ zeroResults: false }),
    });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId: baselineConnector,
      items: [makeItem("1")],
    });
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      snapshotId: baseline,
      ruleConfig: null,
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse([]),
      chat: () => regressionChat(),
    });

    await process(caseId, runId, fetchFn);

    expect((await runOf(runId))?.verdictMethod).toBe("llm_diff");
    const regressionSnapshots = await db
      .select()
      .from(snapshots)
      .where(
        and(
          eq(snapshots.caseId, caseId),
          eq(snapshots.trigger, "regression"),
        ),
      );
    expect(
      regressionSnapshots.map((row) => row.connectorId).sort(),
    ).toEqual([baselineConnector, taskConnector].sort());
  });

  it("marks llm_low_relevance replay as error when the patrol provider is missing", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    await seedHit({
      caseId,
      taskId,
      rule: "llm_low_relevance",
      snapshotId: null,
      ruleConfig: frozen({ zeroResults: false }),
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse(manyItems(3)),
    });

    await process(caseId, runId, fetchFn);

    expect(await runOf(runId)).toMatchObject({
      status: "error",
      reason: "llm_not_configured",
    });
  });
});

describe("regression consumer llm diff", () => {
  it.each([
    { name: "passes", passed: true, status: "passed" },
    { name: "fails", passed: false, status: "failed" },
  ])(
    "$name a manual case from the before/after diff",
    async ({ passed, status }) => {
      const connectorId = await createConnector();
      await createPatrolProvider(tenantId, "regression");
      const caseId = await seedCase(
        "pending_regression",
        tenantId,
        "人工 badcase",
      );
      const runId = await seedRun(caseId);
      await seedSnapshot({
        caseId,
        connectorId,
        query: "人工 badcase",
        items: manyItems(3),
      });
      const { fetchFn, calls } = routedFetch({
        search: () => searchResponse(manyItems(4)),
        chat: () => regressionChat({ passed, confidence: 70 }),
      });

      await process(caseId, runId, fetchFn);

      const run = await runOf(runId);
      expect(run).toMatchObject({ status, verdictMethod: "llm_diff" });
      expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
        method: "llm_diff",
        passed,
        confidence: 70,
      });
      expect(
        calls.some((call) => call.url.startsWith("https://llm.example.com")),
      ).toBe(true);
      const [caseRow] = await db
        .select()
        .from(cases)
        .where(eq(cases.id, caseId));
      expect(caseRow?.status).toBe(
        passed ? "pending_regression" : "fixing",
      );
    },
  );

  it("marks llm_not_configured when the regression provider is missing", async () => {
    const connectorId = await createConnector();
    const caseId = await seedCase(
      "pending_regression",
      tenantId,
      "人工 badcase",
    );
    const runId = await seedRun(caseId);
    await seedSnapshot({
      caseId,
      connectorId,
      query: "人工 badcase",
      items: manyItems(3),
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse(manyItems(4)),
    });

    await process(caseId, runId, fetchFn);

    expect(await runOf(runId)).toMatchObject({
      status: "error",
      reason: "llm_not_configured",
    });
    const [caseRow] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(caseRow?.status).toBe("pending_regression");
  });

  it("marks llm_bad_response without moving the case", async () => {
    const connectorId = await createConnector();
    await createPatrolProvider(tenantId, "regression");
    const caseId = await seedCase(
      "pending_regression",
      tenantId,
      "人工 badcase",
    );
    const runId = await seedRun(caseId);
    await seedSnapshot({
      caseId,
      connectorId,
      query: "人工 badcase",
      items: manyItems(3),
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse(manyItems(4)),
      chat: () => chatContent('{"passed":"yes"}'),
    });

    await process(caseId, runId, fetchFn);

    expect(await runOf(runId)).toMatchObject({
      status: "error",
      reason: "llm_bad_response",
    });
    const [caseRow] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(caseRow?.status).toBe("pending_regression");
  });

  it("degrades an unjudgeable rule replay to llm_diff", async () => {
    const connectorId = await createConnector();
    await createPatrolProvider(tenantId, "regression");
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId,
      items: manyItems(3),
    });
    await seedHit({
      caseId,
      rule: "result_count_drop",
      snapshotId: baseline,
      ruleConfig: null,
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse(manyItems(3)),
      chat: () => regressionChat(),
    });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run).toMatchObject({
      status: "passed",
      verdictMethod: "llm_diff",
    });
    expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
      method: "llm_diff",
      passed: true,
      degraded: true,
      degradedReason: "missing_config",
    });
  });
});

describe("regression consumer error paths", () => {
  it("marks the run error when the case moved on", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase("closed");
    const runId = await seedRun(caseId);
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      ruleConfig: frozen({ zeroResults: true }),
    });
    const { fetchFn } = routedFetch({ search: () => searchResponse([]) });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run).toMatchObject({ status: "error", reason: "case_moved" });
    expect((await evidenceOf(caseId)).at(-1)).toMatchObject({
      type: "regression_error",
      runId,
      reason: "case_moved",
    });
  });

  it("marks no_baseline when an llm_diff case has no earlier snapshot", async () => {
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const { fetchFn } = routedFetch({ search: () => searchResponse([]) });

    await process(caseId, runId, fetchFn);

    expect(await runOf(runId)).toMatchObject({
      status: "error",
      reason: "no_baseline",
    });
  });

  it("marks no_connector when replay has no usable connector", async () => {
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    await seedHit({
      caseId,
      rule: "zero_results",
      ruleConfig: frozen({ zeroResults: true }),
    });
    const { fetchFn } = routedFetch({ search: () => searchResponse([]) });

    await process(caseId, runId, fetchFn);

    expect(await runOf(runId)).toMatchObject({
      status: "error",
      reason: "no_connector",
    });
  });

  it("marks capture_failed when the connector fetch throws", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({ connectorId });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId,
      items: [makeItem("1")],
    });
    await seedHit({
      caseId,
      taskId,
      rule: "zero_results",
      snapshotId: baseline,
      ruleConfig: frozen({ zeroResults: true }),
    });
    const { fetchFn } = routedFetch({
      search: () => {
        throw new Error("search down");
      },
    });

    await process(caseId, runId, fetchFn);

    expect(await runOf(runId)).toMatchObject({
      status: "error",
      reason: "capture_failed",
    });
  });

  it("uses the timeline snapshot for a legacy hit and flags config drift", async () => {
    const connectorId = await createConnector();
    const taskId = await seedTask({
      connectorId,
      ruleConfig: JSON.stringify({ zeroResults: true }),
    });
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const baseline = await seedSnapshot({
      caseId,
      connectorId,
      items: [makeItem("1")],
    });
    await seedHit({ caseId, taskId, rule: "zero_results" });
    await db.insert(caseEvents).values({
      id: crypto.randomUUID(),
      caseId,
      actorType: "system",
      actorId: null,
      kind: "evidence",
      payload: JSON.stringify({
        patrol: true,
        hits: [{ rule: "zero_results", detail: "old" }],
        snapshotId: baseline,
      }),
    });
    const { fetchFn } = routedFetch({
      search: () => searchResponse([makeItem("2")]),
    });

    await process(caseId, runId, fetchFn);

    const run = await runOf(runId);
    expect(run?.status).toBe("passed");
    expect(JSON.parse(run?.verdict ?? "null")).toMatchObject({
      baselineSnapshotId: baseline,
      configDrift: true,
    });
  });

  it("ignores messages for a foreign tenant", async () => {
    const caseId = await seedCase();
    const runId = await seedRun(caseId);
    const { fetchFn } = routedFetch({ search: () => searchResponse([]) });

    await process(caseId, runId, fetchFn, foreignTenantId);

    expect((await runOf(runId))?.status).toBe("running");
  });
});

describe("regression queue entry", () => {
  it("routes case-regression messages and acks unknown queues", async () => {
    const acked: string[] = [];
    const retried: string[] = [];
    const batch = (queue: string, bodies: unknown[]) =>
      ({
        queue,
        messages: bodies.map((body, index) => ({
          body,
          ack: () => acked.push(`${queue}-${index}`),
          retry: () => retried.push(`${queue}-${index}`),
        })),
      }) as unknown as MessageBatch;

    await handleQueue(
      batch("case-regression", [
        { caseId: "missing", tenantId, runId: "missing" },
      ]),
      testEnv,
      {} as ExecutionContext,
    );
    await handleQueue(
      batch("unknown-queue", [{ anything: true }]),
      testEnv,
      {} as ExecutionContext,
    );

    expect(acked).toEqual(["case-regression-0", "unknown-queue-0"]);
    expect(retried).toEqual([]);
  });
});
