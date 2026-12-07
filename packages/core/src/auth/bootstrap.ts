import type { Database } from "../db/database";
import { isUniqueViolation } from "../db/errors";
import { memberships, setupState, tenants, users } from "../db/schema";
import { ActionError } from "../errors";
import type { PasswordHasher } from "../runtime/services";

/**
 * The sentinel row is keyed by a constant so that two concurrent first-time
 * registrations collide on `setup_state.id` regardless of the UUIDs they
 * generate for their own tenant/user. The database's UNIQUE constraint is the
 * authority; the route's pre-check is only a fast path.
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

/** Map a UNIQUE violation to its domain error; rethrow anything else. */
function rethrowMapped(error: unknown): never {
  if (isUniqueViolation(error, "setup_state")) {
    throw new ActionError(409, "bootstrap_conflict");
  }
  if (isUniqueViolation(error, "users.email")) {
    throw new ActionError(409, "email_taken");
  }
  throw error;
}

/**
 * Create the first tenant, its admin user, and the admin membership atomically.
 * `setup_state` is the single-use sentinel: exactly one bootstrap can win.
 */
export async function bootstrapTenant(
  db: Database,
  input: BootstrapInput,
  passwords: PasswordHasher,
): Promise<BootstrapResult> {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const email = input.email.trim().toLowerCase();
  const passwordHash = await passwords.hash(input.password);

  try {
    await db.unitOfWork((tx) => [
      tx.insert(setupState).values({ id: BOOTSTRAP_SENTINEL_ID }),
      tx.insert(tenants).values({
        id: tenantId,
        name: `${input.name} 的团队`,
      }),
      tx.insert(users).values({
        id: userId,
        email,
        name: input.name,
        passwordHash,
      }),
      tx.insert(memberships).values({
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
