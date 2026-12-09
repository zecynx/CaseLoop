/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import type { TrustRow } from "@caseloop/core/actions/trust";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  caseEvents,
  cases,
  trustPolicies,
} from "@caseloop/core/db/schema";
import type { CaseDto } from "@caseloop/core/domain/case-machine";
import type { Env, EnrichQueueMessage } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);
const base = { db, services: {}, passwords: passwordHasher };

const tenantId = "tenant-patrol-open";

function makeActor(
  type: "user" | "token" = "user",
  role: Actor["role"] = "member",
  userId = "user-patrol",
): Actor {
  return {
    type,
    userId,
    tenantId,
    role,
    authMethod: type === "token" ? "token" : "session",
    scopes: ["*"],
  };
}

const sessionActor = makeActor();
const adminActor = makeActor("user", "tenant_admin", "admin-patrol");
const tokenActor = makeActor("token");

interface CaseCreateResult {
  caseId: string;
  deduped: boolean;
}

function fakeEnrichQueue(sent: EnrichQueueMessage[]) {
  return {
    send: async (body: EnrichQueueMessage) => {
      sent.push(body);
    },
  } as unknown as NonNullable<Env["CASE_ENRICH"]>;
}

async function patrolEvidence(caseId: string) {
  const events = await db
    .select()
    .from(caseEvents)
    .where(eq(caseEvents.caseId, caseId));
  return events
    .filter((event) => event.kind === "evidence")
    .map((event) => ({
      event,
      payload: JSON.parse(event.payload ?? "{}") as Record<string, unknown>,
    }));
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
  await db.delete(caseEvents);
  await db.delete(cases);
});

describe("patrol.openCase", () => {
  it("registers with auto trust", async () => {
    const { rows } = (await dispatchAction(base, adminActor, "trust.list", {})) as {
      rows: TrustRow[];
    };
    expect(rows.find((row) => row.action === "patrol.openCase")).toEqual({
      action: "patrol.openCase",
      trustDefault: "auto",
      trust: "auto",
      overridden: false,
    });
  });

  it("creates a patrol case with evidence and enrichment", async () => {
    const sent: EnrichQueueMessage[] = [];
    const hits = [
      { rule: "zero_results", detail: "结果数为 0" },
      {
        rule: "result_count_drop",
        detail: "结果数从 20 降至 5（降幅 75%，阈值 50%）",
      },
    ];

    const result = (await dispatchAction(
      {
        ...base,
        services: actionServices({ CASE_ENRICH: fakeEnrichQueue(sent) }),
      },
      sessionActor,
      "patrol.openCase",
      {
        query: "跑鞋",
        description: "巡检发现零结果",
        severity: "high",
        hits,
        snapshotId: "snap-1",
      },
    )) as CaseCreateResult;

    expect(result.deduped).toBe(false);
    expect(typeof result.caseId).toBe("string");

    const [created] = await db
      .select()
      .from(cases)
      .where(eq(cases.id, result.caseId));
    expect(created).toMatchObject({
      tenantId,
      query: "跑鞋",
      description: "巡检发现零结果",
      source: "patrol",
      status: "new",
      severity: "high",
    });

    // A newly opened patrol case triggers enrichment exactly once.
    expect(sent).toEqual([{ caseId: result.caseId, tenantId }]);

    const evidence = await patrolEvidence(result.caseId);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.event).toMatchObject({
      kind: "evidence",
      actorType: "user",
      actorId: "user-patrol",
    });
    expect(evidence[0]?.payload).toEqual({
      patrol: true,
      hits,
      snapshotId: "snap-1",
    });

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "patrol.openCase"));
    expect(audit).toMatchObject({ entity: "case", entityId: result.caseId });
  });

  it("dedupes onto an open case and appends patrol evidence", async () => {
    const sent: EnrichQueueMessage[] = [];
    const actionDeps = {
      ...base,
      services: actionServices({ CASE_ENRICH: fakeEnrichQueue(sent) }),
    };

    const existing = (await dispatchAction(actionDeps, sessionActor, "case.create", {
      query: "蓝牙耳机",
    })) as CaseDto;
    expect(sent).toHaveLength(1);

    const hits = [{ rule: "zero_results", detail: "结果数为 0" }];
    const result = (await dispatchAction(
      actionDeps,
      sessionActor,
      "patrol.openCase",
      { query: "蓝牙耳机", hits, snapshotId: "snap-2" },
    )) as CaseCreateResult;

    expect(result).toEqual({ caseId: existing.id, deduped: true });
    expect(await db.select().from(cases)).toHaveLength(1);
    // Dedupe never re-enqueues enrichment.
    expect(sent).toHaveLength(1);

    const evidence = await patrolEvidence(existing.id);
    const patrol = evidence.find((item) => item.payload.patrol === true);
    expect(patrol).toBeDefined();
    expect(patrol?.payload).toEqual({
      patrol: true,
      hits,
      snapshotId: "snap-2",
    });
  });

  it("token actor with trust confirm → 403 trust_requires_human", async () => {
    await dispatchAction(base, adminActor, "trust.set", {
      action: "patrol.openCase",
      trust: "confirm",
    });

    await expect(
      dispatchAction(base, tokenActor, "patrol.openCase", {
        query: "需要人工确认",
        hits: [{ rule: "zero_results", detail: "结果数为 0" }],
      }),
    ).rejects.toMatchObject({ status: 403, code: "trust_requires_human" });

    // The handler never ran.
    expect(await db.select().from(cases)).toHaveLength(0);
  });
});
