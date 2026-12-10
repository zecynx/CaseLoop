import { Hono } from "hono";
import { demoSearch } from "../demo/fixtures";
import { DEMO_RESET_CRON, isDemoMode } from "../demo/gate";
import { demoLlmContent, type DemoLlmMessage } from "../demo/llm-fixture";
import { seedDemoData } from "../demo/seed";
import { type AppEnv, dbFor, services } from "../runtime/context";

export const demoRoutes = new Hono<AppEnv>();

// Public: lets the frontend show demo affordances (landing CTA, banner).
demoRoutes.get("/status", (c) => {
  if (!isDemoMode(services(c).config)) {
    return c.json({ demo: false });
  }
  return c.json({ demo: true, resetCron: DEMO_RESET_CRON });
});

// Deterministic search fixture used by the seeded demo connector.
demoRoutes.get("/search", (c) => {
  if (!isDemoMode(services(c).config)) {
    return c.json({ error: "not_found" }, 404);
  }
  const query = (c.req.query("q") ?? "").trim();
  if (query.length === 0 || query.length > 200) {
    return c.json({ error: "invalid_params" }, 400);
  }
  const rawSize = c.req.query("size");
  const parsed = rawSize === undefined ? 10 : Number.parseInt(rawSize, 10);
  const size = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 20) : 10;
  c.header("Cache-Control", "no-store");
  return c.json(demoSearch(query, size));
});

// Deterministic OpenAI-compatible fixture used by the seeded demo providers.
demoRoutes.post("/llm/v1/chat/completions", async (c) => {
  if (!isDemoMode(services(c).config)) {
    return c.json({ error: "not_found" }, 404);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_params" }, 400);
  }
  const messages = (body as { messages?: unknown }).messages;
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    !messages.every(
      (message) =>
        message !== null &&
        typeof message === "object" &&
        typeof (message as { role?: unknown }).role === "string" &&
        typeof (message as { content?: unknown }).content === "string",
    )
  ) {
    return c.json({ error: "invalid_params" }, 400);
  }
  c.header("Cache-Control", "no-store");
  return c.json({
    id: "chatcmpl-demo",
    object: "chat.completion",
    model: "caseloop-demo",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: demoLlmContent(messages as DemoLlmMessage[]),
        },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
});

// Manual reseed for the demo instance. Guarded by a bearer secret (not by
// session) so it can be triggered from ops tooling right after deploy.
demoRoutes.post("/reset", async (c) => {
  const runtime = services(c);
  const config = runtime.config;
  if (!isDemoMode(config)) {
    return c.json({ error: "not_found" }, 404);
  }
  const token = config.demoResetToken;
  if (token === undefined || token === "") {
    return c.json({ error: "demo_reset_not_configured" }, 503);
  }
  if (c.req.header("Authorization") !== `Bearer ${token}`) {
    return c.json({ error: "unauthorized" }, 401);
  }
  if (config.credentialKey === undefined || config.credentialKey === "") {
    return c.json({ error: "demo_seed_not_configured" }, 503);
  }
  await seedDemoData(dbFor(c), {
    passwords: runtime.passwords,
    credentialKey: config.credentialKey,
    baseUrl: config.demoBaseUrl ?? new URL(c.req.url).origin,
  });
  return c.json({ ok: true });
});
