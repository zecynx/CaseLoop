// A1 compatibility wrapper; remove in A2.
import {
  processEnrichMessage as coreProcessEnrichMessage,
  type EnrichMessageBody,
} from "@caseloop/core/enrich/consumer";
import { processAttributionMessage as coreProcessAttributionMessage } from "@caseloop/core/attribution/consumer";
import { processPatrolMessage as coreProcessPatrolMessage } from "@caseloop/core/patrol/consumer";
import { processRegressionMessage as coreProcessRegressionMessage } from "@caseloop/core/regression/consumer";
import type { ActionServices } from "@caseloop/core/runtime/services";
import { actionServices } from "../adapters/cloudflare/services";
import { createDb } from "../db/client";
import type {
  AttributionQueueMessage,
  Env,
  PatrolQueueMessage,
  RegressionQueueMessage,
} from "../env";

export type { EnrichMessageBody } from "@caseloop/core/enrich/consumer";

/** Legacy env-shaped signature used by the existing tests. */
export async function processEnrichMessage(
  env: Env,
  fetchFn: typeof fetch,
  body: EnrichMessageBody,
): Promise<void> {
  await coreProcessEnrichMessage(
    { db: createDb(env), services: actionServices(env), fetchFn },
    body,
  );
}

export async function handleQueue(
  batch: MessageBatch,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  void ctx;

  const db = createDb(env);
  const services: ActionServices = actionServices(env);

  if (batch.queue === "case-enrich") {
    for (const message of batch.messages) {
      try {
        await coreProcessEnrichMessage(
          { db, services, fetchFn: fetch },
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
        await coreProcessPatrolMessage(
          { db, services, fetchFn: fetch },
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
        await coreProcessAttributionMessage(
          { db, services, fetchFn: fetch },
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
        await coreProcessRegressionMessage(
          { db, services, fetchFn: fetch },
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
