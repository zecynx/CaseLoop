import { and, asc, eq } from "drizzle-orm";
import { findCase } from "../actions/case";
import {
  captureSnapshotCore,
  type SnapshotDto,
} from "../actions/snapshot";
import { ActionError, type Actor } from "../actions/types";
import { writeAuditLog } from "../audit/log";
import { processAttributionMessage } from "../attribution/consumer";
import { ConnectorError, sanitizeErrorMessage } from "../connector/rest";
import { createDb, type DrizzleDb } from "../db/client";
import { caseEvents, searchConnectors } from "../db/schema";
import type {
  AttributionQueueMessage,
  Env,
  EnrichQueueMessage,
  PatrolQueueMessage,
} from "../env";
import { processPatrolMessage } from "../patrol/consumer";

export interface EnrichMessageBody extends EnrichQueueMessage {}

interface EnrichmentPayload {
  type?: unknown;
  snapshotId?: string;
  itemCount?: number;
}

function systemActor(tenantId: string): Actor {
  return {
    type: "system",
    userId: null,
    tenantId,
    role: null,
    authMethod: "system",
    scopes: ["*"],
  };
}

function parsePayload(raw: string | null): EnrichmentPayload {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object"
      ? (parsed as EnrichmentPayload)
      : {};
  } catch {
    return {};
  }
}

/** Idempotency: a case that already has an enrichment result is done. */
async function hasEnrichmentEvent(
  db: DrizzleDb,
  caseId: string,
): Promise<boolean> {
  const events = await db
    .select({ payload: caseEvents.payload })
    .from(caseEvents)
    .where(
      and(
        eq(caseEvents.caseId, caseId),
        eq(caseEvents.kind, "evidence"),
      ),
    );
  return events.some((event) => parsePayload(event.payload).type === "enrichment");
}

async function writeEnrichmentEvent(
  db: DrizzleDb,
  caseId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.insert(caseEvents).values({
    id: crypto.randomUUID(),
    caseId,
    actorType: "system",
    actorId: null,
    kind: "evidence",
    payload: JSON.stringify(payload),
    createdAt: new Date(),
  });
}

/**
 * Business failures are acked (the case timeline records them), so only
 * unexpected/system errors escape for the queue runtime to retry.
 */
function businessFailure(error: unknown): { code: string; message: string } | null {
  if (error instanceof ActionError) {
    return {
      code: error.code,
      // ActionError messages are codes, never data; sanitizing is idempotent.
      message: sanitizeErrorMessage(error.message, []),
    };
  }
  if (error instanceof ConnectorError) {
    // fetchSearch already scrubbed every credential form from this message.
    return {
      code: error.code,
      message: sanitizeErrorMessage(error.message, []),
    };
  }
  return null;
}

export async function processEnrichMessage(
  env: Env,
  fetchFn: typeof fetch,
  body: EnrichMessageBody,
): Promise<void> {
  const db = createDb(env);

  const caseRow = await findCase(db, body.tenantId, body.caseId);
  if (caseRow === undefined) {
    // Tenant-scoped miss: nothing to enrich and no case to attach an event to.
    console.warn(
      `enrich: case ${body.caseId} not found for tenant ${body.tenantId}`,
    );
    return;
  }

  if (await hasEnrichmentEvent(db, body.caseId)) return;

  // First connector in creation order, per the enrichment spec.
  const [connector] = await db
    .select()
    .from(searchConnectors)
    .where(eq(searchConnectors.tenantId, body.tenantId))
    .orderBy(asc(searchConnectors.createdAt), asc(searchConnectors.id))
    .limit(1);

  if (connector === undefined) {
    await writeEnrichmentEvent(db, body.caseId, {
      type: "enrichment_failed",
      code: "no_connector",
      message: "No search connector is configured",
    });
    return;
  }

  let snapshot: SnapshotDto;
  try {
    snapshot = await captureSnapshotCore(
      { db, env, fetchFn, actor: systemActor(body.tenantId) },
      {
        tenantId: body.tenantId,
        connectorId: connector.id,
        query: caseRow.query,
        caseId: body.caseId,
        trigger: "enrichment",
      },
    );
  } catch (error) {
    const failure = businessFailure(error);
    if (failure !== null) {
      await writeEnrichmentEvent(db, body.caseId, {
        type: "enrichment_failed",
        ...failure,
      });
      return;
    }
    throw error;
  }

  await writeEnrichmentEvent(db, body.caseId, {
    type: "enrichment",
    snapshotId: snapshot.id,
    itemCount: snapshot.items.length,
  });

  // System-agent completion audit; writeAuditLog is best-effort by design.
  await writeAuditLog(db, {
    tenantId: body.tenantId,
    userId: null,
    action: "enrich",
    entity: "case",
    entityId: body.caseId,
    detail: {
      trigger: "enrichment",
      snapshotId: snapshot.id,
      itemCount: snapshot.items.length,
    },
  });
}

export async function handleQueue(
  batch: MessageBatch,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  void ctx;

  if (batch.queue === "case-enrich") {
    for (const message of batch.messages) {
      try {
        await processEnrichMessage(
          env,
          fetch,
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
    const db = createDb(env);
    for (const message of batch.messages) {
      try {
        await processPatrolMessage(
          { db, env, fetchFn: fetch, ai: env.AI },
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
    const db = createDb(env);
    for (const message of batch.messages) {
      try {
        await processAttributionMessage(
          { db, env, fetchFn: fetch, ai: env.AI },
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

  console.warn(`queue: ignoring unknown queue "${batch.queue}"`);
  for (const message of batch.messages) message.ack();
}
