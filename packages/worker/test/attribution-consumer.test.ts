/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { processAttributionMessage } from "@caseloop/core/attribution/consumer";
import { createDb } from "../src/adapters/cloudflare/db";
import type { DrizzleDb, Database } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  attributions,
  attributionRuns,
  auditLogs,
  caseEvents,
  cases,
  llmProviders,
  playbooks,
  snapshots,
} from "@caseloop/core/db/schema";
import type { PlaybookStep } from "@caseloop/core/domain/playbook";
import { handleQueue } from "../src/queue";
import type { AttributionQueueMessage, Env } from "../src/env";

const HEX_KEY = "0123456789abcdef".repeat(4);
const tenantId = "tenant-attribution-consumer";
const foreignTenantId = "tenant-attribution-consumer-foreign";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const agentEnv: Env = { ...testEnv, CREDENTIAL_KEY: HEX_KEY };

function makeActor(tenant = tenantId): Actor {
  return {
    type: "user",
    userId: "user-attribution-consumer",
    tenantId: tenant,
    role: "tenant_admin",
    authMethod: "session",
    scopes: ["*"],
  };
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

function proposal(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    category: "分词",
    confidence: 82,
    hypothesis: "查询词分词过细，导致召回结果数量骤降。",
    evidenceRefs: ["latest_snapshot", "query_features"],
    ...overrides,
  });
}

function stubFetch(
  impl: (url: string, init: RequestInit) => Promise<Response> | Response,
): { fetchFn: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    return impl(url, init ?? {});
  }) as typeof fetch;
  return { fetchFn, urls };
}

async function createLlmProvider(purpose = "attribution"): Promise<void> {
  await dispatchAction(
    {
      db,
      services: actionServices({ CREDENTIAL_KEY: HEX_KEY }),
      passwords: passwordHasher,
    },
    makeActor(),
    "llmProvider.create",
    {
      name: "Attribution LLM",
      purpose,
      type: "openai_compat",
      baseUrl: "https://llm.example.com/v1",
      model: "test-model",
      apiKey: "sk-test-key",
    },
  );
}

