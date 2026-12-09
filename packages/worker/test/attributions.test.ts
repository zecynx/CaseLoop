/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  dispatchAction,
  type ActionEnvironment,
  type Actor,
} from "@caseloop/core/actions/index";
import type { TrustRow } from "@caseloop/core/actions/trust";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  attributions,
  attributionRuns,
  auditLogs,
  caseEvents,
  cases,
  type AttributionCategory,
  type CaseStatus,
  type MembershipRole,
} from "@caseloop/core/db/schema";
import type { AttributionDto, CaseDto } from "@caseloop/core/domain/case-machine";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const actorTenant = "tenant-attributions-a";
const foreignTenant = "tenant-attributions-b";

function makeActor(
  tenantId: string,
  role: MembershipRole = "member",
  userId = "user-1",
): Actor {
  return {
    type: "user",
    userId,
    tenantId,
    role,
    authMethod: "session",
    scopes: ["*"],
  };
}

function run(
  actor: Actor,
  name: string,
  input: unknown,
  actionEnv: ActionEnvironment = {},
): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices(actionEnv), passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

function fakeAttributionQueue(
  sent: { caseId: string; tenantId: string }[],
  fail = false,
): NonNullable<Env["CASE_ATTRIBUTION"]> {
  return {
    send: async (body: { caseId: string; tenantId: string }) => {
      if (fail) throw new Error("queue unavailable");
      sent.push(body);
    },
  } as unknown as NonNullable<Env["CASE_ATTRIBUTION"]>;
}

async function createCase(
  actor: Actor,
  input: Record<string, unknown>,
): Promise<CaseDto> {
  return (await run(actor, "case.create", input)) as CaseDto;
}

async function getCase(actor: Actor, id: string): Promise<CaseDto> {
  return (await run(actor, "case.get", { id })) as CaseDto;
}

async function transition(
  actor: Actor,
  id: string,
  to: CaseStatus,
  actionEnv: ActionEnvironment = {},
): Promise<CaseDto> {
  return (await run(
    actor,
    "case.transition",
    { id, to },
    actionEnv,
  )) as CaseDto;
}

async function submitAttribution(
  actor: Actor,
  input: Record<string, unknown>,
): Promise<AttributionDto> {
  return (await run(actor, "case.submitAttribution", input)) as AttributionDto;
}

async function confirmAttribution(
  actor: Actor,
  caseId: string,
): Promise<CaseDto> {
  return (await run(actor, "case.confirmAttribution", {
    caseId,
  })) as CaseDto;
}

async function rejectAttribution(
  actor: Actor,
  caseId: string,
  reason = "归因不成立",
  actionEnv: ActionEnvironment = {},
): Promise<CaseDto> {
  return (await run(
    actor,
    "case.rejectAttribution",
    { caseId, reason },
    actionEnv,
  )) as CaseDto;
}

async function seedAttribution(input: {
  id: string;
  caseId: string;
  status?: "proposed" | "confirmed" | "rejected";
  category?: AttributionCategory;
  hypothesis?: string;
  confidence?: number | null;
  proposedBy?: "human" | "agent";
  createdAt?: Date;
}): Promise<void> {
  await db.insert(attributions).values({
    id: input.id,
    caseId: input.caseId,
    category: input.category ?? "召回",
    hypothesis: input.hypothesis ?? `hypothesis ${input.id}`,
    confidence: input.confidence ?? 60,
    evidence: null,
    status: input.status ?? "proposed",
    proposedBy: input.proposedBy ?? "agent",
    createdAt: input.createdAt ?? new Date(),
  });
}

async function seedRun(input: {
  id: string;
  tenantId?: string;
  caseId: string;
  status?: "running" | "completed" | "failed";
  llmError?: string | null;
  createdAt?: Date;
}): Promise<void> {
  await db.insert(attributionRuns).values({
    id: input.id,
    tenantId: input.tenantId ?? actorTenant,
    caseId: input.caseId,
    playbookId: "playbook-1",
    status: input.status ?? "completed",
    steps: null,
    llmError: input.llmError ?? null,
    attributionId: null,
    startedAt: input.createdAt ?? new Date(),
    finishedAt: input.createdAt ?? new Date(),
    createdAt: input.createdAt ?? new Date(),
  });
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(attributionRuns);
  await db.delete(caseEvents);
  await db.delete(attributions);
  await db.delete(cases);
});

