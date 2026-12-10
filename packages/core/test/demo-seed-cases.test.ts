import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDemoPasswordHasher } from "../src/auth/password-hasher";
import { seedDemoBase } from "../src/demo/seed-base";
import { seedDemoCases } from "../src/demo/seed-cases";
import { attributions, caseEvents, cases, regressionRuns, snapshots } from "../src/db/schema";
import { createTestDatabase } from "./support/sqlite";

const deps = {
  passwords: createDemoPasswordHasher(),
  credentialKey: "11".repeat(32),
  baseUrl: "https://demo.example.com",
};

const STATUSES = ["new", "triaged", "attributed", "fixing", "pending_regression", "closed", "reopened"];
const SOURCES = ["manual", "webhook", "patrol"];
const SEVERITIES = ["low", "medium", "high", "critical"];

describe("seedDemoCases", () => {
  it("seeds 12 cases with consistent timeline and attribution refs", async () => {
    const { db } = createTestDatabase();
    await seedDemoBase(db, deps);
    await seedDemoCases(db, deps);
    await seedDemoCases(db, deps);

    const rows = await db.select().from(cases);
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(STATUSES));
    expect(new Set(rows.map((r) => r.source))).toEqual(new Set(SOURCES));
    expect(new Set(rows.map((r) => r.severity))).toEqual(new Set(SEVERITIES));
    expect(rows.filter((r) => r.variantId !== null)).toHaveLength(2);

    const events = await db.select().from(caseEvents);
    for (const row of rows) {
      expect(events.filter((e) => e.caseId === row.id).length).toBeGreaterThanOrEqual(3);
    }

    const attrs = await db.select().from(attributions);
    expect(attrs.filter((a) => a.status === "confirmed")).toHaveLength(8);
    expect(attrs.filter((a) => a.status === "proposed")).toHaveLength(2);
    expect(attrs.filter((a) => a.status === "rejected")).toHaveLength(1);

    for (const row of rows) {
      if (row.currentAttributionId === null) continue;
      const [attr] = await db.select().from(attributions).where(eq(attributions.id, row.currentAttributionId));
      expect(attr.caseId).toBe(row.id);
      expect(attr.status).toBe("confirmed");
    }

    expect((await db.select().from(snapshots)).length).toBeGreaterThanOrEqual(20);
    expect(await db.select().from(regressionRuns)).toHaveLength(5);
  });

  it("keeps the closed-loop chronology and the #7 auto-return", async () => {
    const { db } = createTestDatabase();
    await seedDemoBase(db, deps);
    await seedDemoCases(db, deps);

    const allCases = await db.select().from(cases);
    const allEvents = await db.select().from(caseEvents);
    const attrs = await db.select().from(attributions);
    const runs = await db.select().from(regressionRuns);

    for (const row of allCases) {
      const events = allEvents.filter((event) => event.caseId === row.id);
      const latest = Math.max(
        ...events.map((event) => event.createdAt.getTime()),
        row.createdAt.getTime(),
      );
      expect(row.updatedAt.getTime()).toBeGreaterThanOrEqual(latest);

      const attributed = events.find(
        (event) => event.kind === "transition" && event.toStatus === "attributed",
      );
      const confirmed = attrs.find(
        (attr) => attr.caseId === row.id && attr.status === "confirmed",
      );
      if (attributed !== undefined && confirmed !== undefined) {
        expect(confirmed.createdAt.getTime()).toBeLessThanOrEqual(
          attributed.createdAt.getTime(),
        );
      }

      const pending = events.find(
        (event) =>
          event.kind === "transition" && event.toStatus === "pending_regression",
      );
      const run = runs.find((entry) => entry.caseId === row.id);
      if (pending !== undefined && run !== undefined) {
        expect(run.startedAt.getTime()).toBeGreaterThanOrEqual(
          pending.createdAt.getTime(),
        );
      }
    }

    const c7Events = allEvents
      .filter(
        (event) =>
          event.caseId === "demo-case-07" && event.kind === "transition",
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(c7Events.map((event) => [event.fromStatus, event.toStatus])).toContainEqual([
      "pending_regression",
      "fixing",
    ]);
    const pending7 = c7Events.find(
      (event) => event.toStatus === "pending_regression",
    )!;
    const return7 = c7Events.find(
      (event) =>
        event.fromStatus === "pending_regression" && event.toStatus === "fixing",
    )!;
    const run7 = runs.find((entry) => entry.caseId === "demo-case-07")!;
    expect(run7.startedAt.getTime()).toBeGreaterThan(
      pending7.createdAt.getTime(),
    );
    expect(run7.startedAt.getTime()).toBeLessThan(return7.createdAt.getTime());

    const c1Events = allEvents
      .filter(
        (event) =>
          event.caseId === "demo-case-01" && event.kind === "transition",
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const closed1 = c1Events.find((event) => event.toStatus === "closed")!;
    const reopened1 = c1Events.find((event) => event.toStatus === "reopened")!;
    expect(reopened1.createdAt.getTime()).toBeGreaterThan(
      closed1.createdAt.getTime(),
    );
    expect(Date.now() - reopened1.createdAt.getTime()).toBeLessThan(
      3 * 3_600_000,
    );
  });

  it("keeps each transition's from/to status", async () => {
    const { db } = createTestDatabase();
    await seedDemoBase(db, deps);
    await seedDemoCases(db, deps);

    const events = await db
      .select()
      .from(caseEvents)
      .where(eq(caseEvents.caseId, "demo-case-06"));
    const transitions = events
      .filter((event) => event.kind === "transition")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((event) => [event.fromStatus, event.toStatus]);
    expect(transitions).toEqual([
      [null, "new"],
      ["new", "triaged"],
      ["triaged", "attributed"],
      ["attributed", "fixing"],
      ["fixing", "pending_regression"],
      ["pending_regression", "closed"],
    ]);
  });
});
