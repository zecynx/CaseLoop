import { DrizzleQueryError } from "drizzle-orm/errors";
import { Hono } from "hono";
import type { Env } from "./env";
import type { AppEnv } from "./middleware/auth";
import { actionRoutes } from "./routes/actions";
import { auditRoutes } from "./routes/audit";
import { authRoutes, setupRoutes } from "./routes/auth";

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

app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api/auth", authRoutes);
app.route("/api/setup", setupRoutes);
app.route("/api/actions", actionRoutes);
app.route("/api/audit-logs", auditRoutes);

export { app };

/**
 * With Workers Static Assets, the Worker runs first for every request; assets
 * are only served when we explicitly delegate to `env.ASSETS.fetch`. The Hono
 * app owns `/api/*`; everything else (the built SPA and its fallback) is an
 * asset request.
 */
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    if (new URL(request.url).pathname.startsWith("/api/")) {
      return app.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
