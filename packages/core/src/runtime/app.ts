import { Hono } from "hono";
import { actionRoutes } from "../routes/actions";
import { auditRoutes } from "../routes/audit";
import { authRoutes, setupRoutes } from "../routes/auth";
import { demoRoutes } from "../routes/demo";
import { webhookRoutes } from "../routes/webhooks";
import { type AppEnv, withServices } from "./context";
import { sanitizeError } from "./errors";
import type { CoreServices } from "./services";

/** Matches the API surfaces `/api` and `/v1`, including nested paths. */
function isApiPath(path: string): boolean {
  return (
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/v1" ||
    path.startsWith("/v1/")
  );
}

/**
 * Builds the platform-neutral HTTP app. `/api` and `/v1` serve the same
 * routes: `/api` stays frozen for existing clients, `/v1` is the versioned
 * surface used by api-client/MCP/CLI.
 */
export function createApp(
  buildServices: (
    bindings: Record<string, unknown>,
  ) => CoreServices | Promise<CoreServices>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", withServices(buildServices));
  app.onError((err, c) => {
    console.error(sanitizeError(err));
    return c.json({ error: "internal_server_error" }, 500);
  });
  // Unknown API paths keep a JSON 404; non-API paths fall back to plain text
  // so runtimes can layer their own SPA fallback above this app.
  app.notFound((c) =>
    isApiPath(c.req.path)
      ? c.json({ error: "not_found" }, 404)
      : c.text("404 Not Found", 404),
  );

  const api = new Hono<AppEnv>();
  api.get("/health", (c) => c.json({ ok: true }));
  api.route("/auth", authRoutes);
  api.route("/setup", setupRoutes);
  api.route("/actions", actionRoutes);
  api.route("/webhooks", webhookRoutes);
  api.route("/audit-logs", auditRoutes);
  // Public demo endpoints (status is world-readable; reset/search/LLM carry
  // their own guards). Inert unless DEMO_MODE=true.
  api.route("/demo", demoRoutes);
  app.route("/v1", api);
  app.route("/api", api);
  return app;
}
