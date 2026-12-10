import type { CoreConfig } from "../runtime/services";

/** Daily demo reseed schedule (UTC), declared in wrangler.toml [triggers]. */
export const DEMO_RESET_CRON = "47 3 * * *";

/** Demo features exist only when the deployment opts in via [env.demo]. */
export function isDemoMode(config: CoreConfig): boolean {
  return config.demoMode === true;
}