async function insertCase(
  overrides: Partial<typeof cases.$inferInsert> = {},
): Promise<string> {
  const id = overrides.id ?? `case-${crypto.randomUUID()}`;
  const now = new Date();
  await db.insert(cases).values({
    id,
    tenantId,
    query: "蓝牙耳机",
    description: "结果数量骤降",
    source: "manual",
    status: "triaged",
    severity: "high",
    recurrenceCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
  return id;
}

async function insertSnapshot(caseId: string): Promise<void> {
  const items = [
    { item_id: "a", title: "蓝牙耳机 A", category: "耳机" },
    { item_id: "b", title: "蓝牙耳机 B", category: "耳机" },
  ].map((item, index) => ({
    ...item,
    imageUrl: null,
    price: null,
    attrs: null,
    rank: index + 1,
  }));
  await db.insert(snapshots).values({
    id: `snap-${crypto.randomUUID()}`,
    tenantId,
    caseId,
    connectorId: "conn-1",
    query: "蓝牙耳机",
    items: JSON.stringify(items),
    rawJson: null,
    truncated: false,
    diffSummary: null,
    trigger: "enrichment",
    createdAt: new Date(Date.now() - 60_000),
  });
}

async function insertPlaybook(
  steps: PlaybookStep[],
  tenant = tenantId,
): Promise<string> {
  const id = `playbook-${crypto.randomUUID()}`;
  const now = new Date();
  await db.insert(playbooks).values({
    id,
    tenantId: tenant,
    name: "测试 playbook",
    steps: JSON.stringify(steps),
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

const NO_EVIDENCE_STEPS: PlaybookStep[] = [
  { type: "latest_snapshot", enabled: false },
  { type: "snapshot_diff", enabled: false },
  { type: "query_features", enabled: false },
  { type: "case_history", enabled: false },
  { type: "llm_hypothesis", enabled: true },
];

async function deps(fetchFn: typeof fetch, overrideDb: DrizzleDb = db) {
  return {
    db: overrideDb as unknown as Database,
    services: actionServices(agentEnv),
    fetchFn,
  };
}

async function runsOf(caseId: string) {
  return db
    .select()
    .from(attributionRuns)
    .where(eq(attributionRuns.caseId, caseId));
}

async function eventsOf(caseId: string) {
  return db
    .select()
    .from(caseEvents)
    .where(eq(caseEvents.caseId, caseId))
    .orderBy(caseEvents.createdAt);
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(attributions);
  await db.delete(attributionRuns);
  await db.delete(caseEvents);
  await db.delete(snapshots);
  await db.delete(playbooks);
  await db.delete(llmProviders);
  await db.delete(cases);
});

describe("attribution consumer", () => {
  it("runs the playbook, stores a proposal, and writes the timeline and audit", async () => {
    const caseId = await insertCase();
    await insertSnapshot(caseId);
    await createLlmProvider();

    const { fetchFn, urls } = stubFetch((url) => {
      expect(url).toBe("https://llm.example.com/v1/chat/completions");
      return chatResponse(proposal());
    });

    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(urls).toHaveLength(1);

    const [run] = await runsOf(caseId);
    expect(run?.status).toBe("completed");
    expect(run?.llmError).toBeNull();
    expect(run?.attributionId).toEqual(expect.any(String));
    expect(run?.finishedAt).toBeInstanceOf(Date);
    const runSteps = JSON.parse(run?.steps ?? "null") as Array<{
      type: string;
      status: string;
    }>;
    expect(runSteps.map((step) => [step.type, step.status])).toEqual([
      ["latest_snapshot", "completed"],
      ["snapshot_diff", "skipped"],
      ["query_features", "completed"],
      ["case_history", "skipped"],
    ]);

    const rows = await db
      .select()
      .from(attributions)
      .where(eq(attributions.caseId, caseId));
    expect(rows).toHaveLength(1);
    const [attribution] = rows;
    expect(attribution).toMatchObject({
      caseId,
      category: "分词",
      hypothesis: "查询词分词过细，导致召回结果数量骤降。",
      confidence: 82,
      status: "proposed",
      proposedBy: "agent",
    });
    expect(attribution?.id).toBe(run?.attributionId);

    const evidence = JSON.parse(attribution?.evidence ?? "null") as {
      refs: string[];
      steps: Array<{ step: string; evidence: unknown }>;
    };
    expect(evidence.refs).toEqual(["latest_snapshot", "query_features"]);
    expect(evidence.steps.map((step) => step.step)).toEqual([
      "latest_snapshot",
      "query_features",
    ]);
    expect(evidence.steps[0]?.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectorId: "conn-1", query: "蓝牙耳机" }),
      ]),
    );

    const events = await eventsOf(caseId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "attribution",
      actorType: "system",
      actorId: null,
    });
    expect(JSON.parse(events[0]?.payload ?? "null")).toEqual({
      attributionId: attribution?.id,
      category: "分词",
      confidence: 82,
      runId: run?.id,
    });

    const audits = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "attribution.run"));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenantId,
      userId: null,
      action: "attribution.run",
      entity: "case",
      entityId: caseId,
    });
    expect(JSON.parse(audits[0]?.detail ?? "null")).toEqual({
      attributionId: attribution?.id,
      runId: run?.id,
      category: "分词",
    });

    // The consumer never moves the case out of triaged.
    const [caseRow] = await db.select().from(cases).where(eq(cases.id, caseId));
    expect(caseRow?.status).toBe("triaged");
  });

  it("acks a non-triaged case without writing a run or calling the LLM", async () => {
    const caseId = await insertCase({ status: "attributed" });
    await createLlmProvider();

    let llmCalls = 0;
    const { fetchFn } = stubFetch(() => {
      llmCalls += 1;
      return chatResponse(proposal());
    });

    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(llmCalls).toBe(0);
    expect(await runsOf(caseId)).toHaveLength(0);
    expect(
      await db.select().from(attributions).where(eq(attributions.caseId, caseId)),
    ).toHaveLength(0);
    expect(await eventsOf(caseId)).toHaveLength(0);
  });

  it("warns and acks when the case does not exist for the tenant", async () => {
    const caseId = await insertCase({ tenantId: foreignTenantId });

    const { fetchFn, urls } = stubFetch(() => chatResponse(proposal()));
    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(urls).toHaveLength(0);
    expect(await db.select().from(attributionRuns)).toHaveLength(0);
    expect(await db.select().from(attributions)).toHaveLength(0);
  });

  it("fails the run without calling the LLM when every evidence step is skipped", async () => {
    const caseId = await insertCase();
    const playbookId = await insertPlaybook(NO_EVIDENCE_STEPS);
    await createLlmProvider();

    let llmCalls = 0;
    const { fetchFn } = stubFetch(() => {
      llmCalls += 1;
      return chatResponse(proposal());
    });

    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(llmCalls).toBe(0);
    expect(await db.select().from(attributions)).toHaveLength(0);

    const [run] = await runsOf(caseId);
    expect(run?.playbookId).toBe(playbookId);
    expect(run?.status).toBe("failed");
    expect(run?.llmError).toBeNull();
    expect(run?.attributionId).toBeNull();
    expect(JSON.parse(run?.steps ?? "null")).toEqual([]);

    const events = await eventsOf(caseId);
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe("evidence");
    expect(JSON.parse(events[0]?.payload ?? "null")).toMatchObject({
      type: "attribution_failed",
      runId: run?.id,
    });
    expect(
      (JSON.parse(events[0]?.payload ?? "null") as { reason: unknown }).reason,
    ).toEqual(expect.any(String));
  });

  it("fails the run with llm_not_configured when the attribution provider is missing", async () => {
    const caseId = await insertCase();
    // Another purpose must not satisfy the attribution lookup.
    await createLlmProvider("patrol");

    const { fetchFn, urls } = stubFetch(() => chatResponse(proposal()));
    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(urls).toHaveLength(0);
    expect(await db.select().from(attributions)).toHaveLength(0);

    const [run] = await runsOf(caseId);
    expect(run?.status).toBe("failed");
    expect(run?.llmError).toBe("llm_not_configured");

    const events = await eventsOf(caseId);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.payload ?? "null")).toMatchObject({
      type: "attribution_failed",
      llmError: "llm_not_configured",
      runId: run?.id,
    });
  });

  it("fails the run with llm_bad_response and stores no attribution", async () => {
    const caseId = await insertCase();
    await createLlmProvider();

    const { fetchFn } = stubFetch(() =>
      chatResponse(proposal({ category: "不存在的类目" })),
    );
    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(await db.select().from(attributions)).toHaveLength(0);

    const [run] = await runsOf(caseId);
    expect(run?.status).toBe("failed");
    expect(run?.llmError).toBe("llm_bad_response");
    expect(run?.attributionId).toBeNull();

    const events = await eventsOf(caseId);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.payload ?? "null")).toMatchObject({
      type: "attribution_failed",
      llmError: "llm_bad_response",
      runId: run?.id,
    });
  });

  it("keeps a completed run when a late write fails and rethrows", async () => {
    const caseId = await insertCase();
    await createLlmProvider();

    // Fail only the timeline insert, which happens after the run was marked
    // completed. The catch must not downgrade that completed run to failed.
    const flakyDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "insert") {
          const insert = target.insert.bind(target);
          return (table: unknown) => {
            if (table === caseEvents) throw new Error("boom");
            return insert(table as never);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as DrizzleDb;

    const { fetchFn } = stubFetch(() => chatResponse(proposal()));

    await expect(
      processAttributionMessage(await deps(fetchFn, flakyDb), {
        caseId,
        tenantId,
      }),
    ).rejects.toThrow("boom");

    const [run] = await runsOf(caseId);
    expect(run?.status).toBe("completed");
    expect(run?.finishedAt).toBeInstanceOf(Date);

    // The proposal is live and linked; a retry can produce a duplicate
    // attribution, which remains accepted at-least-once semantics. The guard
    // only fixes the run being mislabeled as failed.
    const [attribution] = await db.select().from(attributions);
    expect(attribution?.id).toBe(run?.attributionId);
    expect(attribution?.status).toBe("proposed");
  });

  it("is tenant scoped for a case with a foreign tenant", async () => {
    const caseId = await insertCase({ tenantId: foreignTenantId });
    await createLlmProvider();
    await insertPlaybook(
      [{ type: "llm_hypothesis", enabled: true }],
      foreignTenantId,
    );

    const { fetchFn, urls } = stubFetch(() => chatResponse(proposal()));
    await processAttributionMessage(await deps(fetchFn), {
      caseId,
      tenantId,
    });

    expect(urls).toHaveLength(0);
    expect(await db.select().from(attributionRuns)).toHaveLength(0);
    expect(await db.select().from(attributions)).toHaveLength(0);
    const [caseRow] = await db
      .select()
      .from(cases)
      .where(and(eq(cases.id, caseId), eq(cases.tenantId, foreignTenantId)));
    expect(caseRow?.status).toBe("triaged");
  });
});

