import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// QueryJudge-style timestamp helper: integer unix seconds, DB-side default.
const createdAt = () =>
  integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`);

const updatedAt = () =>
  integer("updated_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`);

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  status: text("status", { enum: ["active", "disabled"] })
    .notNull()
    .default("active"),
  createdAt: createdAt(),
});

export type MembershipRole = "tenant_admin" | "member" | "viewer";

export const memberships = sqliteTable(
  "memberships",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    role: text("role", {
      enum: ["tenant_admin", "member", "viewer"],
    }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("memberships_user_tenant_idx").on(t.userId, t.tenantId)],
);

export const setupState = sqliteTable("setup_state", {
  id: text("id").primaryKey(),
  createdAt: createdAt(),
});

export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  userId: text("user_id").notNull(),
  name: text("name").notNull(),
  scopes: text("scopes"), // JSON 数组，nullable（null = ["*"]）
  prefix: text("prefix").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
});

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id"), // null = system action
    action: text("action").notNull(), // "token.create"
    entity: text("entity").notNull(),
    entityId: text("entity_id"),
    detail: text("detail"), // JSON, redacted
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_logs_tenant_id_created_at_idx").on(t.tenantId, t.createdAt),
  ],
);

export type CaseSource = "manual" | "webhook" | "patrol";
export type CaseStatus =
  | "new"
  | "triaged"
  | "attributed"
  | "fixing"
  | "pending_regression"
  | "closed"
  | "reopened";
export type CaseSeverity = "low" | "medium" | "high" | "critical";

export const cases = sqliteTable(
  "cases",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    query: text("query").notNull(),
    title: text("title"),
    description: text("description"),
    source: text("source", { enum: ["manual", "webhook", "patrol"] }).notNull(),
    status: text("status", {
      enum: [
        "new",
        "triaged",
        "attributed",
        "fixing",
        "pending_regression",
        "closed",
        "reopened",
      ],
    })
      .notNull()
      .default("new"),
    severity: text("severity", {
      enum: ["low", "medium", "high", "critical"],
    })
      .notNull()
      .default("medium"),
    assigneeId: text("assignee_id"),
    currentAttributionId: text("current_attribution_id"),
    variantId: text("variant_id"),
    variantKey: text("variant_key"),
    recurrenceCount: integer("recurrence_count").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("cases_tenant_status_idx").on(t.tenantId, t.status),
    index("cases_tenant_query_idx").on(t.tenantId, t.query),
    index("cases_tenant_variant_idx").on(t.tenantId, t.variantId),
    index("cases_tenant_variant_key_idx").on(t.tenantId, t.variantKey),
  ],
);

export const caseEvents = sqliteTable(
  "case_events",
  {
    id: text("id").primaryKey(),
    caseId: text("case_id")
      .notNull()
      .references(() => cases.id),
    actorType: text("actor_type", { enum: ["user", "token", "system"] }).notNull(),
    actorId: text("actor_id"),
    kind: text("kind", {
      enum: ["transition", "attribution", "evidence", "snapshot", "note"],
    }).notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    payload: text("payload"), // JSON
    createdAt: createdAt(),
  },
  (t) => [index("case_events_case_created_idx").on(t.caseId, t.createdAt)],
);

export type AttributionCategory =
  | "分词"
  | "同义词"
  | "召回"
  | "排序"
  | "数据"
  | "前端"
  | "其他";

