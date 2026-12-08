import type { ZodType } from "zod";
import type { Database } from "../db/database";
import type { MembershipRole } from "../db/schema";
import type {
  AttributionQueueMessage,
  EnrichQueueMessage,
  PatrolQueueMessage,
} from "../queues";
import type {
  ActionServices,
  AiRunner,
  JobQueue,
  PasswordHasher,
} from "../runtime/services";

export type ActorType = "user" | "token" | "system";

export interface Actor {
  type: ActorType;
  userId: string | null; // null for system actors
  tenantId: string; // may be "" for public actions
  role: MembershipRole | null;
  authMethod: "session" | "token" | "system";
  /** Token scopes; human/system actors are always ["*"]. */
  scopes: string[];
}

export type Permission =
  | { kind: "public" }
  | { kind: "role"; roles: MembershipRole[]; sessionOnly?: boolean };

/**
 * Legacy worker/test shape with uppercase binding names. Core code never reads
 * it; it exists so unmodified worker tests and adapters can pass an `Env`-like
 * object to helper wrappers.
 */
export interface ActionEnvironment {
  CREDENTIAL_KEY?: string;
  CASE_ENRICH?: JobQueue<EnrichQueueMessage>;
  CASE_PATROL?: JobQueue<PatrolQueueMessage>;
  CASE_ATTRIBUTION?: JobQueue<AttributionQueueMessage>;
  AI?: AiRunner;
}

export interface ActionContext {
  db: Database;
  services: ActionServices;
  passwords: PasswordHasher;
  actor: Actor;
  /** Outbound fetch, injectable so connector tests never hit the network. */
  fetchFn: typeof fetch;
}

export interface ActionDef<I = unknown, O = unknown> {
  name: string; // "token.create" style, unique
  description: string; // English, surfaced to M2 MCP tools
  input: ZodType<I>;
  permission: Permission;
  trustDefault: "auto" | "confirm"; // M3 trust policy for system agents
  audit: {
    entity: string;
    /** Derives the audited entity id from the result, falling back to the
     *  validated input for actions whose output does not carry the id
     *  (delete/test keep the one-argument form working). */
    entityId?: (out: O, input: I) => string | null;
    /** Optional output-derived audit detail. Defaults to `{ input }`. */
    detail?: (out: O, input: I) => unknown;
  };
  handler: (ctx: ActionContext, input: I) => Promise<O>;
}

// A1: single ActionError identity across core and worker code.
export { ActionError } from "../errors";

export function defineAction<I, O>(def: ActionDef<I, O>): ActionDef<I, O> {
  return def;
}
