// A1 compatibility wrapper; remove in A2.
import { dispatchDuePatrolTasks as coreDispatchDuePatrolTasks } from "@caseloop/core/cron/patrol-dispatch";
import type { Database } from "@caseloop/core/db/database";
import type { Env } from "../env";

export { PATROL_DISPATCH_CRON } from "@caseloop/core/cron/patrol-dispatch";

/** Legacy env-shaped signature used by the worker scheduled handler. */
export function dispatchDuePatrolTasks(
  db: Database,
  env: Env,
): Promise<number> {
  return coreDispatchDuePatrolTasks(db, env.CASE_PATROL);
}
