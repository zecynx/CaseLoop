// A1 compatibility wrapper; remove in A2.
import { processPatrolMessage as coreProcessPatrolMessage } from "@caseloop/core/patrol/consumer";
import type { Database } from "@caseloop/core/db/database";
import type { AiRunner } from "@caseloop/core/runtime/services";
import {
  actionServices,
  type ActionServicesInput,
} from "../adapters/cloudflare/services";
import type { Env, PatrolQueueMessage } from "../env";

export interface PatrolConsumerDeps {
  db: Database;
  env: ActionServicesInput;
  fetchFn: typeof fetch;
  ai?: Env["AI"];
}

/** Legacy env-shaped signature used by the existing tests. */
export function processPatrolMessage(
  deps: PatrolConsumerDeps,
  message: PatrolQueueMessage,
): Promise<void> {
  const services = actionServices(deps.env);
  if (deps.ai !== undefined) {
    services.ai = deps.ai as unknown as AiRunner;
  }
  return coreProcessPatrolMessage(
    { db: deps.db, services, fetchFn: deps.fetchFn },
    message,
  );
}