describe("case.submitAttribution", () => {
  it("stores a human proposal and a timeline event without changing status", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "red shoes no results" });
    await transition(actor, created.id, "triaged");

    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "召回",
      hypothesis: "召回候选集缺失",
      confidence: 80,
      evidence: { snapshotId: "snap-1", items: ["a", "b"] },
    });
    expect(submitted).toMatchObject({
      caseId: created.id,
      category: "召回",
      hypothesis: "召回候选集缺失",
      confidence: 80,
      status: "proposed",
      proposedBy: "human",
    });
    // Arbitrary JSON evidence roundtrips unchanged.
    expect(submitted.evidence).toEqual({
      snapshotId: "snap-1",
      items: ["a", "b"],
    });

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("triaged");
    expect(detail.currentAttributionId).toBeNull();

    const event = detail.events?.filter((row) => row.kind === "attribution");
    expect(event).toHaveLength(1);
    expect(event?.[0]).toMatchObject({
      actorType: "user",
      actorId: "user-1",
      fromStatus: null,
      toStatus: null,
    });
    expect(event?.[0]?.payload).toEqual({
      attributionId: submitted.id,
      category: "召回",
      proposedBy: "human",
    });

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "case.submitAttribution"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity: "case",
      entityId: created.id,
    });
  });

  it("accepts a proposal on a closed case without changing status", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "closed but archived" });
    for (const to of [
      "triaged",
      "attributed",
      "fixing",
      "pending_regression",
      "closed",
    ] as const) {
      await transition(actor, created.id, to);
    }

    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "其他",
      hypothesis: "历史假设补充",
    });
    expect(submitted.status).toBe("proposed");

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("closed");
    expect(detail.pendingAttribution?.id).toBe(submitted.id);
  });

  it("validates category, hypothesis, confidence and tenant scope", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "validation" });

    await expect(
      run(actor, "case.submitAttribution", {
        caseId: created.id,
        category: "不存在的类目",
        hypothesis: "x",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    await expect(
      run(actor, "case.submitAttribution", {
        caseId: created.id,
        category: "召回",
        hypothesis: "",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    await expect(
      run(actor, "case.submitAttribution", {
        caseId: created.id,
        category: "召回",
        hypothesis: "x",
        confidence: 101,
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    await expect(
      run(actor, "case.submitAttribution", {
        caseId: created.id,
        category: "召回",
        hypothesis: "x",
        confidence: 1.5,
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    const foreign = makeActor(foreignTenant);
    await expect(
      run(foreign, "case.submitAttribution", {
        caseId: created.id,
        category: "召回",
        hypothesis: "x",
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    expect(await db.select().from(attributions)).toHaveLength(0);
  });
});

describe("case.confirmAttribution", () => {
  it("confirms the latest proposal and moves triaged → attributed", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "confirm latest" });
    await transition(actor, created.id, "triaged");

    const base = Math.floor(Date.now() / 1_000) * 1_000;
    await seedAttribution({
      id: "att-old",
      caseId: created.id,
      createdAt: new Date(base),
    });
    await seedAttribution({
      id: "att-new",
      caseId: created.id,
      status: "proposed",
      category: "排序",
      createdAt: new Date(base + 1_000),
    });

    const confirmed = await confirmAttribution(actor, created.id);
    expect(confirmed).toMatchObject({
      id: created.id,
      status: "attributed",
      currentAttributionId: "att-new",
      currentAttribution: { id: "att-new", status: "confirmed" },
    });

    const stored = await db
      .select()
      .from(attributions)
      .orderBy(attributions.id);
    expect(stored.map((row) => [row.id, row.status])).toEqual([
      ["att-new", "confirmed"],
      ["att-old", "proposed"],
    ]);

    const detail = await getCase(actor, created.id);
    const transitions = detail.events?.filter(
      (event) => event.kind === "transition",
    );
    expect(
      transitions?.map((event) => [event.fromStatus, event.toStatus]),
    ).toEqual([
      ["new", "triaged"],
      ["triaged", "attributed"],
    ]);
    const attributionEvents = detail.events?.filter(
      (event) => event.kind === "attribution",
    );
    expect(attributionEvents).toHaveLength(1);
    expect(attributionEvents?.[0]?.payload).toEqual({
      attributionId: "att-new",
      category: "排序",
      confirmedBy: "user-1",
    });
    // The confirmed proposal is no longer pending.
    expect(detail.pendingAttribution?.id).toBe("att-old");

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "case.confirmAttribution"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entity: "case", entityId: created.id });
  });

  it("returns 409 no_pending_attribution when triaged has no proposal", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "no proposal" });
    await transition(actor, created.id, "triaged");
    await seedAttribution({
      id: "att-rejected",
      caseId: created.id,
      status: "rejected",
    });

    await expect(
      confirmAttribution(actor, created.id),
    ).rejects.toMatchObject({ status: 409, code: "no_pending_attribution" });
  });

  it("returns 409 invalid_transition outside triaged", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "not triaged" });
    await seedAttribution({ id: "att-new", caseId: created.id });

    await expect(
      confirmAttribution(actor, created.id),
    ).rejects.toMatchObject({ status: 409, code: "invalid_transition" });
  });

  it("scopes the case lookup by tenant", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "tenant scoped" });
    await transition(actor, created.id, "triaged");

    const foreign = makeActor(foreignTenant);
    await expect(
      confirmAttribution(foreign, created.id),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      rejectAttribution(foreign, created.id),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});

