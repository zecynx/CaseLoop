export type CaseStatus =
  | "new"
  | "triaged"
  | "attributed"
  | "fixing"
  | "pending_regression"
  | "closed"
  | "reopened";

export type CaseSeverity = "low" | "medium" | "high" | "critical";
export type CaseSource = "manual" | "webhook" | "patrol";

export interface CaseDto {
  id: string;
  query: string;
  title: string | null;
  description: string | null;
  source: CaseSource;
  status: CaseStatus;
  severity: CaseSeverity;
  assigneeId: string | null;
  currentAttributionId: string | null;
  recurrenceCount: number;
  createdAt: string;
  updatedAt: string;
  deduped?: true;
}

export interface CaseListInput {
  status?: CaseStatus;
  source?: CaseSource;
  severity?: CaseSeverity;
  cursor?: string;
}

export interface CaseListOutput {
  rows: CaseDto[];
  nextCursor?: string;
}

export interface CaseCreateInput {
  query: string;
  title?: string;
  description?: string;
  severity?: CaseSeverity;
  source?: CaseSource;
}

export interface CaseSummary {
  total: number;
  open: number;
  closed: number;
  reopened: number;
  awaitingAttribution: number;
  recurrenceTotal: number;
  byStatus: Record<CaseStatus, number>;
  bySeverity: Record<CaseSeverity, number>;
  bySource: Record<CaseSource, number>;
}

export interface CaseExportInput {
  status?: CaseStatus;
  source?: CaseSource;
  severity?: CaseSeverity;
  from?: string;
  to?: string;
  maxRows?: number;
}

export interface CaseExportOutput {
  filename: string;
  contentType: "text/csv; charset=utf-8";
  content: string;
  rowCount: number;
  truncated: boolean;
}

export interface PatrolRunDto {
  id: string;
  taskId: string;
  taskName: string | null;
  status: "running" | "completed" | "failed";
  stats: unknown;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface PatrolRunListInput {
  taskId?: string;
  status?: PatrolRunDto["status"];
  cursor?: string;
  limit?: number;
}

export interface PatrolRunListOutput {
  rows: PatrolRunDto[];
  nextCursor?: string;
}

export interface RegressionRunDto {
  id: string;
  status: "running" | "passed" | "failed" | "error";
  verdictMethod: "rule_replay" | "llm_diff" | null;
  verdict: unknown;
  reason: string | null;
  qjStatus: "pending" | "done" | "failed" | null;
  qjMetrics: unknown;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface ActionMeta {
  name: string;
  description: string;
  inputJsonSchema: unknown;
  permission: unknown;
  trustDefault: "auto" | "confirm";
}

export interface RequestOptions {
  timeoutMs?: number;
}

export interface ClientOptions {
  baseUrl: string;
  token: string;
  /** Defaults to "/v1"; use "/api" for pre-A2 servers. */
  apiPrefix?: string;
  /** Defaults to 10_000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface CaseLoopClient {
  request<T = unknown>(
    action: string,
    input?: unknown,
    opts?: RequestOptions,
  ): Promise<T>;
  meta(): Promise<ActionMeta[]>;
  case: {
    list(input?: CaseListInput): Promise<CaseListOutput>;
    get(input: { id: string }): Promise<CaseDto>;
    create(input: CaseCreateInput): Promise<CaseDto>;
    transition(input: { id: string; to: CaseStatus }): Promise<CaseDto>;
    summary(): Promise<CaseSummary>;
    export(input?: CaseExportInput): Promise<CaseExportOutput>;
  };
  patrolTask: {
    run(input: { id: string }): Promise<{ ok: true; enqueued: boolean }>;
  };
  patrolRun: {
    list(input?: PatrolRunListInput): Promise<PatrolRunListOutput>;
  };
  regression: {
    run(input: { caseId: string }): Promise<unknown>;
    list(input: { caseId: string }): Promise<RegressionRunDto[]>;
  };
}
