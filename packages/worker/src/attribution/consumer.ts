// A1 compatibility wrapper; remove in A2.
import { processAttributionMessage as coreProcessAttributionMessage } from "@caseloop/core/attribution/consumer";
import type {
  Database,
  DrizzleDb,
} from "@caseloop/core/db/database";
import type { AiRunner } from "@caseloop/core/runtime/services";
import {
  actionServices,
  type ActionServicesInput,
} from "../adapters/cloudflare/services";
import type { AttributionQueueMessage, Env } from "../env";

export interface AttributionConsumerDeps {
  /** `DrizzleDb` keeps the unmodified test helper's proxy typed. */
  db: Database | DrizzleDb;
  env: ActionServicesInput;
  fetchFn: typeof fetch;
  ai?: Env["AI"];
}

/** Legacy env-shaped signature used by the existing tests. */
export function processAttributionMessage(
  deps: AttributionConsumerDeps,
  message: AttributionQueueMessage,
): Promise<void> {
  const services = actionServices(deps.env);
  if (deps.ai !== undefined) {
    services.ai = deps.ai as unknown as AiRunner;
  }
  return coreProcessAttributionMessage(
    {
      db: deps.db as unknown as Database,
      services,
      fetchFn: deps.fetchFn,
    },
    message,
  );
}
