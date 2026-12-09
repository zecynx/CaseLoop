/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import {
  attributions,
  auditLogs,
  cases,
  caseEvents,
  regressionRuns,
  type CaseStatus,
  type MembershipRole,
} from "@caseloop/core/db/schema";
import type { CaseDto } from "@caseloop/core/domain/case-machine";
import type { RegressionQueueMessage } from "../src/env";
import type { ActionServices, JobQueue } from "@caseloop/core/runtime/services";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const tenantId = "tenant-regression-actions";
const foreignTenantId = "tenant-regression-actions-foreign";

function makeActor(
  tenant = tenantId,
  role: MembershipRole = "member",
  userId = "user-regression",
): Actor {
  return {
    type: "user",
    userId,
    tenantId: tenant,
    role,
    authMethod: "session",
    scopes: ["*"],
  };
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

function dispatch(
  actor: Actor,
  name: string,
  input: unknown,
  services: ActionServices = {},
): Promise<unknown> {
  return dispatchAction(
    { db, services, passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

async function createCase(
  actor = makeActor(),
  query = "蓝牙耳机 延迟",
): Promise<CaseDto> {
  return (await dispatch(actor, "case.create", { query })) as CaseDto;
}

async function transition(
  actor: Actor,
  id: string,
  to: CaseStatus,
  services: ActionServices = {},
): Promise<CaseDto> {
  return (await dispatch(
    actor,
    "case.transition",
    { id, to },
    services,
  )) as CaseDto;
}

async function moveToPending(
  actor: Actor,
  id: string,
  services: ActionServices = {},
): Promise<CaseDto> {
  for (const to of ["triaged", "attributed", "fixing"] as const) {
    await transition(actor, id, to, services);
  }
  return transition(actor, id, "pending_regression", services);
}

async function runsOf(caseId: string) {
  return db
    .select()
    .from(regressionRuns)
    .where(eq(regressionRuns.caseId, caseId));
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
  await db.delete(attributions);
  await db.delete(cases);
});

describe("regression actions", () => {
  it("creates a run and enqueues it when entering pending_regression", async () => {
    const actor = makeActor();
    const queue = fakeQueue();
    const created = await createCase(actor);

    const pending = await moveToPending(actor, created.id, {
      regressionQueue: queue,
    });

    expect(pending.status).toBe("pending_regression");
    const runs = await runsOf(created.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      tenantId,
      caseId: created.id,
      status: "running",
      verdictMethod: null,
      finishedAt: null,
    });
    expect(queue.sent).toEqual([
      {
        body: { caseId: created.id, tenantId, runId: runs[0]?.id },
        options: undefined,
      },
    ]);
  });

  it("keeps the run when the queue binding is missing", async () => {
    const actor = makeActor();
    const created = await createCase(actor);

    const pending = await moveToPending(actor, created.id);

    expect(pending.status).toBe("pending_regression");
    const runs = await runsOf(created.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("running");
  });

  it("rejects regression.run outside pending_regression", async () => {
    const actor = makeActor();
    const created = await createCase(actor);

    await expect(
      dispatch(actor, "regression.run", { caseId: created.id }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("starts another run from pending_regression", async () => {
    const actor = makeActor();
    const queue = fakeQueue();
    const created = await createCase(actor);
    await moveToPending(actor, created.id, { regressionQueue: queue });
    const before = await runsOf(created.id);

    const result = (await dispatch(
      actor,
      "regression.run",
      { caseId: created.id },
      { regressionQueue: queue },
    )) as { runId: string; enqueued: boolean };

    expect(result.enqueued).toBe(true);
    const runs = await runsOf(created.id);
    expect(runs).toHaveLength(2);
    expect(runs.map((run) => run.id)).toContain(result.runId);
    expect(before[0]?.id).not.toBe(result.runId);
    expect(queue.sent.at(-1)).toEqual({
      body: { caseId: created.id, tenantId, runId: result.runId },
      options: undefined,
    });
  });

  it("lists runs newest first with parsed JSON fields", async () => {
    const actor = makeActor();
    const created = await createCase(actor);
    await moveToPending(actor, created.id, { regressionQueue: fakeQueue() });
    const first = (await dispatch(actor, "regression.run", {
      caseId: created.id,
    })) as { runId: string };

    const verdict = JSON.stringify({ method: "rule_replay", hits: [] });
    await db
      .update(regressionRuns)
      .set({ status: "passed", verdict, verdictMethod: "rule_replay" })
      .where(eq(regressionRuns.id, first.runId));

    const runs = (await dispatch(actor, "regression.list", {
      caseId: created.id,
    })) as Array<Record<string, unknown>>;

    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({
      id: first.runId,
      status: "passed",
      verdictMethod: "rule_replay",
      verdict: { method: "rule_replay", hits: [] },
      reason: null,
      qjStatus: null,
      qjMetrics: null,
    });
    expect(runs[1]?.status).toBe("running");
  });

  it("scopes regression.list to the actor tenant", async () => {
    const actor = makeActor();
    const created = await createCase(actor);
    await moveToPending(actor, created.id, { regressionQueue: fakeQueue() });

    await expect(
      dispatch(makeActor(foreignTenantId), "regression.list", {
        caseId: created.id,
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("adds the latest run summary to case.get", async () => {
    const actor = makeActor();
    const created = await createCase(actor);
    await moveToPending(actor, created.id, { regressionQueue: fakeQueue() });

    const detail = (await dispatch(actor, "case.get", {
      id: created.id,
    })) as CaseDto;
    expect(detail.latestRegressionRun).toMatchObject({
      status: "running",
      verdictMethod: null,
      reason: null,
      qjStatus: null,
    });

    const fresh = await createCase(
      makeActor(tenantId, "member", "user-2"),
      "全新查询",
    );
    const freshDetail = (await dispatch(actor, "case.get", {
      id: fresh.id,
    })) as CaseDto;
    expect(freshDetail.latestRegressionRun).toBeUndefined();
  });

  it("keeps triaged attribution enqueue and clears the pinned attribution", async () => {
    const actor = makeActor();
    const created = await createCase(actor);
    const queue = fakeQueue();
    const sent: unknown[] = [];
    const attributionQueue: JobQueue<{ caseId: string; tenantId: string }> = {
      async send(body) {
        sent.push(body);
      },
    };

    await db.insert(attributions).values({
      id: "attr-1",
      caseId: created.id,
      category: "排序",
      hypothesis: "测试归因",
      status: "confirmed",
      proposedBy: "human",
    });
    await db
      .update(cases)
      .set({ status: "reopened", currentAttributionId: "attr-1" })
      .where(eq(cases.id, created.id));

    await dispatch(
      actor,
      "case.transition",
      { id: created.id, to: "triaged" },
      { regressionQueue: queue, attributionQueue },
    );

    const detail = (await dispatch(actor, "case.get", {
      id: created.id,
    })) as CaseDto;
    expect(detail.status).toBe("triaged");
    expect(detail.currentAttributionId).toBeNull();
    expect(sent).toEqual([{ caseId: created.id, tenantId }]);
  });
});
