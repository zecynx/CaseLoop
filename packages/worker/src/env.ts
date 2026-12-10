import type {
  AttributionQueueMessage,
  EnrichQueueMessage,
  PatrolQueueMessage,
  RegressionQueueMessage,
} from "@caseloop/core/queues";

export type {
  AttributionQueueMessage,
  EnrichQueueMessage,
  PatrolQueueMessage,
  RegressionQueueMessage,
} from "@caseloop/core/queues";

export interface Env {
  DB: D1Database;
  SESSIONS: KVNamespace;
  ASSETS: Fetcher;
  /** AES-256-GCM key for connector credentials: 64 hex or 44 base64 chars. */
  CREDENTIAL_KEY?: string;
  /** Set to the literal "false" to omit the Secure flag from session cookies. */
  COOKIE_SECURE?: string;
  /** Queue produced by case.create and consumed by the enrichment agent. */
  CASE_ENRICH?: Queue<EnrichQueueMessage>;
  /** Queue produced by the patrol dispatcher and consumed by the patrol agent. */
  CASE_PATROL?: Queue<PatrolQueueMessage>;
  /** Queue produced on triage and consumed by the attribution agent. */
  CASE_ATTRIBUTION?: Queue<AttributionQueueMessage>;
  /** Queue produced on pending_regression and consumed by the regression agent. */
  CASE_REGRESSION?: Queue<RegressionQueueMessage>;
  /** Workers AI binding for LLM judging; rules run without it. */
  AI?: Ai;
  /** Demo-only switch; set only in the [env.demo] wrangler block. */
  DEMO_MODE?: string;
  /** Bearer secret for POST /api/demo/reset. */
  DEMO_RESET_TOKEN?: string;
  /** Public origin used by seeded demo connector/LLM endpoints. */
  DEMO_BASE_URL?: string;
  /**
   * Test-only binding: drizzle migrations injected by vitest.config.ts via
   * `readD1Migrations`, then applied by each test file's `beforeAll`.
   * Never set in production.
   */
  TEST_MIGRATIONS?: string[];
}
