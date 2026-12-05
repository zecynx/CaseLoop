import type { DrizzleDb } from "../db/client";
import { writeAuditLog } from "../audit/log";
import { getAction } from "./registry";
import { ActionError, type Actor, type ActionContext } from "./types";

const SENSITIVE_KEY = /password|token|secret/i;

/** Recursively replace credential-looking values with "[redacted]". */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redact(nested);
    }
    return out;
  }
  return value;
}

/**
 * The single command-layer entry point (approach C). Every domain mutation
 * flows through here so permission checks and audit are never bypassed.
 *
 * Order is fixed: resolve → validate → authorize → handle → audit.
 */
export async function dispatchAction(
  base: { db: DrizzleDb; kv: KVNamespace },
  actor: Actor,
  name: string,
  rawInput: unknown,
): Promise<unknown> {
  const action = getAction(name);
  if (action === undefined) {
    throw new ActionError(404, "unknown_action");
  }

  const parsed = action.input.safeParse(rawInput);
  if (!parsed.success) {
    throw new ActionError(400, "invalid_params", parsed.error.issues);
  }

  const permission = action.permission;
  if (permission.kind === "role") {
    const role = actor.role;
    if (role === null) {
      throw new ActionError(401, "unauthorized");
    }
    if (!permission.roles.includes(role)) {
      throw new ActionError(403, "forbidden");
    }
    if (permission.sessionOnly && actor.authMethod === "token") {
      throw new ActionError(403, "session_required");
    }
  }

  const ctx: ActionContext = { db: base.db, kv: base.kv, actor };
  const output = await action.handler(ctx, parsed.data);

  await writeAuditLog(base.db, {
    tenantId: actor.tenantId,
    userId: actor.userId,
    action: action.name,
    entity: action.audit.entity,
    entityId: action.audit.entityId?.(output) ?? null,
    detail: { input: redact(rawInput) },
  });

  return output;
}
