// A1 compatibility wrapper; remove in A2.
import { dispatchAction as coreDispatchAction } from "@caseloop/core/actions/dispatch";
import type { Database } from "@caseloop/core/db/database";
import type { ActionServices } from "@caseloop/core/runtime/services";
import { actionServices } from "../adapters/cloudflare/services";
import { passwordHasher } from "../adapters/cloudflare/passwords";
import type { Env } from "../env";
import type { ActionEnvironment, Actor } from "./types";

export { redact, scopeAllows } from "@caseloop/core/actions/dispatch";

/** Legacy worker call shape kept for routes and the existing test suite. */
export interface ActionDeps {
  db: Database;
  kv?: KVNamespace;
  env?: Partial<Env> | ActionEnvironment;
  services?: ActionServices;
  fetchFn?: typeof fetch;
}

export function dispatchAction(
  base: ActionDeps,
  actor: Actor,
  name: string,
  rawInput: unknown,
): Promise<unknown> {
  return coreDispatchAction(
    {
      db: base.db,
      services: base.services ?? actionServices(base.env),
      passwords: passwordHasher,
      fetchFn: base.fetchFn,
    },
    actor,
    name,
    rawInput,
  );
}
