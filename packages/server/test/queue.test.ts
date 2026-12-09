import { eq } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { queueJobs } from "@caseloop/core/db/schema";
import { createDbQueue } from "../src/adapters/queue";
import { migrateDatabase, openDatabase } from "../src/db/sqlite";

const MIGRATIONS = fileURLToPath(new URL("../../core/drizzle", import.meta.url));

function openTestDatabase() {
  const handle = openDatabase(":memory:");
  migrateDatabase(handle.db, MIGRATIONS);
  return handle;
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not met before timeout");
}

describe("durable queue", () => {
  it("persists, delays, retries and recovers pending work", async () => {
    const { db, raw } = openTestDatabase();
    try {
      const seen: string[] = [];
      let failOnce = true;
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 1,
        autoDispatch: false,
        consumer: async (body) => {
          seen.push(body.value);
          if (failOnce) {
            failOnce = false;
            throw new Error("boom");
          }
        },
        retryDelaysMs: [0, 0],
      });

      await queue.send({ value: "a" });
      await queue.dispatch(); // first attempt fails -> pending
      await queue.dispatch(); // retry succeeds
      expect(seen).toEqual(["a", "a"]);

      const rows = await db.select().from(queueJobs);
      expect(rows.find((row) => row.body.includes('"a"'))?.status).toBe("done");

      await queue.send({ value: "b" }, { delaySeconds: 60 });
      await queue.dispatch();
      expect(seen).toEqual(["a", "a"]); // not due yet
    } finally {
      raw.close();
    }
  });

  it("resets running rows on startup recovery", async () => {
    const { db, raw } = openTestDatabase();
    try {
      await db.insert(queueJobs).values({
        id: "job-running",
        queue: "case-enrich",
        body: "{}",
        status: "running",
        attempts: 1,
        availableAt: new Date(0),
      });
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 1,
        autoDispatch: false,
        consumer: async () => {},
      });

      await queue.recover();

      const [row] = await db
        .select()
        .from(queueJobs)
        .where(eq(queueJobs.id, "job-running"));
      expect(row?.status).toBe("pending");
    } finally {
      raw.close();
    }
  });

  it("fails after three attempts and stores a bounded diagnostic", async () => {
    const { db, raw } = openTestDatabase();
    try {
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 1,
        autoDispatch: false,
        consumer: async () => {
          throw new Error(`secret boom\n${"x".repeat(2_000)}`);
        },
        retryDelaysMs: [0, 0],
      });

      await queue.send({ value: "a" });
      await queue.dispatch();
      await queue.dispatch();
      await queue.dispatch();

      const [row] = await db.select().from(queueJobs);
      expect(row?.status).toBe("failed");
      expect(row?.attempts).toBe(3);
      expect(row?.lastError).not.toBeNull();
      expect(row?.lastError).not.toContain("\n");
      expect((row?.lastError ?? "").length).toBeLessThanOrEqual(500);
    } finally {
      raw.close();
    }
  });

  it("claims each due job exactly once under concurrent dispatch", async () => {
    const { db, raw } = openTestDatabase();
    try {
      const seen: string[] = [];
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 4,
        autoDispatch: false,
        consumer: async (body) => {
          // Hold the claim long enough for a second dispatcher to race.
          await new Promise((resolve) => setTimeout(resolve, 5));
          seen.push(body.value);
        },
      });

      for (const value of ["a", "b", "c", "d"]) {
        await queue.send({ value });
      }

      await Promise.all([queue.dispatch(), queue.dispatch()]);

      expect(seen.sort()).toEqual(["a", "b", "c", "d"]);
      const rows = await db.select().from(queueJobs);
      expect(rows).toHaveLength(4);
      expect(rows.every((row) => row.status === "done")).toBe(true);
      expect(rows.every((row) => row.attempts === 1)).toBe(true);
    } finally {
      raw.close();
    }
  });

  it("processes a delayed job autonomously through the started loop", async () => {
    const { db, raw } = openTestDatabase();
    try {
      const seen: string[] = [];
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 1,
        autoDispatch: false,
        consumer: async (body) => {
          seen.push(body.value);
        },
      });

      queue.start(5);
      try {
        await queue.send({ value: "late" }, { delaySeconds: 0.05 });
        await waitFor(async () => {
          const [row] = await db.select().from(queueJobs);
          return row?.status === "done";
        });
        expect(seen).toEqual(["late"]);
      } finally {
        queue.stop();
      }
    } finally {
      raw.close();
    }
  });

  it("drains a backlog larger than concurrency through the started loop", async () => {
    const { db, raw } = openTestDatabase();
    try {
      const seen: string[] = [];
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 1,
        autoDispatch: false,
        consumer: async (body) => {
          seen.push(body.value);
        },
      });

      for (const value of ["a", "b", "c"]) {
        await queue.send({ value });
      }

      queue.start(5);
      try {
        await waitFor(async () => {
          const rows = await db.select().from(queueJobs);
          return rows.length === 3 && rows.every((row) => row.status === "done");
        });
        expect(seen.sort()).toEqual(["a", "b", "c"]);
        const rows = await db.select().from(queueJobs);
        expect(rows.every((row) => row.attempts === 1)).toBe(true);
      } finally {
        queue.stop();
      }
    } finally {
      raw.close();
    }
  });

  it("waits for in-flight work on idle", async () => {
    const { db, raw } = openTestDatabase();
    try {
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = false;
      const queue = createDbQueue<{ value: string }>({
        db,
        queue: "case-enrich",
        concurrency: 1,
        autoDispatch: false,
        consumer: async () => {
          started = true;
          await gate;
        },
      });

      await queue.send({ value: "a" });
      const dispatched = queue.dispatch();
      // Give the dispatcher a tick to claim and enter the consumer.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(started).toBe(true);

      let idleResolved = false;
      const idle = queue.idle().then(() => {
        idleResolved = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(idleResolved).toBe(false);

      release?.();
      await dispatched;
      await idle;

      const [row] = await db.select().from(queueJobs);
      expect(row?.status).toBe("done");
    } finally {
      raw.close();
    }
  });
});
