/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { dispatchAction, type Actor } from "@caseloop/core/actions/index";
import { createDb } from "../src/adapters/cloudflare/db";
import { passwordHasher } from "../src/adapters/cloudflare/passwords";
import { patrolRuns, patrolTasks } from "@caseloop/core/db/schema";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const tenantId = "tenant-a";

const memberActor: Actor = {
  type: "user",
  userId: "user-a",
  tenantId,
  role: "member",
  authMethod: "session",
  scopes: ["*"],
};

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as Parameters<typeof applyD1Migrations>[1],
  );
});

describe("patrol run listing", () => {
  it("lists patrol runs with task names, filters and cursor pagination", async () => {
    await db.delete(patrolRuns);
    await db.delete(patrolTasks);

    await db.insert(patrolTasks).values([
      {
        id: "task-a",
        tenantId,
        name: "巡检 A",
        connectorId: "connector-1",
        layers: "[]",
      },
      {
        id: "task-b",
        tenantId,
        name: "巡检 B",
        connectorId: "connector-1",
        layers: "[]",
      },
    ]);

    await db.insert(patrolRuns).values([
      {
        id: "run-a1",
        tenantId,
        taskId: "task-a",
        status: "completed",
        stats: JSON.stringify({ queries: 2, hits: 1 }),
        startedAt: new Date("2026-12-08T10:00:03Z"),
      },
      {
        id: "run-a2",
        tenantId,
        taskId: "task-a",
        status: "failed",
        stats: JSON.stringify({ queries: 1, errors: 1 }),
        startedAt: new Date("2026-12-08T10:00:02Z"),
      },
      {
        id: "run-b1",
        tenantId,
        taskId: "task-b",
        status: "running",
        startedAt: new Date("2026-12-08T10:00:01Z"),
      },
      {
        id: "run-foreign",
        tenantId: "tenant-b",
        taskId: "task-a",
        status: "completed",
        startedAt: new Date("2026-12-08T10:00:04Z"),
      },
    ]);

    const page1 = (await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "patrolRun.list",
      { limit: 2 },
    )) as {
      rows: Array<{ id: string; taskName: string | null; status: string }>;
      nextCursor?: string;
    };
    expect(page1.rows).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.rows[0]?.taskName).toBe("巡检 A");
    expect(page1.rows[0]?.id).toBe("run-a1");

    const page2 = (await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "patrolRun.list",
      { cursor: page1.nextCursor, limit: 2 },
    )) as { rows: Array<{ id: string }> };
    expect(page2.rows).toHaveLength(1);
    expect(page2.rows[0]?.id).toBe("run-b1");

    const failed = (await dispatchAction(
      { db, services: {}, passwords: passwordHasher },
      memberActor,
      "patrolRun.list",
      { status: "failed" },
    )) as { rows: Array<{ status: string }> };
    expect(failed.rows.map((row) => row.status)).toEqual(["failed"]);
  });
});
