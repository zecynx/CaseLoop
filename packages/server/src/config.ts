export interface ServerConfig {
  port: number;
  host: string;
  databasePath: string;
  migrationsDir: string;
  staticDir: string;
  credentialKey?: string;
  cookieSecure: boolean;
  queueConcurrency: number;
}

function positiveInteger(
  name: string,
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

/** Port 0 asks the OS for an ephemeral port (used by tests and `serve`). */
function portNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("PORT must be a non-negative integer");
  }
  return parsed;
}

function optional(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: portNumber(env.PORT, 3000),
    host: env.HOST || "0.0.0.0",
    databasePath: env.DATABASE_PATH || "./data/caseloop.db",
    migrationsDir: env.MIGRATIONS_DIR || "../core/drizzle",
    staticDir: env.STATIC_DIR || "../web/dist",
    credentialKey: optional(env.CREDENTIAL_KEY),
    // Only the literal "false" disables Secure; anything else (including
    // unset) keeps the safe default for TLS deployments.
    cookieSecure: env.COOKIE_SECURE !== "false",
    queueConcurrency: positiveInteger(
      "QUEUE_CONCURRENCY",
      env.QUEUE_CONCURRENCY,
      2,
    ),
  };
}
