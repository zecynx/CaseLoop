import { and, asc, eq, isNull, lte, or } from "drizzle-orm";
import type { Database } from "../db/database";
import { patrolTasks } from "../db/schema";
import type { PatrolQueueMessage } from "../queues";
import type { JobQueue } from "../runtime/services";

/** The high-frequency dispatcher tick; one patrol run per due task. */
export const PATROL_DISPATCH_CRON = "*/5 * * * *";

/**
 * Cron entry point: find enabled tasks whose next run has arrived, advance
 * `nextRunAt` *before* enqueueing, then send one CASE_PATROL message per task.
 *
 * The optimistic update is deliberate: cron ticks can overlap, and the second
 * tick must observe the task as already scheduled instead of double-firing it.
 *
 * Returns the number of messages successfully enqueued.
 */
export async function dispatchDuePatrolTasks(
  db: Database,
  queue?: JobQueue<PatrolQueueMessage>,
): Promise<number> {
  if (queue === undefined) {
    console.warn("patrol: CASE_PATROL binding missing; dispatch skipped");
    return 0;
  }

  const now = new Date();
  const due = await db
    .select()
    .from(patrolTasks)
    .where(
      and(
        eq(patrolTasks.enabled, true),
        or(
          isNull(patrolTasks.nextRunAt),
          lte(patrolTasks.nextRunAt, now),
        ),
      ),
    )
    .orderBy(asc(patrolTasks.nextRunAt), asc(patrolTasks.createdAt));

  let dispatched = 0;
  for (const task of due) {
    const nextRunAt = new Date(
      now.getTime() + task.intervalMinutes * 60_000,
    );
    await db
      .update(patrolTasks)
      .set({ nextRunAt })
      .where(
        and(
          eq(patrolTasks.id, task.id),
          eq(patrolTasks.tenantId, task.tenantId),
        ),
      );

    try {
      await queue.send({ taskId: task.id, tenantId: task.tenantId });
      dispatched += 1;
    } catch (error) {
      // The schedule has already advanced; log and let the next interval run.
      console.error("patrol: enqueue failed", error);
    }
  }

  return dispatched;
}
