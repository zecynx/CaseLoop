import { dispatchDuePatrolTasks } from "@caseloop/core/cron/patrol-dispatch";
import { runSnapshotRetention } from "@caseloop/core/cron/cleanup";
import type { CoreServices, Database } from "@caseloop/core";
import { pruneFinishedQueueJobs } from "./queue";

/** Snapshot retention runs once an hour at minute 23. */
export const SNAPSHOT_RETENTION_CRON = "23 * * * *";
/** Patrol tasks are dispatched every five minutes. */
export const PATROL_DISPATCH_CRON = "*/5 * * * *";

/** Finished queue rows are kept for seven days before pruning. */
const QUEUE_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

function parseField(field: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(field)) {
    throw new Error(`unsupported cron ${name} field: ${field}`);
  }
  const value = Number.parseInt(field, 10);
  if (value < min || value > max) {
    throw new Error(`cron ${name} out of range: ${field}`);
  }
  return value;
}

function parseStep(field: string): number {
  const match = /^\*\/(\d+)$/.exec(field);
  if (match === null) {
    throw new Error(`unsupported cron minute field: ${field}`);
  }
  const step = Number.parseInt(match[1]!, 10);
  if (step < 1 || step > 59) {
    throw new Error(`cron step out of range: ${field}`);
  }
  return step;
}

function assertWildcard(field: string, name: string): void {
  if (field !== "*") {
    throw new Error(`unsupported cron ${name} field: ${field}`);
  }
}

/**
 * Next execution strictly after `now` (UTC) for the three cron shapes the Node
 * runtime uses. Unsupported or malformed expressions throw instead of silently
 * scheduling nothing.
 *
 * Supported:
 *   `M * * * *`     every hour at minute M
 *   `M H * * *`     every day at H:M
 *   `*\/N * * * *`  every N minutes
 */
export function nextRun(cron: string, now: Date): Date {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`invalid cron expression: ${cron}`);
  }

  const [minuteField, hourField, dayField, monthField, weekdayField] = fields;
  assertWildcard(dayField!, "day-of-month");
  assertWildcard(monthField!, "month");
  assertWildcard(weekdayField!, "day-of-week");

  // */N * * * *
  if (minuteField!.startsWith("*/")) {
    assertWildcard(hourField!, "hour");
    const step = parseStep(minuteField!);
    const candidate = new Date(now);
    candidate.setUTCSeconds(0, 0);
    // The next whole minute, then forward to the next multiple of the step.
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
    while (candidate.getUTCMinutes() % step !== 0) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
    }
    return candidate;
  }

  const minute = parseField(minuteField!, "minute", 0, 59);

  // M * * * *
  if (hourField === "*") {
    const candidate = new Date(now);
    candidate.setUTCSeconds(0, 0);
    candidate.setUTCMinutes(minute);
    if (candidate.getTime() <= now.getTime()) {
      candidate.setUTCHours(candidate.getUTCHours() + 1);
    }
    return candidate;
  }

  // M H * * *
  const hour = parseField(hourField!, "hour", 0, 23);
  const candidate = new Date(now);
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCHours(hour, minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate;
}

export interface Scheduler {
  stop(): void;
}

export interface SchedulerOptions {
  db: Database;
  queues: CoreServices["queues"];
  now?: () => Date;
}

/**
 * Arms the two periodic core jobs in-process. Each run rearms itself from the
 * wall clock, so a long run only shifts the next tick; `stop()` clears both
 * timers. Startup recovery is bootstrap's job, not the scheduler's.
 */
export function startScheduler(opts: SchedulerOptions): Scheduler {
  const now = opts.now ?? (() => new Date());
  const timers = new Set<NodeJS.Timeout>();
  let stopped = false;

  function arm(cron: string, run: () => Promise<unknown>): void {
    if (stopped) return;

    const at = nextRun(cron, now());
    const delay = Math.max(0, at.getTime() - now().getTime());
    const timer = setTimeout(() => {
      timers.delete(timer);
      void (async () => {
        try {
          await run();
        } catch (error) {
          console.error(`scheduler: ${cron} run failed`, error);
        } finally {
          arm(cron, run);
        }
      })();
    }, delay);
    timer.unref?.();
    timers.add(timer);
  }

  arm(SNAPSHOT_RETENTION_CRON, async () => {
    await runSnapshotRetention(opts.db);
    await pruneFinishedQueueJobs(
      opts.db,
      new Date(now().getTime() - QUEUE_JOB_RETENTION_MS),
    );
  });
  arm(PATROL_DISPATCH_CRON, () =>
    dispatchDuePatrolTasks(opts.db, opts.queues.patrol),
  );

  return {
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
