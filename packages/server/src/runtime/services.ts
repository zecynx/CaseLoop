import { processAttributionMessage } from "@caseloop/core/attribution/consumer";
import { processEnrichMessage } from "@caseloop/core/enrich/consumer";
import { processPatrolMessage } from "@caseloop/core/patrol/consumer";
import { processRegressionMessage } from "@caseloop/core/regression/consumer";
import {
  actionServices,
  type AttributionQueueMessage,
  type CoreServices,
  type Database,
  type EnrichQueueMessage,
  type PatrolQueueMessage,
  type RegressionQueueMessage,
  type SessionStore,
} from "@caseloop/core";
import { createPasswordHasher } from "../adapters/passwords";
import {
  createDbQueue,
  createLimiter,
  type DbQueue,
} from "../adapters/queue";
import type { ServerConfig } from "../config";

export interface ServerQueues {
  enrich: DbQueue<EnrichQueueMessage>;
  patrol: DbQueue<PatrolQueueMessage>;
  attribution: DbQueue<AttributionQueueMessage>;
  regression: DbQueue<RegressionQueueMessage>;
}

export interface ServerRuntime {
  services: CoreServices;
  queues: ServerQueues;
}

/**
 * Builds the core services object for the Node SQLite runtime and wires the
 * four durable queues to their core consumers.
 *
 * Every queue shares one limiter, so `QUEUE_CONCURRENCY` bounds the total
 * number of consumers running across all four queues, not each queue alone.
 * `fetchFn` is injectable for tests; production always defaults to `fetch`.
 */
export function buildRuntime(
  config: ServerConfig,
  db: Database,
  sessions: SessionStore,
  fetchFn: typeof fetch = fetch,
): ServerRuntime {
  const services: CoreServices = {
    db,
    sessions,
    passwords: createPasswordHasher(),
    config: {
      credentialKey: config.credentialKey,
      secureCookies: config.cookieSecure,
    },
    queues: {},
    fetchFn,
  };

  // Resolved per message so the consumers observe the queues after they are
  // assigned below (regression and attribution can enqueue follow-up work).
  const actions = () => actionServices(services);
  const limiter = createLimiter(config.queueConcurrency);

  const enrich = createDbQueue<EnrichQueueMessage>({
    db,
    queue: "case-enrich",
    concurrency: config.queueConcurrency,
    limiter,
    consumer: (body) =>
      processEnrichMessage({ db, services: actions(), fetchFn }, body),
  });

  const patrol = createDbQueue<PatrolQueueMessage>({
    db,
    queue: "case-patrol",
    concurrency: config.queueConcurrency,
    limiter,
    consumer: (body) =>
      processPatrolMessage({ db, services: actions(), fetchFn }, body),
  });

  const attribution = createDbQueue<AttributionQueueMessage>({
    db,
    queue: "case-attribution",
    concurrency: config.queueConcurrency,
    limiter,
    consumer: (body) =>
      processAttributionMessage({ db, services: actions(), fetchFn }, body),
  });

  const regression = createDbQueue<RegressionQueueMessage>({
    db,
    queue: "case-regression",
    concurrency: config.queueConcurrency,
    limiter,
    consumer: (body) =>
      processRegressionMessage({ db, services: actions(), fetchFn }, body),
  });

  const queues: ServerQueues = { enrich, patrol, attribution, regression };
  services.queues = queues;
  return { services, queues };
}
