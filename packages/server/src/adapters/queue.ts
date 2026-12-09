import { and, asc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import { queueJobs } from "@caseloop/core/db/schema";
import type { Database, JobQueue } from "@caseloop/core";

const MAX_ATTEMPTS = 3;
const MAX_ERROR_LENGTH = 500;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 5_000];
/** Default autonomous drain cadence; short enough for delayed QJ polls. */
const DEFAULT_DISPATCH_INTERVAL_MS = 500;

export type DbQueueName =
  | "case-enrich"
  | "case-patrol"
  | "case-attribution"
  | "case-regression";

/**
 * A bounded execution gate shared by every queue in the process. The queue
 * counts claimed rows locally, but the limiter is what keeps the total number
 * of consumers running across all four queues at or below `max`.
 */
export interface ConcurrencyLimiter {
  run<T>(task: () => Promise<T>): Promise<T>;
}

export function createLimiter(max: number): ConcurrencyLimiter {
  if (!Number.isInteger(max) || max < 1) {
    throw new Error("limiter max must be a positive integer");
  }

  let active = 0;
  const waiters: (() => void)[] = [];

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active < max) {
        active += 1;
      } else {
        // The releasing task transfers its slot; `active` is unchanged.
        await new Promise<void>((resolve) => waiters.push(resolve));
      }

      try {
        return await task();
      } finally {
        const next = waiters.shift();
        if (next === undefined) {
          active -= 1;
        } else {
          next();
        }
      }
    },
  };
}

export interface DbQueue<T> extends JobQueue<T> {
  dispatch(): Promise<void>;
  idle(): Promise<void>;
  recover(): Promise<void>;
  /** Starts the autonomous drain loop (idempotent). */
  start(intervalMs?: number): void;
  /** Stops the autonomous drain loop; in-flight work still settles. */
  stop(): void;
}

export interface DbQueueOptions<T> {
  db: Database;
  queue: DbQueueName;
  consumer: (body: T) => Promise<void>;
  concurrency: number;
  retryDelaysMs?: number[];
  autoDispatch?: boolean;
  now?: () => Date;
  /** Optional process-wide gate so queues share one concurrency bound. */
  limiter?: ConcurrencyLimiter;
}

type QueueRow = typeof queueJobs.$inferSelect;

/**
 * Bounded, single-line diagnostic. Consumer errors can embed request details;
 * the queue only needs enough to debug, never the full (possibly secret) text.
 */
function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH);
}

/** Default bound per prune statement; keeps each round cheap on SQLite/D1. */
const DEFAULT_PRUNE_CHUNK = 100;

/**
 * Deletes terminal (`done`/`failed`) queue rows older than `before` in bounded
 * chunks. Spec §7.2 keeps finished jobs for retention/debugging, then removes
 * them here; looping keeps a large backlog from locking the table or blowing
 * the bound-parameter limit. Idempotent: a second run over unchanged data is a
 * no-op. Returns the total number of rows deleted.
 */
export async function pruneFinishedQueueJobs(
  db: Database,
  before: Date,
  opts?: { chunkSize?: number },
): Promise<number> {
  const chunkSize = opts?.chunkSize ?? DEFAULT_PRUNE_CHUNK;
  let deleted = 0;

  for (;;) {
    const candidates = await db
      .select({ id: queueJobs.id })
      .from(queueJobs)
      .where(
        and(
          inArray(queueJobs.status, ["done", "failed"]),
          lt(queueJobs.updatedAt, before),
        ),
      )
      .orderBy(asc(queueJobs.updatedAt), asc(queueJobs.id))
      .limit(chunkSize);
    if (candidates.length === 0) break;

    const removed = await db
      .delete(queueJobs)
      .where(
        inArray(
          queueJobs.id,
          candidates.map((candidate) => candidate.id),
        ),
      )
      .returning({ id: queueJobs.id });
    deleted += removed.length;

    if (candidates.length < chunkSize) break;
  }

  return deleted;
}

/**
 * SQLite-backed durable queue. A job is persisted before `send` resolves and
 * survives process restarts; `recover` turns interrupted `running` rows back
 * into `pending` work at startup.
 *
 * Claiming is an optimistic conditional update (`WHERE status = 'pending'`),
 * so two dispatchers racing over the same row cannot both execute it.
 */
