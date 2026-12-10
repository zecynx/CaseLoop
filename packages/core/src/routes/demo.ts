import { Hono } from "hono";
import { DEMO_RESET_CRON, isDemoMode } from "../demo/gate";
import { type AppEnv, services } from "../runtime/context";

export const demoRoutes = new Hono<AppEnv>();

// Public: lets the frontend show demo affordances (landing CTA, banner).
demoRoutes.get("/status", (c) => {
  if (!isDemoMode(services(c).config)) {
    return c.json({ demo: false });
  }
  return c.json({ demo: true, resetCron: DEMO_RESET_CRON });
});