describe("case.rejectAttribution", () => {
  it("rejects the latest pending proposal and keeps triaged status", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "reject pending" });
    await transition(actor, created.id, "triaged");

    const base = Math.floor(Date.now() / 1_000) * 1_000;
    await seedAttribution({
      id: "att-old",
      caseId: created.id,
      createdAt: new Date(base),
    });
    await seedAttribution({
      id: "att-new",
      caseId: created.id,
      category: "排序",
      createdAt: new Date(base + 1_000),
    });

    const rejected = await rejectAttribution(
      actor,
      created.id,
      "排序模型未变",
    );
    expect(rejected).toMatchObject({
      id: created.id,
      status: "triaged",
      currentAttributionId: null,
    });

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("triaged");
    // No status move means no transition event; only the setup new → triaged
    // transition remains alongside the rejection event.
    expect(
      detail.events
        ?.filter((event) => event.kind === "transition")
        .map((event) => [event.fromStatus, event.toStatus]),
    ).toEqual([["new", "triaged"]]);
    const rejection = detail.events?.find(
      (event) => event.kind === "attribution",
    );
    expect(rejection?.payload).toEqual({
      attributionId: "att-new",
      reason: "排序模型未变",
    });
    expect(detail.pendingAttribution?.id).toBe("att-old");

    const stored = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, "att-new"));
    expect(stored[0]?.status).toBe("rejected");

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "case.rejectAttribution"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entity: "case", entityId: created.id });
  });

  it("rejects the current attribution and moves attributed → triaged", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "reject confirmed" });
    await transition(actor, created.id, "triaged");
    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "分词",
      hypothesis: "分词粒度不一致",
    });
    await confirmAttribution(actor, created.id);

    const sent: { caseId: string; tenantId: string }[] = [];
    const rejected = await rejectAttribution(actor, created.id, "回滚后仍复现", {
      CASE_ATTRIBUTION: fakeAttributionQueue(sent),
    });
    expect(rejected).toMatchObject({
      id: created.id,
      status: "triaged",
      currentAttributionId: null,
    });

    const detail = await getCase(actor, created.id);
    const transitions = detail.events?.filter(
      (event) => event.kind === "transition",
    );
    expect(transitions?.map((event) => [event.fromStatus, event.toStatus])).toEqual([
      ["new", "triaged"],
      ["triaged", "attributed"],
      ["attributed", "triaged"],
    ]);
    const rejection = detail.events?.find(
      (event) =>
        event.kind === "attribution" &&
        (event.payload as { reason?: string }).reason === "回滚后仍复现",
    );
    expect(rejection?.payload).toEqual({
      attributionId: submitted.id,
      reason: "回滚后仍复现",
    });

    const [stored] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, submitted.id));
    expect(stored?.status).toBe("rejected");
    // Rejection never enqueues automatically: reruns are an explicit choice.
    expect(sent).toHaveLength(0);
  });

  it("returns 409 for invalid states and missing proposals", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "bad reject states" });

    // new is not a rejectable state even though new → triaged is legal.
    await expect(
      rejectAttribution(actor, created.id),
    ).rejects.toMatchObject({ status: 409, code: "invalid_transition" });

    await transition(actor, created.id, "triaged");
    await expect(
      rejectAttribution(actor, created.id),
    ).rejects.toMatchObject({ status: 409, code: "no_pending_attribution" });
  });

  it("requires a non-empty reason", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "reason required" });
    await transition(actor, created.id, "triaged");
    await seedAttribution({ id: "att-1", caseId: created.id });

    await expect(
      run(actor, "case.rejectAttribution", { caseId: created.id }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    await expect(
      run(actor, "case.rejectAttribution", {
        caseId: created.id,
        reason: "   ",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });
});

describe("attribution.run", () => {
  it("enqueues a triaged case and audits the trigger", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "run attribution" });
    await transition(actor, created.id, "triaged");

    const sent: { caseId: string; tenantId: string }[] = [];
    const result = await run(
      actor,
      "attribution.run",
      { caseId: created.id },
      { CASE_ATTRIBUTION: fakeAttributionQueue(sent) },
    );
    expect(result).toEqual({ enqueued: true });
    expect(sent).toEqual([
      { caseId: created.id, tenantId: actorTenant },
    ]);

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "attribution.run"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entity: "case", entityId: created.id });
  });

  it("rejects non-triaged cases with 400 invalid_params", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "not triaged run" });
    const sent: { caseId: string; tenantId: string }[] = [];

    await expect(
      run(
        actor,
        "attribution.run",
        { caseId: created.id },
        { CASE_ATTRIBUTION: fakeAttributionQueue(sent) },
      ),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    expect(sent).toHaveLength(0);

    const foreign = makeActor(foreignTenant);
    await expect(
      run(foreign, "attribution.run", { caseId: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("degrades to enqueued:false when the binding is missing or send fails", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "no queue" });
    await transition(actor, created.id, "triaged");

    expect(
      await run(actor, "attribution.run", { caseId: created.id }),
    ).toEqual({ enqueued: false });

    expect(
      await run(actor, "attribution.run", { caseId: created.id }, {
        CASE_ATTRIBUTION: fakeAttributionQueue([], true),
      }),
    ).toEqual({ enqueued: false });
  });
});

