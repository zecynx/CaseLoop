// A1 compatibility wrapper; remove in A2.
import {
  captureSnapshotCore as coreCaptureSnapshotCore,
  type CaptureSnapshotDeps,
  type CaptureSnapshotInput,
  type SnapshotDto,
} from "@caseloop/core/domain/capture";
import type { Database } from "@caseloop/core/db/database";
import {
  actionServices,
  type ActionServicesInput,
} from "../adapters/cloudflare/services";
import type { Actor } from "../actions/types";

export * from "@caseloop/core/domain/capture";

export interface LegacyCaptureSnapshotDeps {
  db: Database;
  env: ActionServicesInput;
  fetchFn?: typeof fetch;
  actor?: Actor;
}

type CoreCaptureDeps = Omit<CaptureSnapshotDeps, "services">;

/** Legacy env-shaped signature used by the patrol consumer until Task 5. */
export function captureSnapshotCore(
  deps: LegacyCaptureSnapshotDeps,
  input: CaptureSnapshotInput,
): Promise<SnapshotDto> {
  const coreDeps: CoreCaptureDeps & { services: ReturnType<typeof actionServices> } = {
    db: deps.db,
    services: actionServices(deps.env),
    fetchFn: deps.fetchFn,
    actor: deps.actor,
  };
  return coreCaptureSnapshotCore(coreDeps, input);
}
