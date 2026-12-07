import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  decryptCredential,
  encryptCredential,
} from "../crypto/credentials";
import { qjIntegrations } from "../db/schema";
import {
  qjConfigSchema,
  type QjConfig,
} from "../qj/client";
import { requireCredentialKey } from "./connector";
import { ActionError, defineAction, type Permission } from "./types";

const adminPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

export const QJ_TOKEN_MASK = "••••";

export interface QjIntegrationView {
  configured: boolean;
  baseUrl?: string;
  projectId?: string;
  judgingMode?: QjConfig["judgingMode"];
  llmConfigIds?: string[];
  token: string;
}

const emptyInput = z.object({}).strict();

export const setQjIntegrationAction = defineAction<
  QjConfig,
  { ok: true }
>({
  name: "qjsIntegration.set",
  description: "Configure the tenant's QueryJudge integration.",
  input: qjConfigSchema,
  permission: adminPermission,
  trustDefault: "auto",
  audit: { entity: "qj_integration" },
  handler: async (ctx, input) => {
    const key = await requireCredentialKey(ctx.services);
    const encrypted = await encryptCredential(key, JSON.stringify(input));
    const now = new Date();

    await ctx.db
      .insert(qjIntegrations)
      .values({
        tenantId: ctx.actor.tenantId,
        config: encrypted,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: qjIntegrations.tenantId,
        set: { config: encrypted, updatedAt: now },
      });

    return { ok: true };
  },
});

export const getQjIntegrationAction = defineAction<
  z.infer<typeof emptyInput>,
  QjIntegrationView
>({
  name: "qjsIntegration.get",
  description: "Read the tenant's QueryJudge integration with a masked token.",
  input: emptyInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: { entity: "qj_integration" },
  handler: async (ctx) => {
    const [row] = await ctx.db
      .select()
      .from(qjIntegrations)
      .where(eq(qjIntegrations.tenantId, ctx.actor.tenantId))
      .limit(1);
    if (row === undefined) return { configured: false, token: "" };

    const key = await requireCredentialKey(ctx.services);
    let config: QjConfig;
    try {
      const plaintext = await decryptCredential(key, row.config);
      config = qjConfigSchema.parse(JSON.parse(plaintext));
    } catch {
      throw new ActionError(503, "encryption_not_configured");
    }

    return {
      configured: true,
      baseUrl: config.baseUrl,
      projectId: config.projectId,
      judgingMode: config.judgingMode,
      llmConfigIds: config.llmConfigIds,
      token: QJ_TOKEN_MASK,
    };
  },
});

export const deleteQjIntegrationAction = defineAction<
  z.infer<typeof emptyInput>,
  { ok: true }
>({
  name: "qjsIntegration.delete",
  description: "Remove the tenant's QueryJudge integration.",
  input: emptyInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: { entity: "qj_integration" },
  handler: async (ctx) => {
    await ctx.db
      .delete(qjIntegrations)
      .where(eq(qjIntegrations.tenantId, ctx.actor.tenantId));
    return { ok: true };
  },
});
