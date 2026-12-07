import type { ActionServices, JobQueue } from "@caseloop/core/runtime/services";
import type {
  AttributionQueueMessage,
  EnrichQueueMessage,
  PatrolQueueMessage,
} from "@caseloop/core/queues";
import type { ActionEnvironment } from "../../actions/types";
import type { Env } from "../../env";

type Source = Partial<Env> & Partial<ActionEnvironment> & Partial<ActionServices>;

/**
 * Normalizes a Worker `Env` (or a legacy action environment / test double)
 * into the platform-neutral services the core consumes.
 */
export function actionServices(source: Source | undefined): ActionServices {
  if (source === undefined) return {};

  const services: ActionServices = {};

  const credentialKey = source.credentialKey ?? source.CREDENTIAL_KEY;
  if (credentialKey !== undefined) services.credentialKey = credentialKey;

  const enrichQueue = source.enrichQueue ?? source.CASE_ENRICH;
  if (enrichQueue !== undefined) {
    services.enrichQueue = enrichQueue as JobQueue<EnrichQueueMessage>;
  }

  const patrolQueue = source.patrolQueue ?? source.CASE_PATROL;
  if (patrolQueue !== undefined) {
    services.patrolQueue = patrolQueue as JobQueue<PatrolQueueMessage>;
  }

  const attributionQueue = source.attributionQueue ?? source.CASE_ATTRIBUTION;
  if (attributionQueue !== undefined) {
    services.attributionQueue =
      attributionQueue as JobQueue<AttributionQueueMessage>;
  }

  const ai = source.ai ?? source.AI;
  if (ai !== undefined) {
    services.ai = {
      run: (model, inputs) => ai.run(model as never, inputs as never),
    };
  }

  return services;
}
