import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { generateToken } from "../auth/token";
import { isUniqueViolation } from "../db/errors";
import { memberships, users, type MembershipRole } from "../db/schema";
import { ActionError, defineAction, type Permission } from "./types";

// Member administration is tenant-admin only. entity is "user" for audit.
const memberPermission: Permission = {
  kind: "role",
  roles: ["tenant_admin"],
};

const inviteInput = z.object({
  email: z.string().trim().email(),
  name: z.string().trim().min(1),
  role: z.enum(["member", "viewer"]),
});

const listInput = z.object({});

const idInput = z.object({
  id: z.string().min(1),
});

const updateInput = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(100),
});

export interface InviteOutput {
  id: string;
  email: string;
  name: string;
  role: "member" | "viewer";
  initialPassword: string;
}

export interface MemberSummary {
  id: string;
  email: string;
  name: string;
  role: MembershipRole;
  status: "active" | "disabled";
  createdAt: Date;
}

/**
 * The initial password is generated once and only its hash is persisted.
 * `users.email` is globally unique; a concurrent or sequential duplicate is
 * mapped from the UNIQUE constraint to 409 email_taken.
 */
export const inviteMemberAction = defineAction<
  z.infer<typeof inviteInput>,
  InviteOutput
>({
  name: "member.invite",
  description: "Invite a member into the current tenant.",
  input: inviteInput,
  permission: memberPermission,
  trustDefault: "confirm",
  audit: {
    entity: "user",
    entityId: (out) => out.id,
  },
  handler: async (ctx, input) => {
    const id = crypto.randomUUID();
    const email = input.email.trim().toLowerCase();
    const initialPassword = generateToken().slice(0, 12);
    const passwordHash = await ctx.passwords.hash(initialPassword);

    try {
      // User and membership are created atomically: a user without a
      // membership in this tenant would be unreachable.
      await ctx.db.unitOfWork((tx) => [
        tx.insert(users).values({
          id,
          email,
          name: input.name,
          passwordHash,
        }),
        tx.insert(memberships).values({
          id: crypto.randomUUID(),
          userId: id,
          tenantId: ctx.actor.tenantId,
          role: input.role,
        }),
      ]);
    } catch (error) {
      if (isUniqueViolation(error, "users.email")) {
        throw new ActionError(409, "email_taken");
      }
      throw error;
    }

    // The plaintext initial password is returned exactly once.
    return {
      id,
      email,
      name: input.name,
      role: input.role,
      initialPassword,
    };
  },
});

export const listMembersAction = defineAction<
  z.infer<typeof listInput>,
  MemberSummary[]
>({
  name: "member.list",
  description: "List members of the current tenant.",
  input: listInput,
  permission: memberPermission,
  trustDefault: "auto",
  audit: { entity: "user" },
  handler: async (ctx) => {
    // `id` is the user id: resetPassword/disable address members by user id.
    return ctx.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: memberships.role,
        status: users.status,
        createdAt: users.createdAt,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.tenantId, ctx.actor.tenantId))
      .orderBy(asc(users.createdAt));
  },
});

export const updateMemberAction = defineAction<
  z.infer<typeof updateInput>,
  { ok: true }
>({
  name: "member.update",
  description: "Rename a member in the current tenant.",
  input: updateInput,
  permission: memberPermission,
  trustDefault: "confirm",
  audit: { entity: "user", entityId: (_out, input) => input.id },
  handler: async (ctx, input) => {
    // The membership subquery scopes by tenant: a foreign id and a missing id
    // are both 404, indistinguishable per the cross-tenant contract.
    const result = await ctx.db.runSql(sql`
      UPDATE users SET name = ${input.name}
      WHERE id = ${input.id}
        AND id IN (
          SELECT user_id FROM memberships
          WHERE tenant_id = ${ctx.actor.tenantId}
        )
    `);
    if (result.changes === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});

export const resetMemberPasswordAction = defineAction<
  z.infer<typeof idInput>,
  { initialPassword: string }
>({
  name: "member.resetPassword",
  description: "Reset a member's password in the current tenant.",
  input: idInput,
  permission: memberPermission,
  trustDefault: "confirm",
  audit: { entity: "user" },
  handler: async (ctx, input) => {
    const initialPassword = generateToken().slice(0, 12);
    const passwordHash = await ctx.passwords.hash(initialPassword);

    // The membership subquery scopes by tenant: a foreign id and a missing id
    // are both 404, indistinguishable per the cross-tenant contract.
    const result = await ctx.db.runSql(sql`
      UPDATE users SET password_hash = ${passwordHash}
      WHERE id = ${input.id}
        AND id IN (
          SELECT user_id FROM memberships
          WHERE tenant_id = ${ctx.actor.tenantId}
        )
    `);
    if (result.changes === 0) {
      throw new ActionError(404, "not_found");
    }

    // The plaintext initial password is returned exactly once.
    return { initialPassword };
  },
});

export const disableMemberAction = defineAction<
  z.infer<typeof idInput>,
  { ok: true }
>({
  name: "member.disable",
  description: "Disable a member in the current tenant.",
  input: idInput,
  permission: memberPermission,
  trustDefault: "confirm",
  audit: { entity: "user" },
  handler: async (ctx, input) => {
    // An admin disabling themselves is always a mistake (and would lock them
    // out of the tenant they are administering).
    if (input.id === ctx.actor.userId) {
      throw new ActionError(409, "cannot_disable_self");
    }

    // Never let the last remaining active tenant_admin be disabled. Count only
    // active admins, and only guard when the target is one of them.
    const [target] = await ctx.db
      .select({ role: memberships.role, status: users.status })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(memberships.tenantId, ctx.actor.tenantId),
          eq(memberships.userId, input.id),
        ),
      )
      .limit(1);
    if (target?.role === "tenant_admin" && target.status === "active") {
      const [admins] = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(
          and(
            eq(memberships.tenantId, ctx.actor.tenantId),
            eq(memberships.role, "tenant_admin"),
            eq(users.status, "active"),
          ),
        );
      if ((admins?.count ?? 0) === 1) {
        throw new ActionError(409, "cannot_disable_last_admin");
      }
    }

    // KV sessions cannot be enumerated per user, so this action only flips
    // users.status. requireAuth re-checks users.status on every request, which
    // makes the disable effective immediately for live session cookies.
    const result = await ctx.db.runSql(sql`
      UPDATE users SET status = 'disabled'
      WHERE id = ${input.id}
        AND id IN (
          SELECT user_id FROM memberships
          WHERE tenant_id = ${ctx.actor.tenantId}
        )
    `);
    if (result.changes === 0) {
      throw new ActionError(404, "not_found");
    }
    return { ok: true };
  },
});
