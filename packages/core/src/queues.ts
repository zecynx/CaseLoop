/** Body of the CASE_ENRICH queue message produced by case.create. */
export interface EnrichQueueMessage {
  caseId: string;
  tenantId: string;
}

/** Body of the CASE_PATROL queue message produced by the patrol dispatcher. */
export interface PatrolQueueMessage {
  taskId: string;
  tenantId: string;
}

/** Body of the CASE_ATTRIBUTION queue message produced by case.transition. */
export interface AttributionQueueMessage {
  caseId: string;
  tenantId: string;
}

/**
 * Body of the CASE_REGRESSION queue message produced on pending_regression.
 * A `qjPoll` message is the delayed self-requeue used to poll QueryJudge.
 */
export interface RegressionQueueMessage {
  caseId: string;
  tenantId: string;
  runId?: string;
  qjPoll?: boolean;
  qjPollAttempts?: number;
}
