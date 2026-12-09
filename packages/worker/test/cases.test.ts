/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  caseEvents,
  cases,
  type CaseStatus,
  type MembershipRole,
} from "@caseloop/core/db/schema";
import type { CaseDto } from "@caseloop/core/domain/case-machine";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const actorTenant = "tenant-cases-a";
const foreignTenant = "tenant-cases-b";

interface CaseListDto {
  rows: CaseDto[];
  nextCursor?: string;
}

function makeActor(
  tenantId: string,
  role: MembershipRole = "member",
  userId = "user-1",
): Actor {
  return { type: "user", userId, tenantId, role, authMethod: "session", scopes: ["*"] };
}

function run(actor: Actor, name: string, input: unknown): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices(testEnv), passwords: passwordHasher },
    actor,
    name,
    input,
  );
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

async function listCases(
  actor: Actor,
  input: Record<string, unknown>,
): Promise<CaseListDto> {
  return (await run(actor, "case.list", input)) as CaseListDto;
}

async function transition(
  actor: Actor,
  id: string,
  to: CaseStatus,
): Promise<CaseDto> {
  return (await run(actor, "case.transition", { id, to })) as CaseDto;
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
  await db.delete(cases);
});

describe("case actions", () => {
  it("create then dedupe on same open query", async () => {
    const actor = makeActor(actorTenant);

    const first = await createCase(actor, {
      query: "refund policy",
      title: "Refund",
    });
    expect(first).toMatchObject({
      status: "new",
      severity: "medium",
      source: "manual",
      recurrenceCount: 0,
    });
    expect(first.deduped).toBeUndefined();

    // Same tenant + same query + open case → the existing case is returned.
    const second = await createCase(actor, {
      query: "refund policy",
      title: "Different title is ignored",
    });
    expect(second.id).toBe(first.id);
    expect(second.deduped).toBe(true);

    expect(await db.select().from(cases)).toHaveLength(1);
    const events = await db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.caseId, first.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "evidence",
      actorType: "user",
      actorId: "user-1",
    });

    // A closed case is not a dedupe target: a fresh case is created.
    await db
      .update(cases)
      .set({ status: "closed", updatedAt: new Date() })
      .where(eq(cases.id, first.id));
    const third = await createCase(actor, { query: "refund policy" });
    expect(third.id).not.toBe(first.id);
    expect(third.deduped).toBeUndefined();
    expect(await db.select().from(cases)).toHaveLength(2);
  });

  it("transition validates map: new→closed is 409 invalid_transition", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "invalid jump" });

    await expect(
      run(actor, "case.transition", { id: created.id, to: "closed" }),
    ).rejects.toMatchObject({ status: 409, code: "invalid_transition" });

    const after = await getCase(actor, created.id);
    expect(after.status).toBe("new");
    expect(after.events).toHaveLength(0);
    expect(after.latestRegressionRun).toBeUndefined();
  });

  it("closed → reopened → triaged path works; reopened from non-closed is 409", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "flaky ranking" });
    const fresh = await createCase(actor, { query: "still new" });

    await expect(
      run(actor, "case.transition", { id: fresh.id, to: "reopened" }),
    ).rejects.toMatchObject({ status: 409, code: "invalid_transition" });

    for (const to of [
      "triaged",
      "attributed",
      "fixing",
      "pending_regression",
      "closed",
    ] as const) {
      const step = await transition(actor, created.id, to);
      expect(step.status).toBe(to);
    }

    const reopened = await transition(actor, created.id, "reopened");
    expect(reopened.status).toBe("reopened");

    // "reopened" is still open, so a matching create dedupes onto it.
    const deduped = await createCase(actor, { query: "flaky ranking" });
    expect(deduped).toMatchObject({ id: created.id, deduped: true });

    const triaged = await transition(actor, created.id, "triaged");
    expect(triaged.status).toBe("triaged");
  });

  it("closed → reopened increments recurrenceCount", async () => {
    const actor = makeActor(actorTenant);
    const created = await createCase(actor, { query: "recurring bug" });

    const closePath = [
      "triaged",
      "attributed",
      "fixing",
      "pending_regression",
      "closed",
    ] as const;
    for (const to of closePath) {
      await transition(actor, created.id, to);
    }
    expect((await getCase(actor, created.id)).recurrenceCount).toBe(0);

    const reopened = await transition(actor, created.id, "reopened");
    expect(reopened.recurrenceCount).toBe(1);
    expect((await getCase(actor, created.id)).recurrenceCount).toBe(1);

    // A second closed → reopened cycle accumulates.
    for (const to of [
      "triaged",
      "attributed",
      "fixing",
      "pending_regression",
      "closed",
    ] as const) {
      await transition(actor, created.id, to);
    }
    const reopenedAgain = await transition(actor, created.id, "reopened");
    expect(reopenedAgain.recurrenceCount).toBe(2);
    expect((await getCase(actor, created.id)).recurrenceCount).toBe(2);
  });

  it("every transition writes a timeline event with actor", async () => {
    const actor = makeActor(actorTenant, "member", "actor-42");
    const created = await createCase(actor, { query: "timeline query" });

    await transition(actor, created.id, "triaged");
    await transition(actor, created.id, "attributed");

    const detail = await getCase(actor, created.id);
    expect(detail.events).toHaveLength(2);
    expect(
      detail.events?.map((event) => [
        event.kind,
        event.fromStatus,
        event.toStatus,
        event.actorType,
        event.actorId,
      ]),
    ).toEqual([
      ["transition", "new", "triaged", "user", "actor-42"],
      ["transition", "triaged", "attributed", "user", "actor-42"],
    ]);
  });

  it("list paginates and filters by status; cross-tenant get → 404", async () => {
    const actor = makeActor(actorTenant);
    const created: CaseDto[] = [];
    for (let index = 0; index < 51; index += 1) {
      created.push(await createCase(actor, { query: `query ${index}` }));
    }

    const foreign = makeActor(foreignTenant);
    const foreignCase = await createCase(foreign, { query: "foreign query" });

    const page1 = await listCases(actor, {});
    expect(page1.rows).toHaveLength(50);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.rows.some((row) => row.id === foreignCase.id)).toBe(false);

    const page2 = await listCases(actor, { cursor: page1.nextCursor });
    expect(page2.rows).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();

    const ids = new Set(
      [...page1.rows, ...page2.rows].map((row) => row.id),
    );
    expect(ids.size).toBe(51);
    expect(ids.has(foreignCase.id)).toBe(false);

    await transition(actor, created[0].id, "triaged");
    const triaged = await listCases(actor, { status: "triaged" });
    expect(triaged.rows.map((row) => row.id)).toEqual([created[0].id]);
    expect(triaged.nextCursor).toBeUndefined();

    await expect(
      run(foreign, "case.get", { id: created[0].id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    const own = await getCase(actor, created[0].id);
    expect(own).toMatchObject({ id: created[0].id, status: "triaged" });
  });
});
