import type {
  AttributionQueueMessage,
  EnrichQueueMessage,
  PatrolQueueMessage,
  RegressionQueueMessage,
} from "@caseloop/core/queues";
import type { ActionEnvironment } from "@caseloop/core/actions/types";
import type {
  ActionServices,
  AiRunner,
  CoreServices,
  JobQueue,
} from "@caseloop/core/runtime/services";
import { createDemoFetch, selectPasswordHasher } from "@caseloop/core";
import type { Env } from "../../env";
import { createDb } from "./db";
import { passwordHasher } from "./passwords";

export type ActionServicesInput =
  | Partial<Env>
  | ActionEnvironment
  | ActionServices
  | undefined;

/** The union of Worker env names and core service names, read defensively. */
interface BindingRecord {
  credentialKey?: string;
  CREDENTIAL_KEY?: string;
  enrichQueue?: JobQueue<EnrichQueueMessage>;
  CASE_ENRICH?: JobQueue<EnrichQueueMessage>;
  patrolQueue?: JobQueue<PatrolQueueMessage>;
  CASE_PATROL?: JobQueue<PatrolQueueMessage>;
  attributionQueue?: JobQueue<AttributionQueueMessage>;
  CASE_ATTRIBUTION?: JobQueue<AttributionQueueMessage>;
  regressionQueue?: JobQueue<RegressionQueueMessage>;
  CASE_REGRESSION?: JobQueue<RegressionQueueMessage>;
  ai?: AiRunner;
  AI?: AiRunner;
}

/**
 * Normalizes a Worker `Env` (or a legacy action environment / test double)
 * into the platform-neutral services the core consumes.
 */
export function actionServices(
  source: ActionServicesInput,
): ActionServices {
  if (source === undefined) return {};
  const record = source as BindingRecord;

  const services: ActionServices = {};

  const credentialKey = record.credentialKey ?? record.CREDENTIAL_KEY;
  if (credentialKey !== undefined) services.credentialKey = credentialKey;

  const enrichQueue = record.enrichQueue ?? record.CASE_ENRICH;
  if (enrichQueue !== undefined) services.enrichQueue = enrichQueue;

  const patrolQueue = record.patrolQueue ?? record.CASE_PATROL;
  if (patrolQueue !== undefined) services.patrolQueue = patrolQueue;

  const attributionQueue =
    record.attributionQueue ?? record.CASE_ATTRIBUTION;
  if (attributionQueue !== undefined) {
    services.attributionQueue = attributionQueue;
  }

  const regressionQueue = record.regressionQueue ?? record.CASE_REGRESSION;
  if (regressionQueue !== undefined) {
    services.regressionQueue = regressionQueue;
  }

  const ai = record.ai ?? record.AI;
  if (ai !== undefined) services.ai = ai;

  return services;
}

/** Builds the runtime services handed to the core HTTP app and consumers. */
export function buildServices(env: Env): CoreServices {
  const demoMode = env.DEMO_MODE === "true";
  return {
    db: createDb(env),
    sessions: env.SESSIONS,
    passwords: selectPasswordHasher(demoMode, passwordHasher),
    config: {
      credentialKey: env.CREDENTIAL_KEY,
      secureCookies: env.COOKIE_SECURE !== "false",
      demoMode,
      demoResetToken: env.DEMO_RESET_TOKEN,
      demoBaseUrl: env.DEMO_BASE_URL,
    },
    queues: {
      enrich: env.CASE_ENRICH,
      patrol: env.CASE_PATROL,
      attribution: env.CASE_ATTRIBUTION,
      regression: env.CASE_REGRESSION,
    },
    ai: env.AI,
    fetchFn:
      demoMode && env.DEMO_BASE_URL !== undefined
        ? createDemoFetch(env.DEMO_BASE_URL)
        : fetch,
  };
}
