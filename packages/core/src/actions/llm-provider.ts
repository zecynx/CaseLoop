import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  CredentialError,
  decryptCredential,
  encryptCredential,
} from "../crypto/credentials";
import type { Database } from "../db/database";
import {
  llmProviders,
  type LlmProviderType,
  type LlmPurpose,
} from "../db/schema";
import { requireCredentialKey } from "./connector";
import {
  ActionError,
  defineAction,
  type Permission,
} from "./types";

const LLM_PURPOSES = ["patrol", "attribution", "description", "regression"] as const;
const LLM_PROVIDER_TYPES = ["openai_compat", "workers_ai"] as const;

const adminPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const listPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

const nameSchema = z.string().trim().min(1).max(128);
const baseUrlSchema = z.string().trim().min(1).max(2048);
const modelSchema = z.string().trim().min(1).max(256);
const apiKeySchema = z.string().min(1).max(4096);

const createInput = z
  .object({
    name: nameSchema,
    purpose: z.enum(LLM_PURPOSES),
    type: z.enum(LLM_PROVIDER_TYPES),
    // Required for openai_compat, meaningless for workers_ai.
    baseUrl: baseUrlSchema.optional(),
    model: modelSchema,
    // Omitted means "no credential" (workers_ai) at create time.
    apiKey: apiKeySchema.optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.type === "openai_compat" && value.baseUrl === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "baseUrl is required for openai_compat providers",
      });
    }
  });

const listInput = z.object({});

const updateInput = z.object({
  id: z.string().min(1),
  name: nameSchema.optional(),
  purpose: z.enum(LLM_PURPOSES).optional(),
  type: z.enum(LLM_PROVIDER_TYPES).optional(),
  baseUrl: baseUrlSchema.optional(),
  model: modelSchema.optional(),
  // Omitted means "keep the stored ciphertext untouched".
  apiKey: apiKeySchema.optional(),
  enabled: z.boolean().optional(),
});

const idInput = z.object({
  id: z.string().min(1),
});

