import { Hono } from "hono";
import { DEMO_RESET_CRON, isDemoMode } from "../demo/gate";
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
