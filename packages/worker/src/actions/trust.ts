import { eq } from "drizzle-orm";
import { z } from "zod";
import { trustPolicies } from "../db/schema";
import type { Trust } from "../domain/trust";
import { getAction, listActions } from "./registry";
import { ActionError, defineAction } from "./types";

const listInput = z.object({});

const setInput = z.object({
  action: z.string().min(1),
  trust: z.enum(["auto", "confirm"]),
});

export interface TrustRow {
  action: string;
  trustDefault: Trust;
  trust: Trust;
  overridden: boolean;
}

export const listTrustAction = defineAction<
  z.infer<typeof listInput>,
  { rows: TrustRow[] }
>({
  name: "trust.list",
  description: "List the effective trust policy for every action.",
  input: listInput,
  permission: {
    kind: "role",
    roles: ["tenant_admin", "member", "viewer"],
  },
  trustDefault: "auto",
  audit: { entity: "trust_policy" },
  handler: async (ctx) => {
    const overrides = await ctx.db
      .select()
      .from(trustPolicies)
      .where(eq(trustPolicies.tenantId, ctx.actor.tenantId));
    const byAction = new Map(overrides.map((row) => [row.action, row.trust]));

    const rows = listActions().map((action) => {
      const override = byAction.get(action.name);
      return {
        action: action.name,
        trustDefault: action.trustDefault,
        trust: override ?? action.trustDefault,
        overridden: override !== undefined,
      };
    });

    return { rows };
  },
});

export const setTrustAction = defineAction<
  z.infer<typeof setInput>,
  { action: string; trust: Trust }
>({
  name: "trust.set",
  description: "Override the trust policy for one action in the current tenant.",
  input: setInput,
  permission: { kind: "role", roles: ["tenant_admin"] },
  trustDefault: "auto",
  audit: { entity: "trust_policy", entityId: (out) => out.action },
  handler: async (ctx, input) => {
    if (getAction(input.action) === undefined) {
      throw new ActionError(400, "invalid_params");
    }

    await ctx.db
      .insert(trustPolicies)
      .values({
        tenantId: ctx.actor.tenantId,
        action: input.action,
        trust: input.trust,
      })
      .onConflictDoUpdate({
        target: [trustPolicies.tenantId, trustPolicies.action],
        set: { trust: input.trust, updatedAt: new Date() },
      });

    return { action: input.action, trust: input.trust };
  },
});