describe("handleQueue attribution routing", () => {
  function batchOf(
    queue: string,
    bodies: unknown[],
    acked: unknown[],
    retried: unknown[],
  ): MessageBatch {
    return {
      queue,
      messages: bodies.map((body, index) => ({
        id: `msg-${index}`,
        timestamp: new Date(),
        attempts: 1,
        body,
        ack() {
          acked.push(body);
        },
        retry() {
          retried.push(body);
        },
      })),
      ackAll() {},
      retryAll() {},
    } as unknown as MessageBatch;
  }

  it("dispatches case-attribution messages and acks business failures", async () => {
    const caseId = await insertCase();
    const body: AttributionQueueMessage = { caseId, tenantId };

    const acked: unknown[] = [];
    const retried: unknown[] = [];

    await handleQueue(
      batchOf("case-attribution", [body], acked, retried),
      agentEnv,
      {} as ExecutionContext,
    );

    expect(acked).toEqual([body]);
    expect(retried).toHaveLength(0);
    const [run] = await runsOf(caseId);
    expect(run?.status).toBe("failed");
    expect(run?.llmError).toBe("llm_not_configured");
  });

  it("retries a message that throws unexpectedly", async () => {
    const acked: unknown[] = [];
    const retried: unknown[] = [];
    const body = null;

    await handleQueue(
      batchOf("case-attribution", [body], acked, retried),
      agentEnv,
      {} as ExecutionContext,
    );

    expect(acked).toHaveLength(0);
    expect(retried).toEqual([body]);
  });

  it("acks every message on an unknown queue without touching attribution", async () => {
    const caseId = await insertCase();
    const body: AttributionQueueMessage = { caseId, tenantId };

    const acked: unknown[] = [];
    const retried: unknown[] = [];

    await handleQueue(
      batchOf("case-unknown", [body], acked, retried),
      agentEnv,
      {} as ExecutionContext,
    );

    expect(acked).toEqual([body]);
    expect(retried).toHaveLength(0);
    expect(await db.select().from(attributionRuns)).toHaveLength(0);
  });
});
