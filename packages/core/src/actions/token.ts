import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  API_TOKEN_PREFIX,
  generateToken,
  hashApiToken,
} from "../auth/token";
import { apiTokens } from "../db/schema";
import {
  parseScopes,
  SCOPE_PATTERN,
  serializeScopes,
} from "./scopes";
import { ActionError, defineAction, type Permission } from "./types";

export const API_TOKEN_LIMIT = 20;

const tokenPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member"],
  sessionOnly: true,
};

const createInput = z.object({
  name: z.string().trim().min(1).max(64),
  scopes: z.array(z.string().regex(SCOPE_PATTERN)).optional(),
});

const listInput = z.object({});

const revokeInput = z.object({
  id: z.string().min(1),
});

export interface TokenSummary {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

/**
 * Insert only when the tenant is still under the token limit. The count and the
 * insert are one statement, so two concurrent creates cannot both observe 19.
 */
export const createTokenAction = defineAction<
  z.infer<typeof createInput>,
  { id: string; name: string; prefix: string; token: string }
>({
  name: "token.create",
  description: "Create an API token for the current tenant.",
  input: createInput,
  permission: tokenPermission,
  trustDefault: "confirm",
  audit: {
    entity: "api_token",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const actor = ctx.actor;
    if (actor.userId === null) {
      throw new ActionError(401, "unauthorized");
    }

    const id = crypto.randomUUID();
    const token = `${API_TOKEN_PREFIX}${generateToken()}`;
    const prefix = token.slice(0, 10);
    const tokenHash = await hashApiToken(token);
    const scopes = serializeScopes(input.scopes);

    const result = await ctx.db.runSql(sql`
      INSERT INTO api_tokens (id, tenant_id, user_id, name, scopes, prefix, token_hash)
      SELECT ${id}, ${actor.tenantId}, ${actor.userId}, ${input.name},
             ${scopes}, ${prefix}, ${tokenHash}
      WHERE (
        SELECT COUNT(*) FROM api_tokens
        WHERE tenant_id = ${actor.tenantId} AND revoked_at IS NULL
      ) < ${API_TOKEN_LIMIT}
    `);
    if (result.changes === 0) {
      throw new ActionError(429, "token_limit");
    }

    // The plaintext token is returned exactly once and never persisted.
    return { id, name: input.name, prefix, token };
  },
});

export const listTokensAction = defineAction<
  z.infer<typeof listInput>,
  TokenSummary[]
>({
  name: "token.list",
  description: "List API tokens for the current tenant.",
  input: listInput,
  permission: tokenPermission,
  trustDefault: "auto",
  audit: { entity: "api_token" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        prefix: apiTokens.prefix,
        scopes: apiTokens.scopes,
        createdAt: apiTokens.createdAt,
        lastUsedAt: apiTokens.lastUsedAt,
        revokedAt: apiTokens.revokedAt,
      })
      .from(apiTokens)
      .where(eq(apiTokens.tenantId, ctx.actor.tenantId))
      .orderBy(desc(apiTokens.createdAt));

    // Prefix only: the plaintext token and its hash never leave the database.
    return rows.map(({ scopes, ...row }) => ({
      ...row,
      scopes: parseScopes(scopes),
    }));
  },
});

export const revokeTokenAction = defineAction<
  z.infer<typeof revokeInput>,
  { ok: true }
>({
  name: "token.revoke",
  description: "Revoke an API token in the current tenant.",
  input: revokeInput,
  permission: tokenPermission,
  trustDefault: "confirm",
  audit: { entity: "api_token" },
  handler: async (ctx, input) => {
    const revoked = await ctx.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiTokens.id, input.id),
          eq(apiTokens.tenantId, ctx.actor.tenantId),
          isNull(apiTokens.revokedAt),
        ),
      )
      .returning({ id: apiTokens.id });

    // A cross-tenant id and a missing/revoked id are indistinguishable.
    if (revoked.length === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});
