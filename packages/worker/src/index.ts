import { Hono } from "hono";
import type { Env } from "./env";

const app = new Hono<{ Bindings: Env }>();

/**
 * Placeholder: Task 5 replaces this with the real implementation that strips
 * DrizzleQueryError bound parameters (which may contain token hashes) before
 * logging, using a constructor-name fallback for duplicated drizzle bundles.
 */
function sanitizeError(err: unknown): unknown {
  return err;
}

app.onError((err, c) => {
  console.error(sanitizeError(err));
  return c.json({ error: "internal_server_error" }, 500);
});

app.get("/api/health", (c) => c.json({ ok: true }));

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;
