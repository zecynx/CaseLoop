export interface Env {
  DB: D1Database;
  SESSIONS: KVNamespace;
  ASSETS: Fetcher;
  /** AES-256-GCM key for connector credentials: 64 hex or 44 base64 chars. */
  CREDENTIAL_KEY?: string;
  /**
   * Test-only binding: drizzle migrations injected by vitest.config.ts via
   * `readD1Migrations`, then applied by each test file's `beforeAll`.
   * Never set in production.
   */
  TEST_MIGRATIONS?: string[];
}