export interface LlmProviderDto {
  id: string;
  name: string;
  purpose: LlmPurpose;
  type: LlmProviderType;
  baseUrl: string | null;
  model: string;
  /** Never contains the credential itself. */
  hasApiKey: boolean;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface LlmProviderTestOutput {
  ok: true;
}

/** Tenant-scoped lookup; a foreign id and a missing id are both 404. */
export async function findLlmProvider(
  db: Database,
  tenantId: string,
  purpose: LlmPurpose,
) {
  const [row] = await db
    .select()
    .from(llmProviders)
    .where(
      and(
        eq(llmProviders.tenantId, tenantId),
        eq(llmProviders.purpose, purpose),
        eq(llmProviders.enabled, true),
      ),
    )
    .orderBy(asc(llmProviders.createdAt), asc(llmProviders.id))
    .limit(1);
  return row;
}

async function findLlmProviderById(
  db: Database,
  tenantId: string,
  id: string,
) {
  const [row] = await db
    .select()
    .from(llmProviders)
    .where(
      and(eq(llmProviders.id, id), eq(llmProviders.tenantId, tenantId)),
    )
    .limit(1);
  return row;
}

function toDto(row: typeof llmProviders.$inferSelect): LlmProviderDto {
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    type: row.type,
    baseUrl: row.baseUrl,
    model: row.model,
    hasApiKey: row.apiKey !== null,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function decryptApiKey(
  services: Parameters<typeof requireCredentialKey>[0],
  stored: string,
): Promise<string> {
  const key = await requireCredentialKey(services);
  try {
    return await decryptCredential(key, stored);
  } catch (error) {
    if (error instanceof CredentialError) {
      throw new ActionError(503, "encryption_not_configured");
    }
    throw error;
  }
}

export const createLlmProviderAction = defineAction<
  z.infer<typeof createInput>,
  LlmProviderDto
>({
  name: "llmProvider.create",
  description: "Create an LLM provider in the current tenant.",
  input: createInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "llm_provider",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const apiKey =
      input.apiKey === undefined
        ? null
        : await encryptCredential(
            await requireCredentialKey(ctx.services),
            input.apiKey,
          );
    const id = crypto.randomUUID();
    const now = new Date();

    await ctx.db.insert(llmProviders).values({
      id,
      tenantId: ctx.actor.tenantId,
      name: input.name,
      purpose: input.purpose,
      type: input.type,
      baseUrl: input.baseUrl ?? null,
      model: input.model,
      apiKey,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    });

    const row = await findLlmProviderById(ctx.db, ctx.actor.tenantId, id);
    if (row === undefined) {
      throw new ActionError(500, "internal_server_error");
    }
    return toDto(row);
  },
});

export const listLlmProvidersAction = defineAction<
  z.infer<typeof listInput>,
  LlmProviderDto[]
>({
  name: "llmProvider.list",
  description: "List LLM providers in the current tenant.",
  input: listInput,
  permission: listPermission,
  trustDefault: "auto",
  audit: { entity: "llm_provider" },
  handler: async (ctx) => {
    const rows = await ctx.db
      .select()
      .from(llmProviders)
      .where(eq(llmProviders.tenantId, ctx.actor.tenantId))
      .orderBy(desc(llmProviders.createdAt), desc(llmProviders.id));
    return rows.map(toDto);
  },
});

export const updateLlmProviderAction = defineAction<
  z.infer<typeof updateInput>,
  LlmProviderDto
>({
  name: "llmProvider.update",
  description: "Update an LLM provider in the current tenant.",
  input: updateInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "llm_provider",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const existing = await findLlmProviderById(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (existing === undefined) {
      throw new ActionError(404, "not_found");
    }

    // Validate the merged shape: switching a provider to openai_compat
    // requires a baseUrl from either this update or the stored row.
    const type = input.type ?? existing.type;
    const baseUrl =
      input.baseUrl !== undefined ? input.baseUrl : existing.baseUrl;
    if (type === "openai_compat" && baseUrl === null) {
      throw new ActionError(400, "invalid_params");
    }

    const set: {
      updatedAt: Date;
      name?: string;
      purpose?: LlmPurpose;
      type?: LlmProviderType;
      baseUrl?: string | null;
      model?: string;
      apiKey?: string;
      enabled?: boolean;
    } = { updatedAt: new Date() };
    if (input.name !== undefined) set.name = input.name;
    if (input.purpose !== undefined) set.purpose = input.purpose;
    if (input.type !== undefined) set.type = input.type;
    if (input.baseUrl !== undefined) set.baseUrl = input.baseUrl;
    if (input.model !== undefined) set.model = input.model;
    if (input.enabled !== undefined) set.enabled = input.enabled;

    // A supplied replacement is encrypted directly; the old ciphertext is
    // never decrypted, so a corrupt/rotated credential does not block the
    // repair path (M3 T8 semantics). Omitting apiKey keeps the stored value
    // untouched and needs no key at all because the DTO only exposes a flag.
    if (input.apiKey !== undefined) {
      set.apiKey = await encryptCredential(
        await requireCredentialKey(ctx.services),
        input.apiKey,
      );
    }

    await ctx.db
      .update(llmProviders)
      .set(set)
      .where(
        and(
          eq(llmProviders.id, input.id),
          eq(llmProviders.tenantId, ctx.actor.tenantId),
        ),
      );

    const updated = await findLlmProviderById(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (updated === undefined) {
      throw new ActionError(404, "not_found");
    }
    return toDto(updated);
  },
});

export const deleteLlmProviderAction = defineAction<
  z.infer<typeof idInput>,
  { ok: true }
>({
  name: "llmProvider.delete",
  description: "Delete an LLM provider in the current tenant.",
  input: idInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "llm_provider",
    entityId: (_out, input) => input.id,
  },
  handler: async (ctx, input) => {
    const deleted = await ctx.db
      .delete(llmProviders)
      .where(
        and(
          eq(llmProviders.id, input.id),
          eq(llmProviders.tenantId, ctx.actor.tenantId),
        ),
      )
      .returning({ id: llmProviders.id });

    if (deleted.length === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});

export const testLlmProviderAction = defineAction<
  z.infer<typeof idInput>,
  LlmProviderTestOutput
>({
  name: "llmProvider.test",
  description: "Send a minimal chat completion through an LLM provider.",
  input: idInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "llm_provider",
    entityId: (_out, input) => input.id,
  },
  handler: async (ctx, input) => {
    const row = await findLlmProviderById(
      ctx.db,
      ctx.actor.tenantId,
      input.id,
    );
    if (row === undefined) {
      throw new ActionError(404, "not_found");
    }

    if (row.type === "workers_ai") {
      const ai = ctx.services.ai;
      if (ai === undefined) {
        throw new ActionError(502, "llm_call_failed");
      }
      try {
        await ai.run(row.model, {
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 8,
        });
      } catch {
        throw new ActionError(502, "llm_call_failed");
      }
      return { ok: true };
    }

    if (row.baseUrl === null) {
      // create/update enforce this invariant; a hand-edited row is still a
      // configuration failure, not an internal error.
      throw new ActionError(502, "llm_call_failed");
    }
    const apiKey =
      row.apiKey === null
        ? undefined
        : await decryptApiKey(ctx.services, row.apiKey);

    const url = `${row.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    try {
      // Call through a bare local reference. `ctx.fetchFn(...)` would invoke the
      // global fetch with `this === ctx`, and workerd's fetch rejects that with
      // `Illegal invocation`; connector/rest.ts follows the same convention.
      const fetchImpl = ctx.fetchFn;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey === undefined
            ? {}
            : { authorization: `Bearer ${apiKey}` }),
        },
        body: JSON.stringify({
          model: row.model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 8,
        }),
      });
      if (!response.ok) {
        throw new ActionError(502, "llm_call_failed");
      }
    } catch (error) {
      if (error instanceof ActionError) throw error;
      // The underlying error may echo the credential; the envelope never does.
      throw new ActionError(502, "llm_call_failed");
    }
    return { ok: true };
  },
});
