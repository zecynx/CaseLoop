import { writeAuditLog } from "../audit/log";
import type { Database } from "../db/database";
import { resolveTrust } from "../domain/trust";
import type { ActionServices, PasswordHasher } from "../runtime/services";
import { getAction } from "./registry";
import { scopeAllows } from "./scopes";
import { ActionError, type ActionContext, type Actor } from "./types";

// `authConfig` holds a raw connector credential (auth_config in the schema) and
// `apiKey` a raw LLM provider credential, so both are redacted from audit
// detail.
const SENSITIVE_KEY = /password|token|secret|auth_?config|api_?key/i;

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
export { scopeAllows } from "./scopes";

export interface ActionDeps {
  db: Database;
  services?: ActionServices;
  passwords: PasswordHasher;
  fetchFn?: typeof fetch;
}

export async function dispatchAction(
  base: ActionDeps,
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

  // Scopes first: "may this credential call this action at all?". Only if the
  // answer is yes does trust ("does this action need a human?") come into play.
  if (!scopeAllows(actor.scopes, action.name)) {
    throw new ActionError(403, "token_scope_denied");
  }

  // A machine credential may never satisfy a "confirm" action: confirmation is
  // a human decision. Only token actors pay the extra policy lookup.
  if (
    actor.type === "token" &&
    (await resolveTrust(base.db, actor.tenantId, action)) === "confirm"
  ) {
    throw new ActionError(403, "trust_requires_human");
  }

  const ctx: ActionContext = {
    db: base.db,
    services: base.services ?? {},
    passwords: base.passwords,
    fetchFn: base.fetchFn ?? fetch,
    actor,
  };
  const output = await action.handler(ctx, parsed.data);

  await writeAuditLog(base.db, {
    tenantId: actor.tenantId,
    userId: actor.userId,
    action: action.name,
    entity: action.audit.entity,
    entityId: action.audit.entityId?.(output, parsed.data) ?? null,
    detail: redact(
      action.audit.detail?.(output, parsed.data) ?? { input: rawInput },
    ),
  });

  return output;
}
