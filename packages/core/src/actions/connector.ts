import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ConnectorError,
  fetchSearch,
  requestTplSchema,
  responseMapSchema,
  type NormalizedItem,
  type RequestTpl,
  type ResponseMap,
} from "../connector/rest";
import {
  CredentialError,
  decryptCredential,
  encryptCredential,
  loadCredentialKey,
  maskAuthConfig,
} from "../crypto/credentials";
import type { Database } from "../db/database";
import { searchConnectors } from "../db/schema";
import type { ActionServices } from "../runtime/services";
import { ActionError, defineAction, type Permission } from "./types";

const CONNECTOR_TYPES = ["generic", "elasticsearch", "solr"] as const;

export type ConnectorType = (typeof CONNECTOR_TYPES)[number];

const authConfigSchema = z.object({
  type: z.enum(["none", "header", "query"]),
  name: z.string(),
  value: z.string(),
});

export type ConnectorAuthConfig = z.infer<typeof authConfigSchema>;

const adminPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const listPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

const testPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
};

const nameSchema = z.string().trim().min(1).max(128);
const endpointSchema = z.string().trim().min(1).max(2048);

const createInput = z.object({
  name: nameSchema,
  type: z.enum(CONNECTOR_TYPES),
  endpoint: endpointSchema,
  authConfig: authConfigSchema,
  requestTpl: requestTplSchema,
  responseMap: responseMapSchema,
});

const listInput = z.object({});

const updateInput = z.object({
  id: z.string().min(1),
  name: nameSchema.optional(),
  type: z.enum(CONNECTOR_TYPES).optional(),
  endpoint: endpointSchema.optional(),
  // Omitted means "keep the stored ciphertext untouched".
  authConfig: authConfigSchema.optional(),
  requestTpl: requestTplSchema.optional(),
  responseMap: responseMapSchema.optional(),
});

const idInput = z.object({
  id: z.string().min(1),
});

const testInput = z.object({
  id: z.string().min(1),
  query: z.string().trim().min(1).max(500),
});

export interface ConnectorDto {
  id: string;
  name: string;
  type: ConnectorType;
  endpoint: string;
  /** Never contains the plaintext credential: value is always "••••". */
  authConfig: ConnectorAuthConfig;
  requestTpl: RequestTpl;
  responseMap: ResponseMap;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConnectorTestOutput {
  ok: boolean;
  itemCount?: number;
  sample?: NormalizedItem[];
  error?: { code: string; message: string };
}

/**
 * Fail closed: a missing key or malformed key material is 503 for every write
 * and for connector.test, per the credential encryption constraint. The key
 * itself is never included in the error.
 */
export async function requireCredentialKey(
  services: ActionServices,
): Promise<CryptoKey> {
  try {
    const key = await loadCredentialKey({
      CREDENTIAL_KEY: services.credentialKey,
    });
    if (key === null) {
      throw new ActionError(503, "encryption_not_configured");
    }
    return key;
  } catch (error) {
    if (error instanceof ActionError) throw error;
    if (error instanceof CredentialError) {
      throw new ActionError(503, "encryption_not_configured");
    }
    throw error;
  }
}

/** Decrypts the stored JSON and validates its shape after decryption. */
export async function decryptAuthConfig(
  key: CryptoKey,
  stored: string,
): Promise<ConnectorAuthConfig> {
  let plaintext: string;
  try {
    plaintext = await decryptCredential(key, stored);
  } catch (error) {
    if (error instanceof CredentialError) {
      // Wrong key or tampered ciphertext: same fail-closed response as an
      // unusable configured key.
      throw new ActionError(503, "encryption_not_configured");
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new ActionError(500, "invalid_connector_config");
  }
  const result = authConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new ActionError(500, "invalid_connector_config");
  }
  return result.data;
}

function parseStored<T>(
  schema: z.ZodType<T>,
  raw: string,
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ActionError(500, "invalid_connector_config");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new ActionError(500, "invalid_connector_config");
  }
  return result.data;
}

function toDto(
  row: typeof searchConnectors.$inferSelect,
  auth: ConnectorAuthConfig,
): ConnectorDto {
  const masked = maskAuthConfig(auth);
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    endpoint: row.endpoint,
    // Preserve the zod-derived literal union; maskAuthConfig widens `type`.
    authConfig: {
      type: auth.type,
      name: masked.name,
      value: masked.value,
    },
    requestTpl: parseStored(requestTplSchema, row.requestTpl),
    responseMap: parseStored(responseMapSchema, row.responseMap),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Tenant-scoped lookup; a foreign id and a missing id are both 404. */
export async function findConnector(
  db: Database,
  tenantId: string,
  id: string,
) {
  const [row] = await db
    .select()
    .from(searchConnectors)
    .where(
      and(
        eq(searchConnectors.id, id),
        eq(searchConnectors.tenantId, tenantId),
      ),
    )
    .limit(1);
  return row;
}

export const createConnectorAction = defineAction<
  z.infer<typeof createInput>,
  ConnectorDto
>({
  name: "connector.create",
  description: "Create a search connector in the current tenant.",
  input: createInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "connector",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const key = await requireCredentialKey(ctx.services);
    const id = crypto.randomUUID();
    const now = new Date();

    await ctx.db.insert(searchConnectors).values({
      id,
      tenantId: ctx.actor.tenantId,
      name: input.name,
      type: input.type,
      endpoint: input.endpoint,
      authConfig: await encryptCredential(
        key,
        JSON.stringify(input.authConfig),
      ),
      requestTpl: JSON.stringify(input.requestTpl),
      responseMap: JSON.stringify(input.responseMap),
      createdAt: now,
      updatedAt: now,
    });

    const row = await findConnector(ctx.db, ctx.actor.tenantId, id);
    if (row === undefined) {
      throw new ActionError(500, "internal_server_error");
    }
    return toDto(row, input.authConfig);
  },
});

