import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { nextRun, startScheduler } from "../src/adapters/scheduler";
import { migrateDatabase, openDatabase } from "../src/db/sqlite";

const MIGRATIONS = fileURLToPath(new URL("../../core/drizzle", import.meta.url));

describe("nextRun", () => {
  it("computes the next run for hourly, daily and */5 crons", () => {
    const now = new Date("2026-12-08T10:07:00Z");
    expect(nextRun("23 * * * *", now).toISOString()).toBe(
      "2026-12-08T10:23:00.000Z",
    );
    expect(nextRun("*/5 * * * *", now).toISOString()).toBe(
      "2026-12-08T10:10:00.000Z",
    );
    expect(nextRun("0 3 * * *", now).toISOString()).toBe(
      "2026-12-09T03:00:00.000Z",
    );
  });

  it("rolls over to the next hour or day when the minute has passed", () => {
    expect(
      nextRun("23 * * * *", new Date("2026-12-08T10:23:00Z")).toISOString(),
    ).toBe("2026-12-08T11:23:00.000Z");
    expect(
      nextRun("0 3 * * *", new Date("2026-12-08T03:00:00Z")).toISOString(),
    ).toBe("2026-12-09T03:00:00.000Z");
  });

  it("arms both cron timers and stop clears them", () => {
    vi.useFakeTimers();
    const handle = openDatabase(":memory:");
    try {
      migrateDatabase(handle.db, MIGRATIONS);
      const scheduler = startScheduler({
        db: handle.db,
        queues: {},
        now: () => new Date("2026-12-08T10:07:00Z"),
      });

      expect(vi.getTimerCount()).toBe(2);
      scheduler.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      handle.raw.close();
    }
  });

  it("throws on unsupported or invalid cron expressions", () => {
    const now = new Date("2026-12-08T10:07:00Z");
    for (const cron of [
      "bad",
      "23 * * *",
      "60 * * * *",
      "*/0 * * * *",
      "*/60 * * * *",
      "0 24 * * *",
      "1-5 * * * *",
      "1 2 3 * *",
      "1 2 * * 1",
    ]) {
      expect(() => nextRun(cron, now)).toThrow();
    }
  });
});