export function createDbQueue<T>(opts: DbQueueOptions<T>): DbQueue<T> {
  const {
    db,
    queue,
    consumer,
    concurrency,
    autoDispatch = true,
    now = () => new Date(),
  } = opts;

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("queue concurrency must be a positive integer");
  }

  const retryDelaysMs =
    opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const active = new Set<Promise<void>>();
  let inFlight = 0;
  let runningDispatch: Promise<void> | undefined;
  let loopTimer: NodeJS.Timeout | undefined;

  function retryDelayMs(attempts: number): number {
    const delay = retryDelaysMs[attempts - 1];
    if (delay !== undefined) return delay;
    return retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
  }

  async function claimDue(at: Date): Promise<QueueRow | null> {
    // A bounded retry loop handles the (rare) lost race where another
    // dispatcher claims the selected row between SELECT and UPDATE.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [candidate] = await db
        .select()
        .from(queueJobs)
        .where(
          and(
            eq(queueJobs.queue, queue),
            eq(queueJobs.status, "pending"),
            lte(queueJobs.availableAt, at),
          ),
        )
        .orderBy(asc(queueJobs.availableAt), asc(queueJobs.createdAt))
        .limit(1);
      if (candidate === undefined) return null;

      const [claimed] = await db
        .update(queueJobs)
        .set({
          status: "running",
          attempts: sql`${queueJobs.attempts} + 1`,
          updatedAt: at,
        })
        .where(
          and(
            eq(queueJobs.id, candidate.id),
            eq(queueJobs.status, "pending"),
          ),
        )
        .returning();
      if (claimed !== undefined) return claimed;
    }
    return null;
  }

  async function recordFailure(row: QueueRow, error: unknown): Promise<void> {
    const at = now();
    const message = sanitizeError(error);
    if (row.attempts < MAX_ATTEMPTS) {
      await db
        .update(queueJobs)
        .set({
          status: "pending",
          availableAt: new Date(at.getTime() + retryDelayMs(row.attempts)),
          lastError: message,
          updatedAt: at,
        })
        .where(eq(queueJobs.id, row.id));
      return;
    }

    await db
      .update(queueJobs)
      .set({ status: "failed", lastError: message, updatedAt: at })
      .where(eq(queueJobs.id, row.id));
  }

  async function run(row: QueueRow): Promise<void> {
    try {
      const body = JSON.parse(row.body) as T;
      await consumer(body);
      await db
        .update(queueJobs)
        .set({ status: "done", lastError: null, updatedAt: now() })
        .where(eq(queueJobs.id, row.id));
    } catch (error) {
      console.error(
        `queue ${queue}: job ${row.id} failed (attempt ${row.attempts}): ${sanitizeError(error)}`,
      );
      await recordFailure(row, error);
    }
  }

  async function execute(row: QueueRow): Promise<void> {
    if (opts.limiter === undefined) {
      await run(row);
      return;
    }
    await opts.limiter.run(() => run(row));
  }

  /**
   * Drains due work wave by wave until `claimDue` returns null, so a backlog
   * larger than `concurrency` is fully resumed instead of stalling after one
   * wave. Concurrent `dispatch()` calls join the same drain.
   */
  async function drain(): Promise<void> {
    for (;;) {
      const batch: Promise<void>[] = [];

      while (inFlight < concurrency) {
        // Reserve the slot before awaiting the claim so a concurrent caller
        // observes the reservation instead of over-claiming.
        inFlight += 1;
        let row: QueueRow | null;
        try {
          row = await claimDue(now());
        } catch (error) {
          inFlight -= 1;
          await Promise.allSettled(batch);
          throw error;
        }
        if (row === null) {
          inFlight -= 1;
          break;
        }

        const task = execute(row).finally(() => {
          inFlight -= 1;
          active.delete(task);
        });
        active.add(task);
        batch.push(task);
      }

      if (batch.length === 0) return;
      await Promise.allSettled(batch);
    }
  }

  function dispatch(): Promise<void> {
    runningDispatch ??= drain().finally(() => {
      runningDispatch = undefined;
    });
    return runningDispatch;
  }

  async function idle(): Promise<void> {
    // `runningDispatch` covers the gap between drain waves; `inFlight` covers
    // a reserved slot whose task is not attached yet.
    while (
      runningDispatch !== undefined ||
      inFlight > 0 ||
      active.size > 0
    ) {
      if (runningDispatch !== undefined) {
        await runningDispatch.catch(() => {});
      } else if (active.size > 0) {
        await Promise.allSettled([...active]);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  return {
    async send(body, options) {
      const at = now();
      const delaySeconds = options?.delaySeconds ?? 0;
      await db.insert(queueJobs).values({
        id: crypto.randomUUID(),
        queue,
        body: JSON.stringify(body),
        status: "pending",
        attempts: 0,
        availableAt: new Date(at.getTime() + delaySeconds * 1_000),
        lastError: null,
        createdAt: at,
        updatedAt: at,
      });

      if (autoDispatch) {
        void dispatch().catch((error) => {
          console.error(
            `queue ${queue}: auto-dispatch failed: ${sanitizeError(error)}`,
          );
        });
      }
    },

    dispatch,
    idle,

    start(intervalMs = DEFAULT_DISPATCH_INTERVAL_MS) {
      if (loopTimer !== undefined) return;
      if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new Error("queue interval must be a positive number");
      }

      const tick = () => {
        void dispatch().catch((error: unknown) => {
          console.error(
            `queue ${queue}: periodic dispatch failed: ${sanitizeError(error)}`,
          );
        });
      };

      // Process already-due rows immediately, then keep polling for delayed
      // and retry rows whose `availableAt` has not arrived yet.
      tick();
      loopTimer = setInterval(tick, intervalMs);
      loopTimer.unref?.();
    },

    stop() {
      if (loopTimer === undefined) return;
      clearInterval(loopTimer);
      loopTimer = undefined;
    },

    async recover() {
      await db
        .update(queueJobs)
        .set({ status: "pending", updatedAt: now() })
        .where(
          and(eq(queueJobs.queue, queue), eq(queueJobs.status, "running")),
        );
    },
  };
}
