import { Hono } from "hono";
import { authRoutes, setupRoutes } from "../routes/auth";
import { type AppEnv, withServices } from "./context";
import type { CoreServices } from "./services";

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
    console.error(err);
    return c.json({ error: "internal_server_error" }, 500);
  });

  const api = new Hono<AppEnv>();
  api.get("/health", (c) => c.json({ ok: true }));
  api.route("/auth", authRoutes);
  api.route("/setup", setupRoutes);
  app.route("/v1", api);
  app.route("/api", api);
  return app;
}
