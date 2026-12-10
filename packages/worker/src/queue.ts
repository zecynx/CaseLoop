import { processAttributionMessage } from "@caseloop/core/attribution/consumer";
import {
  processEnrichMessage,
  type EnrichMessageBody,
} from "@caseloop/core/enrich/consumer";
import { processPatrolMessage } from "@caseloop/core/patrol/consumer";
import { processRegressionMessage } from "@caseloop/core/regression/consumer";
import {
  actionServices,
  type ActionServices,
} from "@caseloop/core/runtime/services";
import { buildServices } from "./adapters/cloudflare/services";
import type {
  AttributionQueueMessage,
  Env,
  PatrolQueueMessage,
  RegressionQueueMessage,
} from "./env";

/**
 * Worker queue adapter: routes each Cloudflare queue batch to the matching
 * core consumer. Ack/retry semantics are unchanged from the A1 entrypoint.
 */
export async function handleQueue(
  batch: MessageBatch,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  void ctx;

  const runtime = buildServices(env);
  const db = runtime.db;
  const services: ActionServices = actionServices(runtime);
  // Demo mode replaces this with an in-process fixture fetch; production
  // keeps the global fetch.
  const fetchFn = runtime.fetchFn ?? fetch;

  if (batch.queue === "case-enrich") {
    for (const message of batch.messages) {
      try {
        await processEnrichMessage(
          { db, services, fetchFn },
          message.body as EnrichMessageBody,
        );
        message.ack();
      } catch (error) {
        console.error("enrich: message processing failed", error);
        message.retry();
      }
    }
    return;
  }

  if (batch.queue === "case-patrol") {
    for (const message of batch.messages) {
      try {
        await processPatrolMessage(
          { db, services, fetchFn },
          message.body as PatrolQueueMessage,
        );
        message.ack();
      } catch (error) {
        console.error("patrol: message processing failed", error);
        message.retry();
      }
    }
    return;
  }

  if (batch.queue === "case-attribution") {
    for (const message of batch.messages) {
      try {
        await processAttributionMessage(
          { db, services, fetchFn },
          message.body as AttributionQueueMessage,
        );
        message.ack();
      } catch (error) {
        console.error("attribution: message processing failed", error);
        message.retry();
      }
    }
    return;
  }

  if (batch.queue === "case-regression") {
    for (const message of batch.messages) {
      try {
        await processRegressionMessage(
          { db, services, fetchFn },
          message.body as RegressionQueueMessage,
        );
        message.ack();
      } catch (error) {
        console.error("regression: message processing failed", error);
        message.retry();
      }
    }
    return;
  }

  console.warn(`queue: ignoring unknown queue "${batch.queue}"`);
  for (const message of batch.messages) message.ack();
}
