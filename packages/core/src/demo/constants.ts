import type { LlmPurpose } from "../db/schema";

/**
 * Fixed identifiers for the demo tenant. Every seeded row uses a stable
 * `demo-` prefixed id so the seed is deterministic, inspectable, and safe
 * to re-run (wipe + re-insert).
 */
export const DEMO_TENANT_ID = "demo-tenant";
export const DEMO_TENANT_NAME = "星云商城 · 搜索体验组";

export const DEMO_ADMIN_USER_ID = "demo-user-admin";
export const DEMO_MEMBER_USER_ID = "demo-user-member";
export const DEMO_FAKE_USER_IDS = [
  "demo-user-lin",
  "demo-user-zhou",
  "demo-user-chen",
] as const;

export const DEMO_ACCOUNT_IDS: ReadonlySet<string> = new Set([
  DEMO_ADMIN_USER_ID,
  DEMO_MEMBER_USER_ID,
]);

export const DEMO_ADMIN_EMAIL = "demo-admin@caseloop.dev";
export const DEMO_MEMBER_EMAIL = "demo-member@caseloop.dev";
export const DEMO_PASSWORD = "demo2026";
/** Not a valid hash for either hasher: fake members can never log in. */
export const DEMO_NO_LOGIN_HASH = "demo-no-login";

export const DEMO_CONNECTOR_ID = "demo-connector";
export const DEMO_PLAYBOOK_ID = "demo-playbook";

export const DEMO_LLM_PROVIDER_IDS: Record<LlmPurpose, string> = {
  patrol: "demo-llm-patrol",
  attribution: "demo-llm-attribution",
  description: "demo-llm-description",
  regression: "demo-llm-regression",
};

export const DEMO_PATROL_QUERY_IDS = [
  "demo-pq-1",
  "demo-pq-2",
  "demo-pq-3",
  "demo-pq-4",
  "demo-pq-5",
  "demo-pq-6",
  "demo-pq-7",
  "demo-pq-8",
] as const;

export const DEMO_PATROL_TASK_CORE_ID = "demo-task-core";
export const DEMO_PATROL_TASK_LONGTAIL_ID = "demo-task-longtail";

/**
 * Actions the shared demo accounts may not call. Everything else (case
 * workflow, patrol run, attribution, regression, capture, exports) stays
 * open. Enforced in the action route, so Web/MCP/CLI are all covered.
 */
export const DEMO_GUARDED_ACTIONS: ReadonlySet<string> = new Set([
  "member.invite",
  "member.update",
  "member.resetPassword",
  "member.disable",
  "token.create",
  "token.revoke",
  "connector.create",
  "connector.update",
  "connector.delete",
  "llmProvider.create",
  "llmProvider.update",
  "llmProvider.delete",
  "qjsIntegration.set",
  "qjsIntegration.delete",
  "trust.set",
  "playbook.update",
  "patrolQuery.create",
  "patrolQuery.delete",
  "patrolTask.create",
  "patrolTask.update",
  "patrolTask.delete",
]);
