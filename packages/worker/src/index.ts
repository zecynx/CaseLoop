import { DrizzleQueryError } from "drizzle-orm/errors";
import { Hono } from "hono";
import { runSnapshotRetention } from "./cron/cleanup";
import {
  dispatchDuePatrolTasks,
  PATROL_DISPATCH_CRON,
} from "./cron/patrol-dispatch";
import { createDb } from "./db/client";
import { handleQueue } from "./enrich/consumer";
import type { Env } from "./env";
import type { AppEnv } from "./middleware/auth";
import { actionRoutes } from "./routes/actions";
import { auditRoutes } from "./routes/audit";
import { authRoutes, setupRoutes } from "./routes/auth";
import { webhookRoutes } from "./routes/webhooks";

const app = new Hono<AppEnv>();

/**
 * Drizzle bundles its error class per entry point, so a duplicated copy can
 * fail `instanceof` across module instances. Fall back to the constructor name.
 */
function isDrizzleQueryError(
  err: unknown,
): err is Error & { query?: unknown; cause?: unknown } {
  if (err instanceof DrizzleQueryError) return true;
  if (!(err instanceof Error)) return false;
  const constructorName = (err.constructor as { name?: string } | undefined)
    ?.name;
  return (
    constructorName === "DrizzleQueryError" || err.name === "DrizzleQueryError"
  );
}

/**
 * Strip DrizzleQueryError bound parameters before logging. The raw error's
 * message embeds `params: [...]`, which can contain API token hashes.
 */
export function sanitizeError(err: unknown): unknown {
  if (!isDrizzleQueryError(err)) return err;

  const query = typeof err.query === "string" ? err.query : null;
  const sanitized: Record<string, unknown> = {
    name: "DrizzleQueryError",
    message:
      query === null
        ? "Failed query (parameters redacted)"
        : `Failed query: ${query}\nparams: [redacted]`,
    query,
  };

  if (err.cause !== undefined && err.cause !== err) {
    sanitized.cause = sanitizeError(err.cause);
  }
  return sanitized;
}

app.onError((err, c) => {
  console.error(sanitizeError(err));
  return c.json({ error: "internal_server_error" }, 500);
});

// One API app, two prefixes: /api is frozen for existing clients, /v1 is the
// formal versioned surface used by api-client/MCP/CLI.
const api = new Hono<AppEnv>();
api.get("/health", (c) => c.json({ ok: true }));
api.route("/auth", authRoutes);
api.route("/setup", setupRoutes);
api.route("/actions", actionRoutes);
api.route("/webhooks", webhookRoutes);
api.route("/audit-logs", auditRoutes);
app.route("/api", api);
app.route("/v1", api);

export { app };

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
        dispatchDuePatrolTasks(createDb(env), env).catch((error) =>
          console.error(sanitizeError(error)),
        ),
      );
      break;
    default:
      // Unknown cron: nothing to do.
      break;
  }
}

/**
 * With Workers Static Assets, the Worker runs first for every request; assets
 * are only served when we explicitly delegate to `env.ASSETS.fetch`. The Hono
 * app owns `/api/*`; everything else (the built SPA and its fallback) is an
 * asset request.
 */
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/") || path.startsWith("/v1/")) {
      return app.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
  scheduled: handleScheduled,
  queue: handleQueue,
} satisfies ExportedHandler<Env>;
