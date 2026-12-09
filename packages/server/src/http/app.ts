import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "@caseloop/core/runtime/app";
import type { CoreServices } from "@caseloop/core/runtime/services";

function isApiPath(path: string): boolean {
  return (
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/v1" ||
    path.startsWith("/v1/")
  );
}

/**
 * Mounts core's platform-neutral API app, then the built frontend.
 *
 * Static middleware is registered after core's routes, so `/api/*` and `/v1/*`
 * can never be shadowed by a file. The SPA fallback deliberately skips both
 * API prefixes so unknown API routes keep core's plain 404 instead of
 * returning `index.html`.
 */
export function createHttpApp(deps: {
  services: CoreServices;
  staticDir: string;
}): ReturnType<typeof createApp> {
  const app = createApp(() => deps.services);

  app.use("*", serveStatic({ root: deps.staticDir }));
  app.get("*", (c, next) => {
    if (isApiPath(c.req.path)) return next();
    return serveStatic({ root: deps.staticDir, path: "index.html" })(c, next);
  });

  return app;
}
