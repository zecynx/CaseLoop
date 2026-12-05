import { and, desc, eq, isNull, lt, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  ConnectorError,
  fetchSearch,
  requestTplSchema,
  responseMapSchema,
  type NormalizedItem,
} from "../connector/rest";
import type { DrizzleDb } from "../db/client";
import { caseEvents, cases, snapshots } from "../db/schema";
import {
  computeDiff,
  truncateRaw,
  type DiffSummary,
} from "../domain/snapshot-diff";
import { eventActor, findCase } from "./case";
import {
  decryptAuthConfig,
  findConnector,
  requireCredentialKey,
} from "./connector";
import { ActionError, defineAction, type Permission } from "./types";

export const SNAPSHOT_PAGE_SIZE = 50;
/** Raw responses are capped at 256 KiB per the snapshot retention spec. */
export const RAW_JSON_CAP_BYTES = 262_144;

const SNAPSHOT_FETCH_SIZE = 20;

const TRIGGERS = [
  "manual",
  "enrichment",
  "patrol",
  "regression",
] as const;

type SnapshotTrigger = (typeof TRIGGERS)[number];

const writePermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

const readPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

const captureInput = z.object({
  connectorId: z.string().min(1),
  query: z.string().trim().min(1).max(500),
  caseId: z.string().min(1).optional(),
  trigger: z.enum(TRIGGERS).default("manual"),
});

const listInput = z.object({
  caseId: z.string().min(1).optional(),
  connectorId: z.string().min(1).optional(),
  // `<unix-seconds>:<row-id>` — the id breaks ties within the same second.
  cursor: z
    .string()
    .regex(/^\d{1,10}:.+$/)
    .optional(),
});

const getInput = z.object({
  id: z.string().min(1),
});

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

