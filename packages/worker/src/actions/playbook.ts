import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { playbooks } from "../db/schema";
import {
  getOrSeedDefaultPlaybook,
  parsePlaybookSteps,
  playbookStepsSchema,
  type PlaybookStep,
} from "../domain/playbook";
import { defineAction, type Permission } from "./types";

const readPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin", "member", "viewer"],
};

const adminPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const getInput = z.object({});

const updateInput = z.object({
  // v1 only exposes the step toggles; name and isDefault stay immutable.
  steps: playbookStepsSchema,
});

export interface PlaybookDto {
  id: string;
  name: string;
  steps: PlaybookStep[];
  isDefault: boolean;
  updatedAt: Date;
}

function toDto(row: typeof playbooks.$inferSelect): PlaybookDto {
  return {
    id: row.id,
    name: row.name,
    // A hand-edited or stale row degrades to the default playbook rather than
    // breaking every read.
    steps: parsePlaybookSteps(row.steps),
    isDefault: row.isDefault,
    updatedAt: row.updatedAt,
  };
}

export const getPlaybookAction = defineAction<
  z.infer<typeof getInput>,
  PlaybookDto
>({
  name: "playbook.get",
  description: "Get the current tenant's playbook configuration.",
  input: getInput,
  permission: readPermission,
  trustDefault: "auto",
  audit: {
    entity: "playbook",
    entityId: (out) => out.id,
  },
  handler: async (ctx) => {
    const row = await getOrSeedDefaultPlaybook(
      ctx.db,
      ctx.actor.tenantId,
    );
    return toDto(row);
  },
});

export const updatePlaybookAction = defineAction<
  z.infer<typeof updateInput>,
  PlaybookDto
>({
  name: "playbook.update",
  description: "Update the current tenant's playbook steps.",
  input: updateInput,
  permission: adminPermission,
  trustDefault: "auto",
  audit: {
    entity: "playbook",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const row = await getOrSeedDefaultPlaybook(
      ctx.db,
      ctx.actor.tenantId,
    );
    const now = new Date();

    await ctx.db
      .update(playbooks)
      .set({ steps: JSON.stringify(input.steps), updatedAt: now })
      .where(
        and(
          eq(playbooks.id, row.id),
          eq(playbooks.tenantId, ctx.actor.tenantId),
        ),
      );

    return toDto({
      ...row,
      steps: JSON.stringify(input.steps),
      updatedAt: now,
    });
  },
});
