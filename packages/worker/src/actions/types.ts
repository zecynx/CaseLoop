import type { ZodType } from "zod";
import type { DrizzleDb } from "../db/client";
import type { MembershipRole } from "../db/schema";
import type { Env } from "../env";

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

/** Environment bindings an action may need beyond DB/KV. */
export interface ActionEnvironment {
  CREDENTIAL_KEY?: string;
  CASE_ENRICH?: Env["CASE_ENRICH"];
  CASE_PATROL?: Env["CASE_PATROL"];
  CASE_ATTRIBUTION?: Env["CASE_ATTRIBUTION"];
  AI?: Env["AI"];
}

export interface ActionContext {
  db: DrizzleDb;
  kv: KVNamespace;
  env: ActionEnvironment;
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
  };
  handler: (ctx: ActionContext, input: I) => Promise<O>;
}

export class ActionError extends Error {
  constructor(
    public status: number,
    public code: string,
    public issues?: unknown,
  ) {
    super(code);
    this.name = "ActionError";
  }
}

export function defineAction<I, O>(def: ActionDef<I, O>): ActionDef<I, O> {
  return def;
}
