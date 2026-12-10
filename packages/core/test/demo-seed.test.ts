import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { seedDemoData } from "../src/demo/seed";
import {
  auditLogs,
  cases,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
} from "../src/db/schema";
import { createTestDatabase } from "./support/sqlite";

const deps = {
  passwords: createDemoPasswordHasher(),
  credentialKey: "11".repeat(32),
  baseUrl: "https://demo.example.com",
};

describe("seedDemoData", () => {
  it("seeds patrol/audit and stays identical across two runs", async () => {
    const { db } = createTestDatabase();
    await seedDemoData(db, deps);
    const first = {
      cases: (await db.select().from(cases)).length,
      runs: (await db.select().from(patrolRuns)).length,
      hits: (await db.select().from(patrolHits)).length,
      tasks: (await db.select().from(patrolTasks)).length,
      queries: (await db.select().from(patrolQueries)).length,
      audit: (await db.select().from(auditLogs)).length,
    };
    expect(first).toEqual({ cases: 12, runs: 5, hits: 5, tasks: 2, queries: 8, audit: 10 });

    await seedDemoData(db, deps);
    const second = {
      cases: (await db.select().from(cases)).length,
      runs: (await db.select().from(patrolRuns)).length,
      hits: (await db.select().from(patrolHits)).length,
      tasks: (await db.select().from(patrolTasks)).length,
      queries: (await db.select().from(patrolQueries)).length,
      audit: (await db.select().from(auditLogs)).length,
    };
    expect(second).toEqual(first);

    const tasks = await db.select().from(patrolTasks);
    const core = tasks.find((t) => t.name.includes("核心词"))!;
    expect(core.enabled).toBe(true);
    expect(core.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(tasks.find((t) => t.name.includes("长尾词"))!.enabled).toBe(false);

    const hits = await db.select().from(patrolHits);
    expect(hits.filter((h) => h.caseId !== null)).toHaveLength(4);
    expect(hits.filter((h) => h.caseId === null)).toHaveLength(1);
    expect(hits.filter((h) => h.snapshotId !== null).length).toBeGreaterThanOrEqual(1);
  });
});
