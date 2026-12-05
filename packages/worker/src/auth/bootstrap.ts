import { ActionError } from "../actions/types";
import type { DrizzleDb } from "../db/client";
import { memberships, setupState, tenants, users } from "../db/schema";
import { hashPassword } from "./crypto";

/**
 * The sentinel row is keyed by a constant so that two concurrent first-time
 * registrations collide on `setup_state.id` regardless of the UUIDs they
 * generate for their own tenant/user. D1's UNIQUE constraint is the authority;
 * the route's pre-check is only a fast path.
 */
const BOOTSTRAP_SENTINEL_ID = "bootstrap";

export interface BootstrapInput {
  name: string;
  email: string;
  password: string;
}

export interface BootstrapResult {
  userId: string;
  tenantId: string;
}

/** Collect messages from an error and its nested causes (D1 wraps errors). */
function errorMessages(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === "object") {
      const record = current as { message?: unknown; cause?: unknown };
      if (typeof record.message === "string") messages.push(record.message);
      current = record.cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  return messages.join(" | ");
}

/** Map a UNIQUE violation to its domain error; rethrow anything else. */
function rethrowMapped(error: unknown): never {
  const message = errorMessages(error);
  if (/UNIQUE constraint failed:\s*setup_state/i.test(message)) {
    throw new ActionError(409, "bootstrap_conflict");
  }
  if (/UNIQUE constraint failed:\s*users\.email/i.test(message)) {
    throw new ActionError(409, "email_taken");
  }
  throw error;
}

/**
 * Create the first tenant, its admin user, and the admin membership atomically.
 * `setup_state` is the single-use sentinel: exactly one bootstrap can win.
 */
export async function bootstrapTenant(
  db: DrizzleDb,
  input: BootstrapInput,
): Promise<BootstrapResult> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(input.password);

  try {
    await db.batch([
      db.insert(setupState).values({ id: BOOTSTRAP_SENTINEL_ID }),
      db.insert(tenants).values({
        id: tenantId,
        name: `${input.name} 的团队`,
      }),
      db.insert(users).values({
        id: userId,
        email: input.email,
        name: input.name,
        passwordHash,
      }),
      db.insert(memberships).values({
        id: crypto.randomUUID(),
        userId,
        tenantId,
        role: "tenant_admin",
      }),
    ]);
  } catch (error) {
    rethrowMapped(error);
  }

  return { userId, tenantId };
}
