/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "../src/actions";
import { createDb } from "../src/db/client";
import {
  attributions,
  auditLogs,
  caseEvents,
  cases,
  type CaseStatus,
  type MembershipRole,
} from "../src/db/schema";
import type { AttributionDto, CaseDto } from "../src/domain/case-machine";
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
  return { type: "user", userId, tenantId, role, authMethod: "session", scopes: ["*"] };
}

function run(actor: Actor, name: string, input: unknown): Promise<unknown> {
  return dispatchAction({ db, kv: testEnv.SESSIONS }, actor, name, input);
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
): Promise<CaseDto> {
  return (await run(actor, "case.transition", { id, to })) as CaseDto;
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
  attributionId: string,
): Promise<CaseDto> {
  return (await run(actor, "case.confirmAttribution", {
    caseId,
    attributionId,
  })) as CaseDto;
}

async function rejectAttribution(
  actor: Actor,
  caseId: string,
  attributionId: string,
  reason?: string,
): Promise<CaseDto> {
  return (await run(actor, "case.rejectAttribution", {
    caseId,
    attributionId,
    reason,
  })) as CaseDto;
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(auditLogs);
  await db.delete(caseEvents);
  await db.delete(attributions);
  await db.delete(cases);
});

describe("attribution actions", () => {
  it("submit → confirm moves case to attributed and pins current pointer", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "red shoes no results" });
    await transition(actor, created.id, "triaged");

    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "召回",
      hypothesis: "召回候选集缺失",
      confidence: 80,
      evidence: [{ snapshot: "snap-1" }],
    });
    expect(submitted).toMatchObject({
      caseId: created.id,
      category: "召回",
      hypothesis: "召回候选集缺失",
      confidence: 80,
      status: "proposed",
      proposedBy: "human",
    });
    expect(submitted.evidence).toEqual([{ snapshot: "snap-1" }]);

    const confirmed = await confirmAttribution(
      actor,
      created.id,
      submitted.id,
    );
    expect(confirmed).toMatchObject({
      id: created.id,
      status: "attributed",
      currentAttributionId: submitted.id,
      currentAttribution: { id: submitted.id, status: "confirmed" },
    });

    const [stored] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, submitted.id));
    expect(stored.status).toBe("confirmed");

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("attributed");
    expect(detail.currentAttribution?.id).toBe(submitted.id);
    expect(detail.events?.some((event) => event.kind === "attribution")).toBe(
      true,
    );
  });

  it("reject returns case to triaged and records reason in timeline", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "ranking regression" });
    await transition(actor, created.id, "triaged");

    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "排序",
      hypothesis: "排序权重漂移",
    });
    await confirmAttribution(actor, created.id, submitted.id);

    const rejected = await rejectAttribution(
      actor,
      created.id,
      submitted.id,
      "排序模型已回滚，归因不成立",
    );
    expect(rejected).toMatchObject({
      id: created.id,
      status: "triaged",
      currentAttributionId: null,
    });

    const [stored] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, submitted.id));
    expect(stored.status).toBe("rejected");

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("triaged");
    expect(detail.currentAttributionId).toBeNull();
    expect(detail.currentAttribution).toBeUndefined();
    const rejection = detail.events?.find(
      (event) =>
        event.kind === "attribution" &&
        (event.payload as { action?: string }).action === "rejected",
    );
    expect(rejection?.payload).toMatchObject({
      reason: "排序模型已回滚，归因不成立",
    });
  });

  it("reject on a triaged case without confirming is a valid no-op transition", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "triage disagreement" });
    await transition(actor, created.id, "triaged");

    const submitted = await submitAttribution(actor, {
      caseId: created.id,
      category: "同义词",
      hypothesis: "同义词扩展缺失",
    });

    const rejected = await rejectAttribution(
      actor,
      created.id,
      submitted.id,
      "不是同义词问题",
    );
    expect(rejected).toMatchObject({
      id: created.id,
      status: "triaged",
      currentAttributionId: null,
    });

    const [stored] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, submitted.id));
    expect(stored.status).toBe("rejected");

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("triaged");
    expect(detail.currentAttributionId).toBeNull();
    expect(detail.currentAttribution).toBeUndefined();
    const rejection = detail.events?.find(
      (event) =>
        event.kind === "attribution" &&
        (event.payload as { action?: string }).action === "rejected",
    );
    expect(rejection).toMatchObject({
      fromStatus: "triaged",
      toStatus: "triaged",
    });
    expect(rejection?.payload).toMatchObject({ reason: "不是同义词问题" });
  });

  it("rejecting a non-pinned proposal leaves the attributed case untouched", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "competing proposals" });
    await transition(actor, created.id, "triaged");

    const pinned = await submitAttribution(actor, {
      caseId: created.id,
      category: "召回",
      hypothesis: "召回候选集缺失",
    });
    const competing = await submitAttribution(actor, {
      caseId: created.id,
      category: "排序",
      hypothesis: "排序权重漂移",
    });
    await confirmAttribution(actor, created.id, pinned.id);

    const rejected = await rejectAttribution(
      actor,
      created.id,
      competing.id,
      "竞争性假设不成立",
    );
    expect(rejected).toMatchObject({
      id: created.id,
      status: "attributed",
      currentAttributionId: pinned.id,
    });

    const [stored] = await db
      .select()
      .from(attributions)
      .where(eq(attributions.id, competing.id));
    expect(stored.status).toBe("rejected");

    const detail = await getCase(actor, created.id);
    expect(detail.status).toBe("attributed");
    expect(detail.currentAttributionId).toBe(pinned.id);
    expect(detail.currentAttribution).toMatchObject({
      id: pinned.id,
      status: "confirmed",
    });
    const rejection = detail.events?.find(
      (event) =>
        event.kind === "attribution" &&
        (event.payload as { action?: string }).action === "rejected",
    );
    expect(rejection).toMatchObject({
      fromStatus: "attributed",
      toStatus: "attributed",
    });
  });

  it("submit on fixing case → 409 invalid_state", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "already being fixed" });
    for (const to of ["triaged", "attributed", "fixing"] as const) {
      await transition(actor, created.id, to);
    }

    await expect(
      submitAttribution(actor, {
        caseId: created.id,
        category: "其他",
        hypothesis: "late attribution",
      }),
    ).rejects.toMatchObject({ status: 409, code: "invalid_state" });

    expect(await db.select().from(attributions)).toHaveLength(0);
  });

  it("confirm of another case's attribution → 404 not_found", async () => {
    const actor = makeActor(actorTenant);
    const owner = await createCase(actor, { query: "owner case" });
    const other = await createCase(actor, { query: "other case" });
    await transition(actor, owner.id, "triaged");
    await transition(actor, other.id, "triaged");

    const submitted = await submitAttribution(actor, {
      caseId: owner.id,
      category: "分词",
      hypothesis: "分词粒度不一致",
    });

    await expect(
      confirmAttribution(actor, other.id, submitted.id),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    // Cross-tenant cases are also unseen.
    const foreign = makeActor(foreignTenant);
    const foreignCase = await createCase(foreign, { query: "foreign case" });
    await expect(
      confirmAttribution(foreign, foreignCase.id, submitted.id),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});