export interface SnapshotListOutput {
  rows: SnapshotDto[];
  nextCursor?: string;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseItems(raw: string): NormalizedItem[] {
  const parsed = safeJsonParse(raw);
  return Array.isArray(parsed) ? (parsed as NormalizedItem[]) : [];
}

function parseDiffSummary(raw: string | null): DiffSummary | null {
  if (raw === null) return null;
  const parsed = safeJsonParse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed as DiffSummary;
}

function serializeSnapshot(
  row: typeof snapshots.$inferSelect,
): SnapshotDto {
  return {
    id: row.id,
    tenantId: row.tenantId,
    caseId: row.caseId,
    connectorId: row.connectorId,
    query: row.query,
    items: parseItems(row.items),
    rawJson: row.rawJson,
    truncated: row.truncated,
    diffSummary: parseDiffSummary(row.diffSummary),
    trigger: row.trigger,
    createdAt: row.createdAt,
  };
}

function cursorCondition(cursor: string): SQL | undefined {
  const separator = cursor.indexOf(":");
  const createdAt = new Date(Number(cursor.slice(0, separator)) * 1_000);
  const id = cursor.slice(separator + 1);
  return or(
    lt(snapshots.createdAt, createdAt),
    and(eq(snapshots.createdAt, createdAt), lt(snapshots.id, id)),
  );
}

/**
 * Previous snapshot in the same diff group. `caseId: null` is a first-class
 * group key, so the lookup uses `IS NULL` rather than equality.
 */
async function findPreviousSnapshot(
  db: DrizzleDb,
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

function connectorActionError(error: ConnectorError): ActionError {
  // A stored config that fails validation is an internal data problem; fetch,
  // HTTP, JSON, and mapping failures are upstream errors.
  const status = error.code === "invalid_config" ? 500 : 502;
  return new ActionError(status, error.code);
}

export const captureSnapshotAction = defineAction<
  z.infer<typeof captureInput>,
  SnapshotDto
>({
  name: "snapshot.capture",
  description: "Replay a query through a connector and store the result snapshot.",
  input: captureInput,
  permission: writePermission,
  trustDefault: "auto",
  audit: {
    entity: "snapshot",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const tenantId = ctx.actor.tenantId;

    const connector = await findConnector(
      ctx.db,
      tenantId,
      input.connectorId,
    );
    if (connector === undefined) {
      throw new ActionError(404, "not_found");
    }

    // Validate the case before spending a fetch (and before writing anything).
    if (input.caseId !== undefined) {
      const caseRow = await findCase(ctx.db, tenantId, input.caseId);
      if (caseRow === undefined) {
        throw new ActionError(404, "not_found");
      }
    }

    const key = await requireCredentialKey(ctx.env);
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

    let result: Awaited<ReturnType<typeof fetchSearch>>;
    try {
      result = await fetchSearch(ctx.fetchFn, {
        endpoint: connector.endpoint,
        requestTpl: tplResult.data,
        responseMap: mapResult.data,
        auth,
        query: input.query,
        size: SNAPSHOT_FETCH_SIZE,
      });
    } catch (error) {
      if (error instanceof ConnectorError) {
        throw connectorActionError(error);
      }
      throw error;
    }

    const previous = await findPreviousSnapshot(
      ctx.db,
      tenantId,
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
      tenantId,
      caseId: input.caseId ?? null,
      connectorId: input.connectorId,
      query: input.query,
      items: JSON.stringify(result.items),
      rawJson: raw.text,
      truncated: raw.truncated,
      diffSummary:
        diffSummary === null ? null : JSON.stringify(diffSummary),
      trigger: input.trigger,
      createdAt: now,
    };

    if (input.caseId === undefined) {
      await ctx.db.insert(snapshots).values(row);
    } else {
      // Same batch pattern as the case timeline writes: the snapshot, its
      // timeline event, and the case's updatedAt land together.
      await ctx.db.batch([
        ctx.db.insert(snapshots).values(row),
        ctx.db.insert(caseEvents).values({
          id: crypto.randomUUID(),
          caseId: input.caseId,
          ...eventActor(ctx.actor),
          kind: "snapshot",
          payload: JSON.stringify({
            snapshotId: id,
            connectorId: input.connectorId,
            query: input.query,
            trigger: input.trigger,
          }),
          createdAt: now,
        }),
        ctx.db
          .update(cases)
          .set({ updatedAt: now })
          .where(eq(cases.id, input.caseId)),
      ]);
    }

    return {
      id,
      tenantId,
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
  },
});

export const listSnapshotsAction = defineAction<
  z.infer<typeof listInput>,
  SnapshotListOutput
>({
  name: "snapshot.list",
  description: "List snapshots in the current tenant.",
  input: listInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: { entity: "snapshot" },
  handler: async (ctx, input) => {
    const conditions: SQL[] = [eq(snapshots.tenantId, ctx.actor.tenantId)];
    if (input.caseId !== undefined) {
      conditions.push(eq(snapshots.caseId, input.caseId));
    }
    if (input.connectorId !== undefined) {
      conditions.push(eq(snapshots.connectorId, input.connectorId));
    }
    if (input.cursor !== undefined) {
      const condition = cursorCondition(input.cursor);
      if (condition !== undefined) {
        conditions.push(condition);
      }
    }

    // One extra row tells us whether another page exists without a COUNT.
    const rows = await ctx.db
      .select()
      .from(snapshots)
      .where(and(...conditions))
      .orderBy(desc(snapshots.createdAt), desc(snapshots.id))
      .limit(SNAPSHOT_PAGE_SIZE + 1);

    const page = rows.slice(0, SNAPSHOT_PAGE_SIZE);
    const last = page[page.length - 1];

    return {
      rows: page.map((row) => serializeSnapshot(row)),
      ...(rows.length > SNAPSHOT_PAGE_SIZE && last !== undefined
        ? {
            nextCursor: `${Math.floor(last.createdAt.getTime() / 1_000)}:${last.id}`,
          }
        : {}),
    };
  },
});

export const getSnapshotAction = defineAction<
  z.infer<typeof getInput>,
  SnapshotDto
>({
  name: "snapshot.get",
  description: "Get one snapshot including its raw response.",
  input: getInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: { entity: "snapshot", entityId: (out) => out.id },
  handler: async (ctx, input) => {
    const [row] = await ctx.db
      .select()
      .from(snapshots)
      .where(
        and(
          eq(snapshots.id, input.id),
          eq(snapshots.tenantId, ctx.actor.tenantId),
        ),
      )
      .limit(1);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }
    return serializeSnapshot(row);
  },
});
