import type { Database } from "../db/database";
import type {
  AttributionQueueMessage,
  EnrichQueueMessage,
  PatrolQueueMessage,
  RegressionQueueMessage,
} from "../queues";

/** The subset of a KV namespace the session layer needs. */
export interface SessionStore {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Password hashing is injected: Argon2/WASM belongs to the runtime adapter. */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

/**
 * Queue producer port. `delaySeconds` is part of the contract from day one:
 * M6 polls QueryJudge rounds by re-enqueueing delayed messages.
 */
export interface JobQueue<T> {
  send(body: T, options?: { delaySeconds?: number }): Promise<unknown>;
  sendBatch?(
    messages: { body: T; delaySeconds?: number }[],
  ): Promise<unknown>;
}

/** The subset of Workers AI an action or consumer needs. */
export interface AiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** Runtime services injected into actions and queue consumers. */
export interface ActionServices {
  credentialKey?: string;
  enrichQueue?: JobQueue<EnrichQueueMessage>;
  patrolQueue?: JobQueue<PatrolQueueMessage>;
  attributionQueue?: JobQueue<AttributionQueueMessage>;
  regressionQueue?: JobQueue<RegressionQueueMessage>;
  ai?: AiRunner;
}

/** Configuration every runtime adapter supplies. */
export interface CoreConfig {
  credentialKey?: string;
  secureCookies?: boolean; // default true
  /** Demo-only switch; never true for self-hosted/default deployments. */
  demoMode?: boolean;
  /** Bearer secret for POST /api/demo/reset. */
  demoResetToken?: string;
  /** Public origin the demo connector/LLM providers point back to. */
  demoBaseUrl?: string;
}

/** Everything an HTTP app or queue consumer needs from its runtime. */
export interface CoreServices {
  db: Database;
  sessions: SessionStore;
  passwords: PasswordHasher;
  config: CoreConfig;
  queues: {
    enrich?: JobQueue<EnrichQueueMessage>;
    patrol?: JobQueue<PatrolQueueMessage>;
    attribution?: JobQueue<AttributionQueueMessage>;
    regression?: JobQueue<RegressionQueueMessage>;
  };
  ai?: AiRunner;
  fetchFn?: typeof fetch;
}

/** Narrows runtime services to the action-facing subset. */
export function actionServices(services: CoreServices): ActionServices {
  return {
    credentialKey: services.config.credentialKey,
    enrichQueue: services.queues.enrich,
    patrolQueue: services.queues.patrol,
    attributionQueue: services.queues.attribution,
    regressionQueue: services.queues.regression,
    ai: services.ai,
  };
}
