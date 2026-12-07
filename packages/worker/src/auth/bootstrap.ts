// A1 compatibility wrapper; remove in A2.
import {
  bootstrapTenant as bootstrapTenantCore,
  type BootstrapInput,
  type BootstrapResult,
} from "@caseloop/core/auth/bootstrap";
import type { Database } from "@caseloop/core/db/database";
import { passwordHasher } from "../adapters/cloudflare/passwords";

export type { BootstrapInput, BootstrapResult };

/**
 * Legacy worker signature: keeps the real Argon2 hasher injected while the
 * core owns the bootstrap transaction.
 */
export function bootstrapTenant(
  db: Database,
  input: BootstrapInput,
): Promise<BootstrapResult> {
  return bootstrapTenantCore(db, input, passwordHasher);
}
