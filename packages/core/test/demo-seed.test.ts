import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { seedDemoData } from "../src/demo/seed";
import {
  auditLogs,
  caseEvents,
  cases,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
  snapshots,
} from "../src/db/schema";
import { DEMO_TENANT_ID } from "../src/demo/constants";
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

  it("keeps patrol hits between run bounds and before the case they open", async () => {
    const { db } = createTestDatabase();
    await seedDemoData(db, deps);
    const runs = await db.select().from(patrolRuns);
    const hits = await db.select().from(patrolHits);
    const allCases = await db.select().from(cases);
    const events = await db.select().from(caseEvents);
    const snaps = await db.select().from(snapshots);

    for (const hit of hits) {
      const run = runs.find((entry) => entry.id === hit.runId);
      expect(run).toBeDefined();
      expect(hit.createdAt.getTime()).toBeGreaterThanOrEqual(
        run!.startedAt.getTime(),
      );
      if (run!.finishedAt !== null) {
        expect(hit.createdAt.getTime()).toBeLessThanOrEqual(
          run!.finishedAt.getTime(),
        );
      }
      if (hit.snapshotId !== null) {
        const snap = snaps.find((entry) => entry.id === hit.snapshotId);
        expect(snap).toBeDefined();
        expect(snap!.createdAt.getTime()).toBeLessThanOrEqual(
          hit.createdAt.getTime(),
        );
      }
    }

    for (const id of ["demo-case-05", "demo-case-07", "demo-case-10"]) {
      const hit = hits.find((entry) => entry.caseId === id)!;
      const row = allCases.find((entry) => entry.id === id)!;
      expect(hit.createdAt.getTime()).toBeLessThanOrEqual(
        row.createdAt.getTime(),
      );
    }

    const hit1 = hits.find((entry) => entry.caseId === "demo-case-01")!;
    const reopen = events.find(
      (event) => event.caseId === "demo-case-01" && event.toStatus === "reopened",
    )!;
    expect(hit1.createdAt.getTime()).toBeLessThan(reopen.createdAt.getTime());
  });

  it("wipes visitor-created cases and their timeline rows", async () => {
    const { db } = createTestDatabase();
    await seedDemoData(db, deps);
    const visitorId = crypto.randomUUID();
    await db.insert(cases).values({
      id: visitorId,
      tenantId: DEMO_TENANT_ID,
      query: "访客现场新增 case",
      source: "manual",
      status: "new",
      severity: "low",
    });
    await db.insert(caseEvents).values({
      id: crypto.randomUUID(),
      caseId: visitorId,
      actorType: "user",
      actorId: null,
      kind: "transition",
      fromStatus: null,
      toStatus: "new",
      payload: null,
      createdAt: new Date(),
    });

    await seedDemoData(db, deps);
    expect(await db.select().from(cases)).toHaveLength(12);
    const remaining = await db.select().from(caseEvents);
    expect(remaining.some((event) => event.caseId === visitorId)).toBe(false);
  });
});