describe("attribution.list", () => {
  it("returns the case history newest first and stays tenant scoped", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "list attributions" });
    const foreign = makeActor(foreignTenant);
    const foreignCase = await createCase(foreign, { query: "foreign list" });

    const base = Math.floor(Date.now() / 1_000) * 1_000;
    await seedAttribution({
      id: "att-old",
      caseId: created.id,
      status: "rejected",
      createdAt: new Date(base),
    });
    await seedAttribution({
      id: "att-mid",
      caseId: created.id,
      status: "confirmed",
      createdAt: new Date(base + 1_000),
    });
    await seedAttribution({
      id: "att-new",
      caseId: created.id,
      createdAt: new Date(base + 2_000),
    });
    await seedAttribution({
      id: "att-foreign",
      caseId: foreignCase.id,
      createdAt: new Date(base + 3_000),
    });

    const viewer = makeActor(actorTenant, "viewer");
    const rows = (await run(viewer, "attribution.list", {
      caseId: created.id,
    })) as AttributionDto[];
    expect(rows.map((row) => row.id)).toEqual([
      "att-new",
      "att-mid",
      "att-old",
    ]);
    expect(rows[0]).toMatchObject({
      caseId: created.id,
      status: "proposed",
      proposedBy: "agent",
    });

    await expect(
      run(foreign, "attribution.list", { caseId: created.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(actor, "attribution.list", { caseId: "missing" }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "attribution.list"));
    expect(audit[0]).toMatchObject({ entity: "case", entityId: created.id });
  });
});

