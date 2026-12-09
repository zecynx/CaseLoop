import type {
  CoreServices,
  Database,
  SessionStore,
} from "@caseloop/core";
import { createPasswordHasher } from "../adapters/passwords";
import type { ServerConfig } from "../config";

export interface ServerRuntime {
  services: CoreServices;
}

/**
 * Builds the core services object for the Node SQLite runtime.
 *
 * Queues and AI are intentionally empty in this task; Task 9 wires the
 * in-process queues/scheduler on top of this object.
 */
export function buildRuntime(
  config: ServerConfig,
  db: Database,
  sessions: SessionStore,
): ServerRuntime {
  return {
    services: {
      db,
      sessions,
      passwords: createPasswordHasher(),
      config: {
        credentialKey: config.credentialKey,
        secureCookies: config.cookieSecure,
      },
      queues: {},
      fetchFn: fetch,
    },
  };
}