export const attributions = sqliteTable(
  "attributions",
  {
    id: text("id").primaryKey(),
    caseId: text("case_id")
      .notNull()
      .references(() => cases.id),
    category: text("category", {
      enum: ["分词", "同义词", "召回", "排序", "数据", "前端", "其他"],
    }).notNull(),
    hypothesis: text("hypothesis").notNull(),
    confidence: integer("confidence"), // 0-100，可空（人类归因）
    evidence: text("evidence"), // JSON 数组
    status: text("status", { enum: ["proposed", "confirmed", "rejected"] })
      .notNull()
      .default("proposed"),
    proposedBy: text("proposed_by", { enum: ["human", "agent"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("attributions_case_idx").on(t.caseId)],
);

export const snapshots = sqliteTable(
  "snapshots",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    caseId: text("case_id").references(() => cases.id),
    connectorId: text("connector_id").notNull(),
    query: text("query").notNull(),
    items: text("items").notNull(), // normalized JSON 数组
    rawJson: text("raw_json"), // 截断存储
    truncated: integer("truncated", { mode: "boolean" })
      .notNull()
      .default(false),
    diffSummary: text("diff_summary"), // vs 同 case+connector 前一快照，首个为 null
    trigger: text("trigger", {
      enum: ["manual", "enrichment", "patrol", "regression"],
    }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("snapshots_tenant_case_idx").on(t.tenantId, t.caseId),
    index("snapshots_tenant_created_idx").on(t.tenantId, t.createdAt),
  ],
);

export const searchConnectors = sqliteTable("search_connectors", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  type: text("type", { enum: ["generic", "elasticsearch", "solr"] }).notNull(),
  endpoint: text("endpoint").notNull(),
  authConfig: text("auth_config").notNull(), // enc:v1:… 加密 JSON
  requestTpl: text("request_tpl").notNull(),
  responseMap: text("response_map").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const trustPolicies = sqliteTable(
  "trust_policies",
  {
    tenantId: text("tenant_id").notNull(),
    action: text("action").notNull(),
    trust: text("trust", { enum: ["auto", "confirm"] }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.action] })],
);

export type LlmPurpose = "patrol" | "attribution" | "description" | "regression";
export type LlmProviderType = "openai_compat" | "workers_ai";

export const llmProviders = sqliteTable("llm_providers", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  purpose: text("purpose", {
    enum: ["patrol", "attribution", "description", "regression"],
  }).notNull(),
  type: text("type", { enum: ["openai_compat", "workers_ai"] }).notNull(),
  baseUrl: text("base_url"), // nullable；openai_compat 必填
  model: text("model").notNull(),
  apiKey: text("api_key"), // enc:v1:…，nullable
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const patrolQueries = sqliteTable(
  "patrol_queries",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    query: text("query").notNull(),
    layer: text("layer").notNull(), // 分层标签，1..50 字符
    createdAt: createdAt(),
  },
  (t) => [index("patrol_queries_tenant_layer_idx").on(t.tenantId, t.layer)],
);

export const patrolTasks = sqliteTable(
  "patrol_tasks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    connectorId: text("connector_id").notNull(), // 无 FK：connector 删除后 run 记失败
    layers: text("layers").notNull(), // JSON 数组
    intervalMinutes: integer("interval_minutes").notNull().default(60),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    ruleConfig: text("rule_config"), // JSON，nullable
    llmJudge: integer("llm_judge", { mode: "boolean" })
      .notNull()
      .default(false),
    sampleSize: integer("sample_size").notNull().default(10),
    llmThreshold: integer("llm_threshold").notNull().default(2), // 0-3 分制，平均分 < 阈值判命中
    lastRunAt: integer("last_run_at", { mode: "timestamp" }),
    nextRunAt: integer("next_run_at", { mode: "timestamp" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("patrol_tasks_enabled_next_run_at_idx").on(t.enabled, t.nextRunAt),
  ],
);

export type PatrolRunStatus = "running" | "completed" | "failed";

export const patrolRuns = sqliteTable("patrol_runs", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  taskId: text("task_id").notNull(),
  status: text("status", {
    enum: ["running", "completed", "failed"],
  }).notNull(),
  stats: text("stats"), // JSON，nullable
  startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
  finishedAt: integer("finished_at", { mode: "timestamp" }),
  createdAt: createdAt(),
});

export const patrolHits = sqliteTable(
  "patrol_hits",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    runId: text("run_id").notNull(),
    taskId: text("task_id").notNull(),
    query: text("query").notNull(),
    rule: text("rule").notNull(),
    detail: text("detail").notNull(), // JSON
    caseId: text("case_id"), // null = trust confirm 时未开 case
    // M6: 命中现场冻结。存量行为 null。
    snapshotId: text("snapshot_id"),
    ruleConfig: text("rule_config"), // JSON {ruleConfig, llmThreshold, sampleSize}
    createdAt: createdAt(),
  },
  (t) => [index("patrol_hits_tenant_created_idx").on(t.tenantId, t.createdAt)],
);

export const playbooks = sqliteTable(
  "playbooks",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    steps: text("steps").notNull(), // JSON PlaybookStep[]
    isDefault: integer("is_default", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("playbooks_tenant_idx").on(t.tenantId)],
);

export type RegressionRunStatus = "running" | "passed" | "failed" | "error";
export type RegressionVerdictMethod = "rule_replay" | "llm_diff";
export type RegressionQjStatus = "pending" | "done" | "failed";

export const regressionRuns = sqliteTable(
  "regression_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    caseId: text("case_id").notNull(),
    status: text("status", {
      enum: ["running", "passed", "failed", "error"],
    }).notNull(),
    verdictMethod: text("verdict_method", {
      enum: ["rule_replay", "llm_diff"],
    }),
    baselineSnapshotId: text("baseline_snapshot_id"),
    candidateSnapshotId: text("candidate_snapshot_id"),
    verdict: text("verdict"), // JSON，nullable
    reason: text("reason"), // 基础设施/流程错误原因，nullable
    qjRoundId: text("qj_round_id"),
    qjStatus: text("qj_status", {
      enum: ["pending", "done", "failed"],
    }),
    qjMetrics: text("qj_metrics"), // JSON，nullable
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("regression_runs_tenant_case_idx").on(t.tenantId, t.caseId),
  ],
);

/** Per-tenant QueryJudge integration; `config` is an enc:v1 encrypted JSON. */
export const qjIntegrations = sqliteTable("qj_integrations", {
  tenantId: text("tenant_id").primaryKey(),
  config: text("config").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Node runtime's durable job queue; unused (empty) on Cloudflare Queues. */
export const queueJobs = sqliteTable(
  "queue_jobs",
  {
    id: text("id").primaryKey(),
    queue: text("queue", {
      enum: [
        "case-enrich",
        "case-patrol",
        "case-attribution",
        "case-regression",
      ],
    }).notNull(),
    body: text("body").notNull(),
    status: text("status", {
      enum: ["pending", "running", "done", "failed"],
    })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: integer("available_at", { mode: "timestamp" }).notNull(),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("queue_jobs_status_available_idx").on(t.status, t.availableAt),
  ],
);

export type AttributionRunStatus = "running" | "completed" | "failed";

export const attributionRuns = sqliteTable(
  "attribution_runs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    caseId: text("case_id").notNull(),
    playbookId: text("playbook_id").notNull(),
    status: text("status", {
      enum: ["running", "completed", "failed"],
    }).notNull(),
    steps: text("steps"), // JSON StepResult[]，nullable
    llmError: text("llm_error"), // nullable
    attributionId: text("attribution_id"), // 产出的归因，nullable
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("attribution_runs_tenant_case_idx").on(t.tenantId, t.caseId),
  ],
);
