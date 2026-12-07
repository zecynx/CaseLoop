import { and, desc, eq, isNull, or } from "drizzle-orm";
import { eventActor, findCase } from "../actions/case";
import {
  decryptAuthConfig,
  findConnector,
  requireCredentialKey,
} from "../actions/connector";
import { ActionError, type Actor } from "../actions/types";
import {
  fetchSearch,
  requestTplSchema,
  responseMapSchema,
  type NormalizedItem,
} from "../connector/rest";
import type { Database } from "../db/database";
import { caseEvents, cases, snapshots } from "../db/schema";
import type { ActionServices } from "../runtime/services";
import {
  computeDiff,
  truncateRaw,
  type DiffSummary,
} from "./snapshot-diff";

/** Raw responses are capped at 256 KiB per the snapshot retention spec. */
export const RAW_JSON_CAP_BYTES = 262_144;

const SNAPSHOT_FETCH_SIZE = 20;

export const SNAPSHOT_TRIGGERS = [
  "manual",
  "enrichment",
  "patrol",
  "regression",
] as const;

export type SnapshotTrigger = (typeof SNAPSHOT_TRIGGERS)[number];

export interface SnapshotDto {
  id: string;
  tenantId: string;
  caseId: string | null;
  connectorId: string;
  query: string;
  items: NormalizedItem[];
  rawJson: string | null;
  truncated: boolean;
  diffSummary: DiffSummary | null;
  trigger: SnapshotTrigger;
  createdAt: Date;
}

export interface CaptureSnapshotDeps {
  db: Database;
  services: ActionServices;
  fetchFn?: typeof fetch;
  /**
   * Timeline actor for the case event. Actions pass their caller; background
   * agents omit it and the event is attributed to the system.
   */
  actor?: Actor;
}

export interface CaptureSnapshotInput {
  tenantId: string;
  connectorId: string;
  query: string;
  caseId?: string;
  trigger: SnapshotTrigger;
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

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function parseItems(raw: string): NormalizedItem[] {
  const parsed = safeJsonParse(raw);
  return Array.isArray(parsed) ? (parsed as NormalizedItem[]) : [];
}

export function parseDiffSummary(raw: string | null): DiffSummary | null {
  if (raw === null) return null;
  const parsed = safeJsonParse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as DiffSummary;
}

/**
 * Previous snapshot in the same diff group. `caseId: null` is a first-class
 * group key, so the lookup uses `IS NULL` rather than equality.
 */
async function findPreviousSnapshot(
  db: Database,
  tenantId: string,
  caseId: string | undefined,
  connectorId: string,
  query: string,
) {
  const [row] = await db
    .select()
    .from(snapshots)
    .where(
      and(
        eq(snapshots.tenantId, tenantId),
        eq(snapshots.connectorId, connectorId),
        eq(snapshots.query, query),
        caseId === undefined
          ? isNull(snapshots.caseId)
          : eq(snapshots.caseId, caseId),
      ),
    )
    .orderBy(desc(snapshots.createdAt), desc(snapshots.id))
    .limit(1);
  return row;
}

/**
 * Shared capture path for the `snapshot.capture` action and the enrichment
 * queue consumer: decrypt → fetchSearch → truncate → diff → insert snapshot
 * (+ case timeline event when the capture belongs to a case).
 */
export async function captureSnapshotCore(
  deps: CaptureSnapshotDeps,
  input: CaptureSnapshotInput,
): Promise<SnapshotDto> {
  const { db } = deps;
  const fetchFn = deps.fetchFn ?? fetch;
  const actor = deps.actor ?? systemActor(input.tenantId);

  const connector = await findConnector(db, input.tenantId, input.connectorId);
  if (connector === undefined) {
    throw new ActionError(404, "not_found");
  }

  // Validate the case before spending a fetch (and before writing anything).
  if (input.caseId !== undefined) {
    const caseRow = await findCase(db, input.tenantId, input.caseId);
    if (caseRow === undefined) {
      throw new ActionError(404, "not_found");
    }
  }

  const key = await requireCredentialKey(deps.services);
  const auth = await decryptAuthConfig(key, connector.authConfig);

  // The database is the source of truth; never hand fetchSearch a config that
  // has not been validated.
  const tplResult = requestTplSchema.safeParse(
    safeJsonParse(connector.requestTpl),
  );
  if (!tplResult.success) {
    throw new ActionError(500, "invalid_connector_config");
  }
  const mapResult = responseMapSchema.safeParse(
    safeJsonParse(connector.responseMap),
  );
  if (!mapResult.success) {
    throw new ActionError(500, "invalid_connector_config");
  }

  const result = await fetchSearch(fetchFn, {
    endpoint: connector.endpoint,
    requestTpl: tplResult.data,
    responseMap: mapResult.data,
    auth,
    query: input.query,
    size: SNAPSHOT_FETCH_SIZE,
  });

  const previous = await findPreviousSnapshot(
    db,
    input.tenantId,
    input.caseId,
    input.connectorId,
    input.query,
  );
  const diffSummary =
    previous === undefined
      ? null
      : computeDiff(parseItems(previous.items), result.items);

  const id = crypto.randomUUID();
  const now = new Date();
  const raw = truncateRaw(result.rawJson, RAW_JSON_CAP_BYTES);
  const row: typeof snapshots.$inferInsert = {
    id,
    tenantId: input.tenantId,
    caseId: input.caseId ?? null,
    connectorId: input.connectorId,
    query: input.query,
    items: JSON.stringify(result.items),
    rawJson: raw.text,
    truncated: raw.truncated,
    diffSummary: diffSummary === null ? null : JSON.stringify(diffSummary),
    trigger: input.trigger,
    createdAt: now,
  };

  const caseId = input.caseId;
  if (caseId === undefined) {
    await db.insert(snapshots).values(row);
  } else {
    // Same batch pattern as the case timeline writes: the snapshot, its
    // timeline event, and the case's updatedAt land together.
    await db.unitOfWork((tx) => [
      tx.insert(snapshots).values(row),
      tx.insert(caseEvents).values({
        id: crypto.randomUUID(),
        caseId,
        ...eventActor(actor),
        kind: "snapshot",
        payload: JSON.stringify({
          snapshotId: id,
          connectorId: input.connectorId,
          query: input.query,
          trigger: input.trigger,
        }),
        createdAt: now,
      }),
      tx
        .update(cases)
        .set({ updatedAt: now })
        .where(eq(cases.id, caseId)),
    ]);
  }

  return {
    id,
    tenantId: input.tenantId,
    caseId: input.caseId ?? null,
    connectorId: input.connectorId,
    query: input.query,
    items: result.items,
    rawJson: raw.text,
    truncated: raw.truncated,
    diffSummary,
    trigger: input.trigger,
    createdAt: now,
  };
}
