import type {
  AttributionCategory,
  CaseSeverity,
  CaseSource,
  CaseStatus,
  RegressionQjStatus,
  RegressionRunStatus,
  RegressionVerdictMethod,
} from "../db/schema";
import type {
  attributions,
  attributionRuns,
  caseEvents,
  cases,
  regressionRuns,
} from "../db/schema";

/**
 * The spec's case lifecycle. `submitAttribution` never changes the case status;
 * confirm_attribution drives triaged → attributed and reject_attribution drives
 * attributed → triaged. Regression failure (pending_regression → fixing) is a
 * later milestone, but the edge is part of the map already.
 */
export const TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  new: ["triaged"],
  triaged: ["attributed"],
  attributed: ["fixing", "triaged"],
  fixing: ["pending_regression"],
  pending_regression: ["closed", "fixing"],
  closed: ["reopened"],
  reopened: ["triaged"],
};

export class InvalidTransition extends Error {
  constructor(
    public from: CaseStatus,
    public to: CaseStatus,
  ) {
    super(`invalid transition: ${from} -> ${to}`);
    this.name = "InvalidTransition";
  }
}

export function assertTransition(from: CaseStatus, to: CaseStatus): void {
  if (!TRANSITIONS[from].includes(to)) {
    throw new InvalidTransition(from, to);
  }
}

export interface CaseEventDto {
  id: string;
  caseId: string;
  actorType: "user" | "token" | "system";
  actorId: string | null;
  kind: "transition" | "attribution" | "evidence" | "snapshot" | "note";
  fromStatus: CaseStatus | null;
  toStatus: CaseStatus | null;
  /** JSON payload, parsed when valid. */
  payload: unknown;
  createdAt: Date;
}

export interface AttributionDto {
  id: string;
  caseId: string;
  category: AttributionCategory;
  hypothesis: string;
  confidence: number | null;
  /** JSON evidence array, parsed when valid. */
  evidence: unknown;
  status: "proposed" | "confirmed" | "rejected";
  proposedBy: "human" | "agent";
  createdAt: Date;
}

/** Detail read model for the newest attribution playbook run. */
export interface AttributionRunSummary {
  id: string;
  status: "running" | "completed" | "failed";
  llmError: string | null;
  createdAt: Date;
}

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
  variantId: string | null;
  variantKey: string | null;
  recurrenceCount: number;
  createdAt: Date;
  updatedAt: Date;
  events?: CaseEventDto[];
  currentAttribution?: AttributionDto;
  /** Latest proposed attribution, waiting for a human decision. */
  pendingAttribution?: AttributionDto;
  /** Most recent attribution-run summary, for the "last failure" hint. */
  latestAttributionRun?: AttributionRunSummary;
  /** Most recent regression-run summary, for the case detail card. */
  latestRegressionRun?: RegressionRunSummary;
  deduped?: boolean;
}

/** Detail read model for the newest regression run. */
export interface RegressionRunSummary {
  id: string;
  status: RegressionRunStatus;
  verdictMethod: RegressionVerdictMethod | null;
  reason: string | null;
  qjStatus: RegressionQjStatus | null;
  createdAt: Date;
}

/** Stored JSON columns tolerate legacy/plain-text values, as audit does. */
function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function serializeEvent(row: typeof caseEvents.$inferSelect): CaseEventDto {
  return {
    id: row.id,
    caseId: row.caseId,
    actorType: row.actorType,
    actorId: row.actorId,
    kind: row.kind,
    fromStatus: row.fromStatus as CaseStatus | null,
    toStatus: row.toStatus as CaseStatus | null,
    payload: parseJson(row.payload),
    createdAt: row.createdAt,
  };
}

export function serializeAttribution(
  row: typeof attributions.$inferSelect,
): AttributionDto {
  return {
    id: row.id,
    caseId: row.caseId,
    category: row.category,
    hypothesis: row.hypothesis,
    confidence: row.confidence,
    evidence: parseJson(row.evidence),
    status: row.status,
    proposedBy: row.proposedBy,
    createdAt: row.createdAt,
  };
}

/**
 * Case rows never leak `tenantId`: the caller already resolved the actor's
 * tenant, exactly like the M1 member/token DTOs.
 */
export function serializeCase(
  row: typeof cases.$inferSelect,
  events?: (typeof caseEvents.$inferSelect)[],
  attribution?: typeof attributions.$inferSelect,
  pendingAttribution?: typeof attributions.$inferSelect,
  latestAttributionRun?: typeof attributionRuns.$inferSelect,
  latestRegressionRun?: typeof regressionRuns.$inferSelect,
): CaseDto {
  const dto: CaseDto = {
    id: row.id,
    query: row.query,
    title: row.title,
    description: row.description,
    source: row.source,
    status: row.status,
    severity: row.severity,
    assigneeId: row.assigneeId,
    currentAttributionId: row.currentAttributionId,
    variantId: row.variantId,
    variantKey: row.variantKey,
    recurrenceCount: row.recurrenceCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (events !== undefined) {
    dto.events = events.map(serializeEvent);
  }
  if (attribution !== undefined) {
    dto.currentAttribution = serializeAttribution(attribution);
  }
  if (pendingAttribution !== undefined) {
    dto.pendingAttribution = serializeAttribution(pendingAttribution);
  }
  if (latestAttributionRun !== undefined) {
    dto.latestAttributionRun = {
      id: latestAttributionRun.id,
      status: latestAttributionRun.status,
      llmError: latestAttributionRun.llmError,
      createdAt: latestAttributionRun.createdAt,
    };
  }
  if (latestRegressionRun !== undefined) {
    dto.latestRegressionRun = {
      id: latestRegressionRun.id,
      status: latestRegressionRun.status,
      verdictMethod: latestRegressionRun.verdictMethod,
      reason: latestRegressionRun.reason,
      qjStatus: latestRegressionRun.qjStatus,
      createdAt: latestRegressionRun.createdAt,
    };
  }
  return dto;
}
