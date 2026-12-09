/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  dispatchAction,
  type ActionEnvironment,
  type Actor,
} from "@caseloop/core/actions/index";
import type {
  PatrolHitDto,
  PatrolQueryDto,
  PatrolTaskDto,
} from "@caseloop/core/actions/patrol";
import type { TrustRow } from "@caseloop/core/actions/trust";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { actionServices } from "../src/adapters/cloudflare/services";
import {
  auditLogs,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
  searchConnectors,
  trustPolicies,
} from "@caseloop/core/db/schema";
import type { Env, PatrolQueueMessage } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const tenantId = "tenant-patrol-tasks";
const foreignTenantId = "tenant-patrol-tasks-foreign";

function makeActor(
  role: "tenant_admin" | "member" | "viewer" = "member",
  tenant = tenantId,
  userId = "user-patrol-tasks",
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

const member = makeActor("member");
const admin = makeActor("tenant_admin", tenantId, "admin-patrol-tasks");
const viewer = makeActor("viewer");

function run(
  actor: Actor,
  name: string,
  input: unknown,
  env: ActionEnvironment = {},
): Promise<unknown> {
  return dispatchAction(
    { db, services: actionServices(env), passwords: passwordHasher },
    actor,
    name,
    input,
  );
}

function fakePatrolQueue(
  sent: PatrolQueueMessage[],
  fail = false,
): NonNullable<Env["CASE_PATROL"]> {
  return {
    send: async (body: PatrolQueueMessage) => {
      if (fail) throw new Error("queue unavailable");
      sent.push(body);
    },
  } as unknown as NonNullable<Env["CASE_PATROL"]>;
}

async function seedConnector(
  tenant = tenantId,
  name = "Patrol search",
): Promise<string> {
  const id = `conn-${crypto.randomUUID()}`;
  await db.insert(searchConnectors).values({
    id,
    tenantId: tenant,
    name,
    type: "generic",
    endpoint: "https://search.example.com",
    authConfig: "enc:v1:test-only",
    requestTpl: "{}",
    responseMap: "{}",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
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
  await db.delete(searchConnectors);
});

describe("patrolQuery", () => {
  it("creates, lists (with layer filter), and deletes pool queries", async () => {
    const shoes = (await run(member, "patrolQuery.create", {
      query: "跑鞋",
      layer: "鞋类",
    })) as PatrolQueryDto;
    expect(shoes).toMatchObject({
      tenantId,
      query: "跑鞋",
      layer: "鞋类",
    });
    expect(shoes.createdAt).toBeInstanceOf(Date);

    const clothes = (await run(member, "patrolQuery.create", {
      query: "衬衫",
      layer: "服饰",
    })) as PatrolQueryDto;

    const all = (await run(viewer, "patrolQuery.list", {})) as PatrolQueryDto[];
    expect(all.map((row) => row.id).sort()).toEqual(
      [shoes.id, clothes.id].sort(),
    );

    const filtered = (await run(viewer, "patrolQuery.list", {
      layer: "鞋类",
    })) as PatrolQueryDto[];
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe(shoes.id);

    await expect(
      run(member, "patrolQuery.delete", { id: shoes.id }),
    ).resolves.toEqual({ ok: true });
    expect(await run(viewer, "patrolQuery.list", {})).toHaveLength(1);
    await expect(
      run(member, "patrolQuery.delete", { id: shoes.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.action, "patrolQuery.create"),
          eq(auditLogs.entityId, shoes.id),
        ),
      );
    expect(audit).toMatchObject({
      entity: "patrol_query",
      entityId: shoes.id,
    });
  });

  it("scopes the pool to the tenant", async () => {
    await run(member, "patrolQuery.create", { query: "自有", layer: "A" });
    const foreign = makeActor("member", foreignTenantId);
    expect(await run(foreign, "patrolQuery.list", {})).toHaveLength(0);

    const [own] = (await run(member, "patrolQuery.list", {})) as PatrolQueryDto[];
    await expect(
      run(foreign, "patrolQuery.delete", { id: own?.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("validates query and layer bounds", async () => {
    for (const input of [
      { query: "", layer: "A" },
      { query: "   ", layer: "A" },
      { query: "q", layer: "" },
      { query: "q", layer: "x".repeat(51) },
    ]) {
      await expect(
        run(member, "patrolQuery.create", input),
      ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    }

    // Exactly 50 characters is allowed.
    await expect(
      run(member, "patrolQuery.create", {
        query: "q",
        layer: "x".repeat(50),
      }),
    ).resolves.toMatchObject({ layer: "x".repeat(50) });
  });

  it("rejects viewer writes but allows viewer reads", async () => {
    await expect(
      run(viewer, "patrolQuery.create", { query: "q", layer: "A" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    await run(member, "patrolQuery.create", { query: "q", layer: "A" });
    const [row] = (await run(viewer, "patrolQuery.list", {})) as PatrolQueryDto[];
    await expect(
      run(viewer, "patrolQuery.delete", { id: row?.id }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("patrolTask", () => {
  it("creates with defaults and computed nextRunAt", async () => {
    const connectorId = await seedConnector();
    const task = (await run(member, "patrolTask.create", {
      name: "默认巡检",
      connectorId,
      layers: ["鞋类"],
    })) as PatrolTaskDto;

    expect(task).toMatchObject({
      tenantId,
      name: "默认巡检",
      connectorId,
      layers: ["鞋类"],
      intervalMinutes: 60,
      enabled: true,
      ruleConfig: null,
      llmJudge: false,
      sampleSize: 10,
      llmThreshold: 2,
      lastRunAt: null,
    });
    expectAround(task.nextRunAt, 60);
  });

  it("persists every explicit field and stores JSON columns as text", async () => {
    const connectorId = await seedConnector();
    const ruleConfig = {
      zeroResults: true,
      resultCountDropPct: 50,
      categoryConcentrationPct: 70,
    };
    const task = (await run(admin, "patrolTask.create", {
      name: "日常巡检",
      connectorId,
      layers: ["鞋类", "服饰"],
      intervalMinutes: 30,
      ruleConfig,
      llmJudge: true,
      sampleSize: 5,
      llmThreshold: 3,
    })) as PatrolTaskDto;

    expect(task).toMatchObject({
      connectorId,
      layers: ["鞋类", "服饰"],
      intervalMinutes: 30,
      ruleConfig,
      llmJudge: true,
      sampleSize: 5,
      llmThreshold: 3,
    });
    expectAround(task.nextRunAt, 30);

    const [stored] = await db
      .select()
      .from(patrolTasks)
      .where(eq(patrolTasks.id, task.id));
    expect(stored?.layers).toBe(JSON.stringify(["鞋类", "服饰"]));
    expect(stored?.ruleConfig).toBe(JSON.stringify(ruleConfig));

    const fetched = (await run(viewer, "patrolTask.get", {
      id: task.id,
    })) as PatrolTaskDto;
    expect(fetched).toEqual(task);

    const listed = (await run(viewer, "patrolTask.list", {})) as PatrolTaskDto[];
    expect(listed.map((row) => row.id)).toEqual([task.id]);
  });

  it("update follows the nextRunAt schedule semantics", async () => {
    const connectorId = await seedConnector();
    const secondConnectorId = await seedConnector(tenantId, "Second");
    const task = (await run(member, "patrolTask.create", {
      name: "调度巡检",
      connectorId,
      layers: ["A"],
      intervalMinutes: 30,
    })) as PatrolTaskDto;

    // Disabling clears the next run.
    let updated = (await run(member, "patrolTask.update", {
      id: task.id,
      name: "改名",
      enabled: false,
    })) as PatrolTaskDto;
    expect(updated).toMatchObject({ name: "改名", enabled: false });
    expect(updated.nextRunAt).toBeNull();

    // Changing the interval while disabled keeps it null.
    updated = (await run(member, "patrolTask.update", {
      id: task.id,
      intervalMinutes: 15,
    })) as PatrolTaskDto;
    expect(updated).toMatchObject({ enabled: false, intervalMinutes: 15 });
    expect(updated.nextRunAt).toBeNull();

    // Enabling restarts the countdown from now.
    updated = (await run(member, "patrolTask.update", {
      id: task.id,
      enabled: true,
    })) as PatrolTaskDto;
    expect(updated.enabled).toBe(true);
    expectAround(updated.nextRunAt, 15);

    // Changing the interval while enabled also restarts the countdown.
    updated = (await run(member, "patrolTask.update", {
      id: task.id,
      intervalMinutes: 20,
    })) as PatrolTaskDto;
    expectAround(updated.nextRunAt, 20);

    // A partial update replaces ruleConfig.
    updated = (await run(member, "patrolTask.update", {
      id: task.id,
      ruleConfig: { resultCountDropPct: 80 },
      layers: ["B"],
      sampleSize: 2,
      llmThreshold: 1,
      llmJudge: true,
    })) as PatrolTaskDto;
    expect(updated).toMatchObject({
      layers: ["B"],
      ruleConfig: { resultCountDropPct: 80 },
      sampleSize: 2,
      llmThreshold: 1,
      llmJudge: true,
    });

    // Connector changes are validated against the tenant's connectors.
    updated = (await run(member, "patrolTask.update", {
      id: task.id,
      connectorId: secondConnectorId,
    })) as PatrolTaskDto;
    expect(updated.connectorId).toBe(secondConnectorId);
    await expect(
      run(member, "patrolTask.update", {
        id: task.id,
        connectorId: "conn-missing",
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });

    await expect(
      run(member, "patrolTask.delete", { id: task.id }),
    ).resolves.toEqual({ ok: true });
    await expect(
      run(member, "patrolTask.get", { id: task.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(await run(viewer, "patrolTask.list", {})).toHaveLength(0);

    const deletes = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "patrolTask.delete"));
    expect(deletes[0]).toMatchObject({
      entity: "patrol_task",
      entityId: task.id,
    });
  });

  it("rejects invalid task input at the action boundary", async () => {
    const connectorId = await seedConnector();
    const valid = {
      name: "巡检",
      connectorId,
      layers: ["A"],
    };

    const invalid: Record<string, unknown>[] = [
      { ...valid, connectorId: "conn-missing" },
      { ...valid, intervalMinutes: 4 },
      { ...valid, sampleSize: 0 },
      { ...valid, sampleSize: 21 },
      { ...valid, llmThreshold: 0 },
      { ...valid, llmThreshold: 4 },
      { ...valid, layers: [] },
      { ...valid, layers: [""] },
      { ...valid, name: "" },
      { ...valid, ruleConfig: { resultCountDropPct: 0 } },
      { ...valid, ruleConfig: { categoryConcentrationPct: 101 } },
    ];

    for (const input of invalid) {
      await expect(
        run(member, "patrolTask.create", input),
      ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    }

    const task = (await run(member, "patrolTask.create", valid)) as PatrolTaskDto;
    await expect(
      run(member, "patrolTask.update", {
        id: task.id,
        intervalMinutes: 4,
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("scopes tasks to the tenant", async () => {
    const connectorId = await seedConnector();
    const task = (await run(member, "patrolTask.create", {
      name: "自有",
      connectorId,
      layers: ["A"],
    })) as PatrolTaskDto;

    const foreign = makeActor("member", foreignTenantId);
    expect(await run(foreign, "patrolTask.list", {})).toHaveLength(0);
    await expect(
      run(foreign, "patrolTask.get", { id: task.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      run(foreign, "patrolTask.delete", { id: task.id }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    // The foreign tenant cannot point a task at this tenant's connector.
    const foreignConnector = await seedConnector(foreignTenantId, "Foreign");
    const foreignTask = (await run(foreign, "patrolTask.create", {
      name: "外部",
      connectorId: foreignConnector,
      layers: ["A"],
    })) as PatrolTaskDto;
    await expect(
      run(foreign, "patrolTask.update", {
        id: foreignTask.id,
        connectorId,
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });

  it("rejects viewer writes", async () => {
    const connectorId = await seedConnector();
    const task = (await run(member, "patrolTask.create", {
      name: "巡检",
      connectorId,
      layers: ["A"],
    })) as PatrolTaskDto;

    await expect(
      run(viewer, "patrolTask.create", {
        name: "viewer",
        connectorId,
        layers: ["A"],
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(viewer, "patrolTask.update", { id: task.id, name: "nope" }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      run(viewer, "patrolTask.delete", { id: task.id }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("patrolTask.run", () => {
  it("enqueues CASE_PATROL even while the task is disabled", async () => {
    const connectorId = await seedConnector();
    const task = (await run(member, "patrolTask.create", {
      name: "手动巡检",
      connectorId,
      layers: ["A"],
    })) as PatrolTaskDto;
    await run(member, "patrolTask.update", { id: task.id, enabled: false });

    const sent: PatrolQueueMessage[] = [];
    await expect(
      run(member, "patrolTask.run", { id: task.id }, {
        CASE_PATROL: fakePatrolQueue(sent),
      }),
    ).resolves.toEqual({ ok: true, enqueued: true });
    expect(sent).toEqual([{ taskId: task.id, tenantId }]);

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "patrolTask.run"));
    expect(audit).toMatchObject({
      entity: "patrol_task",
      entityId: task.id,
    });
  });

  it("is best-effort when the binding is missing or the send fails", async () => {
    const connectorId = await seedConnector();
    const task = (await run(member, "patrolTask.create", {
      name: "巡检",
      connectorId,
      layers: ["A"],
    })) as PatrolTaskDto;

    await expect(
      run(member, "patrolTask.run", { id: task.id }),
    ).resolves.toEqual({ ok: true, enqueued: false });

    await expect(
      run(member, "patrolTask.run", { id: task.id }, {
        CASE_PATROL: fakePatrolQueue([], true),
      }),
    ).resolves.toEqual({ ok: true, enqueued: false });
  });

  it("404s for unknown tasks and rejects viewer runs", async () => {
    await expect(
      run(member, "patrolTask.run", { id: "missing" }, {
        CASE_PATROL: fakePatrolQueue([]),
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    const connectorId = await seedConnector();
    const task = (await run(member, "patrolTask.create", {
      name: "巡检",
      connectorId,
      layers: ["A"],
    })) as PatrolTaskDto;
    await expect(
      run(viewer, "patrolTask.run", { id: task.id }, {
        CASE_PATROL: fakePatrolQueue([]),
      }),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("patrolHit.list", () => {
  async function seedHit(
    id: string,
    overrides: Partial<typeof patrolHits.$inferInsert> = {},
  ): Promise<void> {
    await db.insert(patrolHits).values({
      id,
      tenantId,
      runId: "run-1",
      taskId: "task-1",
      query: "q",
      rule: "zero_results",
      detail: JSON.stringify({ reason: "empty" }),
      caseId: null,
      createdAt: new Date(),
      ...overrides,
    });
  }

  it("filters by task and case, caps the limit, and orders newest first", async () => {
    const base = Date.now();
    await seedHit("hit-1", {
      taskId: "task-1",
      caseId: "case-1",
      createdAt: new Date(base + 1_000),
    });
    await seedHit("hit-2", {
      taskId: "task-1",
      detail: "plain text",
      createdAt: new Date(base + 2_000),
    });
    await seedHit("hit-3", {
      taskId: "task-2",
      rule: "result_count_drop",
      createdAt: new Date(base + 3_000),
    });
    await seedHit("hit-foreign", {
      tenantId: foreignTenantId,
      taskId: "task-1",
      createdAt: new Date(base + 4_000),
    });

    const all = (await run(viewer, "patrolHit.list", {})) as PatrolHitDto[];
    expect(all.map((row) => row.id)).toEqual(["hit-3", "hit-2", "hit-1"]);

    const byTask = (await run(viewer, "patrolHit.list", {
      taskId: "task-1",
    })) as PatrolHitDto[];
    expect(byTask.map((row) => row.id)).toEqual(["hit-2", "hit-1"]);

    const byCase = (await run(viewer, "patrolHit.list", {
      caseId: "case-1",
    })) as PatrolHitDto[];
    expect(byCase.map((row) => row.id)).toEqual(["hit-1"]);

    const limited = (await run(viewer, "patrolHit.list", {
      limit: 1,
    })) as PatrolHitDto[];
    expect(limited.map((row) => row.id)).toEqual(["hit-3"]);

    // Stored JSON is surfaced parsed; a non-JSON column stays a raw string.
    expect(all.find((row) => row.id === "hit-1")?.detail).toEqual({
      reason: "empty",
    });
    expect(all.find((row) => row.id === "hit-2")?.detail).toBe("plain text");
  });

  it("validates the limit and stays tenant-scoped", async () => {
    await seedHit("hit-1");
    const foreign = makeActor("member", foreignTenantId);
    expect(await run(foreign, "patrolHit.list", {})).toHaveLength(0);

    await expect(
      run(viewer, "patrolHit.list", { limit: 0 }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
    await expect(
      run(viewer, "patrolHit.list", { limit: 101 }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_params" });
  });
});

describe("patrol action trust defaults", () => {
  it("registers every new action with auto trust", async () => {
    const { rows } = (await run(admin, "trust.list", {})) as {
      rows: TrustRow[];
    };
    const names = [
      "patrolQuery.create",
      "patrolQuery.list",
      "patrolQuery.delete",
      "patrolTask.create",
      "patrolTask.list",
      "patrolTask.get",
      "patrolTask.update",
      "patrolTask.delete",
      "patrolTask.run",
      "patrolHit.list",
    ];
    for (const name of names) {
      expect(rows.find((row) => row.action === name)).toEqual({
        action: name,
        trustDefault: "auto",
        trust: "auto",
        overridden: false,
      });
    }
  });
});
