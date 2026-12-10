import { DEMO_RESET_CRON, isDemoMode, seedDemoData } from "@caseloop/core";
import { runSnapshotRetention } from "@caseloop/core/cron/cleanup";
import {
  dispatchDuePatrolTasks,
  PATROL_DISPATCH_CRON,
} from "@caseloop/core/cron/patrol-dispatch";
import { createApp } from "@caseloop/core/runtime/app";
import { sanitizeError } from "@caseloop/core/runtime/errors";
import { createDb } from "./adapters/cloudflare/db";
import { buildServices } from "./adapters/cloudflare/services";
import type { Env } from "./env";
import { handleQueue } from "./queue";

const app = createApp((bindings) =>
  buildServices(bindings as unknown as Env),
);

export { app };
export { sanitizeError };

/**
 * The only cron M2 registers; unknown crons are ignored silently.
 * Kept module-local: in the Workers module format every named export is
 * treated as an entrypoint, and exporting a string makes `wrangler dev` fail
 * at startup ("the provided value is not of type 'function or ExportedHandler'").
 */
const SNAPSHOT_RETENTION_CRON = "23 * * * *";

export function handleScheduled(
  event: ScheduledController,
  env: Env,
  ctx: ExecutionContext,
): void {
  switch (event.cron) {
    case SNAPSHOT_RETENTION_CRON:
      ctx.waitUntil(
        runSnapshotRetention(createDb(env)).catch((error) =>
          console.error(sanitizeError(error)),
        ),
      );
      break;
    case PATROL_DISPATCH_CRON:
      ctx.waitUntil(
        dispatchDuePatrolTasks(createDb(env), env.CASE_PATROL).catch((error) =>
          console.error(sanitizeError(error)),
        ),
      );
      break;
    case DEMO_RESET_CRON: {
      const runtime = buildServices(env);
      if (isDemoMode(runtime.config)) {
        const { credentialKey, demoBaseUrl } = runtime.config;
        if (credentialKey !== undefined && demoBaseUrl !== undefined) {
          ctx.waitUntil(
            seedDemoData(runtime.db, {
              passwords: runtime.passwords,
              credentialKey,
              baseUrl: demoBaseUrl,
            }).catch((error) => console.error(sanitizeError(error))),
          );
        } else {
          console.error(
            "demo reset: CREDENTIAL_KEY or DEMO_BASE_URL is missing",
          );
        }
      }
      break;
    }
    default:
      // Unknown cron: nothing to do.
      break;
  }
}

/**
 * With Workers Static Assets, the Worker runs first for every request; assets
 * are only served when we explicitly delegate to `env.ASSETS.fetch`. The core
 * Hono app owns `/api/*` and `/v1/*`; everything else is an asset request.
 */
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/") || path.startsWith("/v1/")) {
      return app.fetch(request, env as unknown as Record<string, unknown>, ctx);
    }
    return env.ASSETS.fetch(request);
  },
  scheduled: handleScheduled,
  queue: handleQueue,
} satisfies ExportedHandler<Env>;