export const listConnectorsAction = defineAction<
  z.infer<typeof listInput>,
  ConnectorDto[]
>({
  name: "connector.list",
  description: "List search connectors in the current tenant.",
  input: listInput,
  permission: listPermission,
  trustDefault: "auto",
  audit: { entity: "connector" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select()
      .from(searchConnectors)
      .where(eq(searchConnectors.tenantId, ctx.actor.tenantId))
      .orderBy(desc(searchConnectors.createdAt));

    // Decryption is only needed to know type/name for masking; an empty list
    // works in an environment without a key.
    if (rows.length === 0) return [];
    const key = await requireCredentialKey(ctx.services);
    const auths = await Promise.all(
      rows.map((row) => decryptAuthConfig(key, row.authConfig)),
    );
    return rows.map((row, index) => toDto(row, auths[index]));
  },
});

export const updateConnectorAction = defineAction<
  z.infer<typeof updateInput>,
  ConnectorDto
>({
  name: "connector.update",
  description: "Update a search connector in the current tenant.",
  input: updateInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "connector",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const existing = await findConnector(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (existing === undefined) {
      throw new ActionError(404, "not_found");
    }

    // An update is a write: fail closed even when authConfig is omitted.
    const key = await requireCredentialKey(ctx.services);
    // The auth used for the response is either the caller's replacement or the
    // stored value. When authConfig is omitted, decrypt and validate the stored
    // auth *before* touching the row: otherwise the UPDATE could persist other
    // fields and only then fail to build the response from corrupt ciphertext
    // (partial write). When a replacement is supplied, skip decrypting the old
    // ciphertext entirely — it is unused, and refusing to write would block the
    // only repair path for a corrupt/rotated-auth connector.
    let auth: ConnectorAuthConfig;
    if (input.authConfig === undefined) {
      auth = await decryptAuthConfig(key, existing.authConfig);
    } else {
      auth = input.authConfig;
    }

    const set: {
      updatedAt: Date;
      name?: string;
      type?: ConnectorType;
      endpoint?: string;
      authConfig?: string;
      requestTpl?: string;
      responseMap?: string;
    } = { updatedAt: new Date() };
    if (input.name !== undefined) set.name = input.name;
    if (input.type !== undefined) set.type = input.type;
    if (input.endpoint !== undefined) set.endpoint = input.endpoint;
    if (input.requestTpl !== undefined) {
      set.requestTpl = JSON.stringify(input.requestTpl);
    }
    if (input.responseMap !== undefined) {
      set.responseMap = JSON.stringify(input.responseMap);
    }
    if (input.authConfig !== undefined) {
      set.authConfig = await encryptCredential(
        key,
        JSON.stringify(input.authConfig),
      );
    }

    await ctx.db
      .update(searchConnectors)
      .set(set)
      .where(
        and(
          eq(searchConnectors.id, input.id),
          eq(searchConnectors.tenantId, ctx.actor.tenantId),
        ),
      );

    const updated = await findConnector(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (updated === undefined) {
      throw new ActionError(404, "not_found");
    }

    return toDto(updated, auth);
  },
});

export const deleteConnectorAction = defineAction<
  z.infer<typeof idInput>,
  { ok: true }
>({
  name: "connector.delete",
  description: "Delete a search connector in the current tenant.",
  input: idInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "connector",
    entityId: (_out, input) => input.id,
  },
  handler: async (ctx, input) => {
    const deleted = await ctx.db
      .delete(searchConnectors)
      .where(
        and(
          eq(searchConnectors.id, input.id),
          eq(searchConnectors.tenantId, ctx.actor.tenantId),
        ),
      )
      .returning({ id: searchConnectors.id });

    if (deleted.length === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});

export const testConnectorAction = defineAction<
  z.infer<typeof testInput>,
  ConnectorTestOutput
>({
  name: "connector.test",
  description: "Run a synchronous test search through a connector.",
  input: testInput,
  permission: testPermission,
  trustDefault: "auto",
  audit: {
    entity: "connector",
    entityId: (_out, input) => input.id,
  },
  handler: async (ctx, input) => {
    const row = await findConnector(ctx.db, ctx.actor.tenantId, input.id);
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    const key = await requireCredentialKey(ctx.services);
    const auth = await decryptAuthConfig(key, row.authConfig);

    // Create/update already validated these, but the database is the source of
    // truth here: never hand fetchSearch a config that has not been validated.
    const tplResult = requestTplSchema.safeParse(
      safeJsonParse(row.requestTpl),
    );
    if (!tplResult.success) {
      return {
        ok: false,
        error: {
          code: "invalid_config",
          message: "Stored connector request template is invalid",
        },
      };
    }
    const mapResult = responseMapSchema.safeParse(
      safeJsonParse(row.responseMap),
    );
    if (!mapResult.success) {
      return {
        ok: false,
        error: {
          code: "invalid_config",
          message: "Stored connector response mapping is invalid",
        },
      };
    }

    try {
      const result = await fetchSearch(ctx.fetchFn, {
        endpoint: row.endpoint,
        requestTpl: tplResult.data,
        responseMap: mapResult.data,
        auth,
        query: input.query,
        size: 5,
      });
      return {
        ok: true,
        itemCount: result.items.length,
        sample: result.items,
      };
    } catch (error) {
      if (error instanceof ConnectorError) {
        // fetchSearch has already scrubbed every credential form from this
        // message; surface it as the action's error envelope.
        return {
          ok: false,
          error: { code: error.code, message: error.message },
        };
      }
      throw error;
    }
  },
});

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
