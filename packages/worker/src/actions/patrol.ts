// A1 compatibility wrapper; remove in A2.
import {
  patrolOpenCaseCore as corePatrolOpenCaseCore,
  type PatrolOpenCaseInput,
  type PatrolOpenCaseResult,
} from "@caseloop/core/actions/patrol";
import type { Database } from "@caseloop/core/db/database";
import { actionServices, type ActionServicesInput } from "../adapters/cloudflare/services";
import type { Actor } from "./types";

export * from "@caseloop/core/actions/patrol";

export interface LegacyPatrolOpenCaseDeps {
  db: Database;
  env: ActionServicesInput;
  actor: Actor;
}

/** Legacy env-shaped signature used by the patrol consumer until Task 5. */
export function patrolOpenCaseCore(
  deps: LegacyPatrolOpenCaseDeps,
  input: PatrolOpenCaseInput,
): Promise<PatrolOpenCaseResult> {
  return corePatrolOpenCaseCore(
    {
      db: deps.db,
      services: actionServices(deps.env),
      actor: deps.actor,
    },
    input,
  );
}