describe("case.get read model", () => {
  it("surfaces the latest proposed attribution and latest run summary", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "read model" });
    await transition(actor, created.id, "triaged");
    const confirmed = await submitAttribution(actor, {
      caseId: created.id,
      category: "召回",
      hypothesis: "当前归因",
    });
    await confirmAttribution(actor, created.id);

    const base = Math.floor(Date.now() / 1_000) * 1_000;
    await seedAttribution({
      id: "att-pending",
      caseId: created.id,
      category: "排序",
      createdAt: new Date(base + 2_000),
    });
    await seedRun({
      id: "run-old",
      caseId: created.id,
      status: "failed",
      llmError: "llm_call_failed",
      createdAt: new Date(base),
    });
    await seedRun({
      id: "run-new",
      caseId: created.id,
      status: "completed",
      createdAt: new Date(base + 1_000),
    });
    await seedRun({
      id: "run-foreign",
      tenantId: foreignTenant,
      caseId: created.id,
      status: "failed",
      llmError: "llm_bad_response",
      createdAt: new Date(base + 9_000),
    });

    const detail = await getCase(actor, created.id);
    expect(detail.currentAttribution?.id).toBe(confirmed.id);
    expect(detail.currentAttributionId).toBe(confirmed.id);
    expect(detail.pendingAttribution).toMatchObject({
      id: "att-pending",
      category: "排序",
      status: "proposed",
    });
    expect(detail.latestAttributionRun).toMatchObject({
      id: "run-new",
      status: "completed",
      llmError: null,
    });
    expect(detail.latestAttributionRun?.createdAt).toEqual(
      new Date(base + 1_000),
    );
  });

  it("omits pendingAttribution and latestAttributionRun when absent", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "empty read model" });

    const detail = await getCase(actor, created.id);
    expect(detail.pendingAttribution).toBeUndefined();
    expect(detail.latestAttributionRun).toBeUndefined();
  });
});

describe("case.transition triage hook", () => {
  it("enqueues attribution on new → triaged", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "new to triaged" });
    const sent: { caseId: string; tenantId: string }[] = [];

    const triaged = await transition(actor, created.id, "triaged", {
      CASE_ATTRIBUTION: fakeAttributionQueue(sent),
    });
    expect(triaged.status).toBe("triaged");
    expect(triaged.currentAttributionId).toBeNull();
    expect(sent).toEqual([
      { caseId: created.id, tenantId: actorTenant },
    ]);
  });

  it("clears currentAttributionId and re-enqueues on reopened → triaged", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "reopened regression" });
    await transition(actor, created.id, "triaged");
    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "数据",
      hypothesis: "商品数据缺失",
    });
    await confirmAttribution(actor, created.id);
    await transition(actor, created.id, "fixing");
    await transition(actor, created.id, "pending_regression");
    await transition(actor, created.id, "closed");
    await transition(actor, created.id, "reopened");

    const sent: { caseId: string; tenantId: string }[] = [];
    const triaged = await transition(actor, created.id, "triaged", {
      CASE_ATTRIBUTION: fakeAttributionQueue(sent),
    });
    expect(triaged).toMatchObject({
      status: "triaged",
      currentAttributionId: null,
    });
    expect(sent).toEqual([
      { caseId: created.id, tenantId: actorTenant },
    ]);

    const [stored] = await db
      .select()
      .from(cases)
      .where(eq(cases.id, created.id));
    expect(stored?.currentAttributionId).toBeNull();
    // The old attribution remains confirmed history, just not current.
    const [attribution] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, submitted.id));
    expect(attribution?.status).toBe("confirmed");
  });

  it("does not fail the transition when the binding is missing or send fails", async () => {
    const actor = makeActor(actorTenant);
    const first = await createCase(actor, { query: "no binding transition" });
    expect((await transition(actor, first.id, "triaged")).status).toBe(
      "triaged",
    );

    const second = await createCase(actor, { query: "failing queue" });
    const triaged = await transition(actor, second.id, "triaged", {
      CASE_ATTRIBUTION: fakeAttributionQueue([], true),
    });
    expect(triaged.status).toBe("triaged");
  });
});

describe("attribution action trust defaults", () => {
  it("registers submit/run/list as auto and confirm/reject as confirm", async () => {
    const admin = makeActor(actorTenant, "tenant_admin");
    const { rows } = (await run(admin, "trust.list", {})) as {
      rows: TrustRow[];
    };
    const expected: [string, "auto" | "confirm"][] = [
      ["case.submitAttribution", "auto"],
      ["case.confirmAttribution", "confirm"],
      ["case.rejectAttribution", "confirm"],
      ["attribution.run", "auto"],
      ["attribution.list", "auto"],
    ];
    for (const [name, trustDefault] of expected) {
      expect(rows.find((row) => row.action === name)).toEqual({
        action: name,
        trustDefault,
        trust: trustDefault,
        overridden: false,
      });
    }
  });
});
