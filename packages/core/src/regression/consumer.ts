import { and, asc, desc, eq, sql } from "drizzle-orm";
import { findCase, eventActor, transitionCaseCore } from "../actions/case";
import { findLlmProvider } from "../actions/llm-provider";
import type { Actor } from "../actions/types";
import { writeAuditLog } from "../audit/log";
import type { NormalizedItem } from "../connector/rest";
import { decryptCredential, loadCredentialKey } from "../crypto/credentials";
import type { Database } from "../db/database";
import {
  caseEvents,
  cases,
  patrolHits,
  patrolTasks,
  regressionRuns,
  searchConnectors,
  snapshots,
  type LlmPurpose,
} from "../db/schema";
import {
  captureSnapshotCore,
  parseDiffSummary,
  parseItems,
  type SnapshotDto,
} from "../domain/capture";
import {
  judgeRelevance,
  LlmError,
  proposeRegressionVerdict,
  type LlmProviderConfig,
} from "../domain/llm";
import {
  parseFrozenRuleConfig,
  parseTaskRuleConfig,
  replayPatrolRules,
  type FrozenRuleConfig,
} from "../domain/regression-rules";
import type { RegressionQueueMessage } from "../queues";
import type { ActionServices } from "../runtime/services";
import {
  loadQjConfig,
  qjCreateRound,
  qjEnsureQuery,
  qjImportResults,
  qjMetrics,
  qjProgress,
  qjStartRound,
  QjError,
} from "../qj/client";

const QJ_POLL_DELAY_SECONDS = 60;
const QJ_POLL_LIMIT = 30;

export interface RegressionConsumerDeps {
  db: Database;
  services: ActionServices;
  fetchFn: typeof fetch;
}

function systemActor(tenantId: string): Actor {
  return {
    type: "system",
    userId: null,
    tenantId,
    role: null,
    authMethod: "system",
    scopes: ["*"],
  };
}

async function writeEvidence(
  db: Database,
  tenantId: string,
  caseId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.insert(caseEvents).values({
    id: crypto.randomUUID(),
    caseId,
    ...eventActor(systemActor(tenantId)),
    kind: "evidence",
    payload: JSON.stringify(payload),
    createdAt: new Date(),
  });
}

async function markError(
  db: Database,
  tenantId: string,
  caseId: string,
  runId: string,
  reason: string,
): Promise<void> {
  await db
    .update(regressionRuns)
    .set({ status: "error", reason, finishedAt: new Date() })
    .where(eq(regressionRuns.id, runId));
  await writeEvidence(db, tenantId, caseId, {
    type: "regression_error",
    runId,
    reason,
  });
}

/**
 * Resolve the tenant's patrol provider into the plain shape domain/llm.ts
 * expects. Same semantics as the patrol consumer: missing provider is a
 * configuration failure, never a silent pass.
 */
async function resolveProvider(
  db: Database,
  services: ActionServices,
  tenantId: string,
  purpose: LlmPurpose,
): Promise<LlmProviderConfig | null> {
  const row = await findLlmProvider(db, tenantId, purpose);
  if (row === undefined) return null;

  let apiKey: string | null = null;
  if (row.apiKey !== null) {
    let key: CryptoKey | null;
    try {
      key = await loadCredentialKey({
        CREDENTIAL_KEY: services.credentialKey,
      });
    } catch {
      throw new LlmError(
        "llm_not_configured",
        `${purpose} provider credential is unusable`,
      );
    }
    if (key === null) {
      throw new LlmError(
        "llm_not_configured",
        "credential key is not configured",
      );
    }
    try {
      apiKey = await decryptCredential(key, row.apiKey);
    } catch {
      throw new LlmError(
        "llm_not_configured",
        `${purpose} provider credential could not be decrypted`,
      );
    }
  }

  return {
    type: row.type,
    baseUrl: row.baseUrl,
    model: row.model,
    apiKey,
  };
}

async function latestCaseSnapshot(
  db: Database,
  tenantId: string,
  caseId: string,
) {
  const [row] = await db
    .select()
    .from(snapshots)
    .where(
      and(eq(snapshots.tenantId, tenantId), eq(snapshots.caseId, caseId)),
    )
    .orderBy(desc(snapshots.createdAt), sql`rowid desc`)
    .limit(1);
  return row;
}

async function snapshotById(db: Database, tenantId: string, id: string) {
  const [row] = await db
    .select()
    .from(snapshots)
    .where(and(eq(snapshots.tenantId, tenantId), eq(snapshots.id, id)))
    .limit(1);
  return row;
}

/** Legacy hits have no snapshot_id; the patrol evidence event is the source. */
async function timelineSnapshotId(
  db: Database,
  caseId: string,
): Promise<string | null> {
  const events = await db
    .select({ payload: caseEvents.payload })
    .from(caseEvents)
    .where(
      and(eq(caseEvents.caseId, caseId), eq(caseEvents.kind, "evidence")),
    )
    .orderBy(desc(caseEvents.createdAt), sql`rowid desc`)
    .limit(25);

  for (const event of events) {
    if (event.payload === null) continue;
    try {
      const payload: unknown = JSON.parse(event.payload);
      if (payload === null || typeof payload !== "object") continue;
      const record = payload as Record<string, unknown>;
      if (record.patrol === true && typeof record.snapshotId === "string") {
        return record.snapshotId;
      }
    } catch {
      // Corrupt legacy payload: keep looking.
    }
  }
  return null;
}

async function connectorExists(
  db: Database,
  tenantId: string,
  connectorId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: searchConnectors.id })
    .from(searchConnectors)
    .where(
      and(
        eq(searchConnectors.tenantId, tenantId),
        eq(searchConnectors.id, connectorId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function firstConnectorId(
  db: Database,
  tenantId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: searchConnectors.id })
    .from(searchConnectors)
    .where(eq(searchConnectors.tenantId, tenantId))
    .orderBy(asc(searchConnectors.createdAt), asc(searchConnectors.id))
    .limit(1);
  return row?.id ?? null;
}

async function chooseConnector(
  db: Database,
  tenantId: string,
  candidates: (string | null | undefined)[],
): Promise<string | null> {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) {
      if (await connectorExists(db, tenantId, candidate)) return candidate;
    }
  }
  return firstConnectorId(db, tenantId);
}

function replayableRules(
  rules: string[],
  config: FrozenRuleConfig,
  baselineItems: NormalizedItem[] | null,
  candidateItems: NormalizedItem[],
): string[] {
  return rules.filter((rule) => {
    switch (rule) {
      case "zero_results":
        return config.ruleConfig.zeroResults !== false;
      case "result_count_drop":
        return (
          baselineItems !== null &&
          baselineItems.length > 0 &&
          config.ruleConfig.resultCountDropPct !== undefined
        );
      case "category_concentration": {
        const categorized = candidateItems.filter(
          (item) => item.category !== null && item.category !== "",
        ).length;
        return (
          categorized >= 3 &&
          config.ruleConfig.categoryConcentrationPct !== undefined
        );
      }
      case "llm_low_relevance":
        return candidateItems.length > 0;
      default:
        return false;
    }
  });
}

async function finishRun(
  db: Database,
  runId: string,
  input: {
    status: "passed" | "failed";
    verdictMethod: "rule_replay" | "llm_diff";
    verdict: Record<string, unknown>;
    baselineSnapshotId: string | null;
    candidateSnapshotId: string;
  },
): Promise<void> {
  await db
    .update(regressionRuns)
    .set({
      status: input.status,
      verdictMethod: input.verdictMethod,
      baselineSnapshotId: input.baselineSnapshotId,
      candidateSnapshotId: input.candidateSnapshotId,
      verdict: JSON.stringify(input.verdict),
      finishedAt: new Date(),
    })
    .where(eq(regressionRuns.id, runId));
}

async function autoReturnToFixing(
  deps: RegressionConsumerDeps,
  tenantId: string,
  caseId: string,
  runId: string,
): Promise<void> {
  try {
    await transitionCaseCore(
      { db: deps.db, services: deps.services },
      systemActor(tenantId),
      caseId,
      "fixing",
    );
    // System-agent mutation audit; best-effort by design.
    await writeAuditLog(deps.db, {
      tenantId,
      userId: null,
      action: "regression.run",
      entity: "case",
      entityId: caseId,
      detail: { runId, verdict: "failed" },
    });
  } catch (error) {
    // The verdict is already durable; a race with a human must not retry it.
    console.error("regression: failed to return case to fixing", error);
  }
}

function qjErrorCode(error: unknown): string {
  return error instanceof QjError ? error.code : "internal";
}

async function failQj(
  db: Database,
  tenantId: string,
  caseId: string,
  runId: string,
  code: string,
): Promise<void> {
  await db
    .update(regressionRuns)
    .set({ qjStatus: "failed" })
    .where(eq(regressionRuns.id, runId));
  await writeEvidence(db, tenantId, caseId, {
    type: "qj_failed",
    runId,
    code,
  });
}

/**
 * Best-effort auxiliary evidence: create a QJ round from the candidate
 * snapshot, start it, and schedule a delayed self-poll. Any failure lands on
 * qjStatus and never changes the local verdict or case status.
 */
async function startQjTrack(
  deps: RegressionConsumerDeps,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
  runId: string,
  candidate: SnapshotDto,
): Promise<void> {
  const { db, services, fetchFn } = deps;
  const queue = services.regressionQueue;
  if (queue === undefined) {
    // Without a poller a round would be orphaned; keep qjStatus null.
    return;
  }

  const config = await loadQjConfig(db, services, tenantId);
  if (config === null) return;

  try {
    await qjEnsureQuery(config, caseRow.query, fetchFn);
    const roundId = await qjCreateRound(
      config,
      `CaseLoop ${caseRow.id} ${runId}`,
      fetchFn,
    );
    await qjImportResults(
      config,
      roundId,
      candidate.items,
      caseRow.query,
      fetchFn,
    );
    await qjStartRound(config, roundId, fetchFn);

    await db
      .update(regressionRuns)
      .set({ qjRoundId: roundId, qjStatus: "pending" })
      .where(eq(regressionRuns.id, runId));

    await queue.send(
      { caseId: caseRow.id, tenantId, runId, qjPoll: true, qjPollAttempts: 1 },
      { delaySeconds: QJ_POLL_DELAY_SECONDS },
    );
  } catch (error) {
    const code = qjErrorCode(error);
    console.error("regression: qj track failed", code, error);
    await failQj(db, tenantId, caseRow.id, runId, code);
  }
}

async function processQjPoll(
  deps: RegressionConsumerDeps,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
  run: typeof regressionRuns.$inferSelect,
  message: RegressionQueueMessage,
): Promise<void> {
  const { db, services, fetchFn } = deps;
  if (run.qjStatus !== "pending" || run.qjRoundId === null) return;

  const config = await loadQjConfig(db, services, tenantId);
  if (config === null) {
    await failQj(db, tenantId, caseRow.id, run.id, "not_configured");
    return;
  }

  try {
    const progress = await qjProgress(config, run.qjRoundId, fetchFn);
    if (progress.status === "done") {
      const metrics = await qjMetrics(config, run.qjRoundId, fetchFn);
      await db
        .update(regressionRuns)
        .set({
          qjStatus: "done",
          qjMetrics: metrics === undefined ? null : JSON.stringify(metrics),
        })
        .where(eq(regressionRuns.id, run.id));
      await writeEvidence(db, tenantId, caseRow.id, {
        type: "qj_metrics",
        runId: run.id,
        metrics,
      });
      return;
    }

    const attempts = message.qjPollAttempts ?? 0;
    if (attempts >= QJ_POLL_LIMIT) {
      await failQj(db, tenantId, caseRow.id, run.id, "timeout");
      return;
    }

    const queue = services.regressionQueue;
    if (queue === undefined) {
      await failQj(db, tenantId, caseRow.id, run.id, "queue_missing");
      return;
    }
    await queue.send(
      {
        caseId: caseRow.id,
        tenantId,
        runId: run.id,
        qjPoll: true,
        qjPollAttempts: attempts + 1,
      },
      { delaySeconds: QJ_POLL_DELAY_SECONDS },
    );
  } catch (error) {
    const code = qjErrorCode(error);
    console.error("regression: qj poll failed", code, error);
    await failQj(db, tenantId, caseRow.id, run.id, code);
  }
}

interface LlmDiffOptions {
  baseline?: typeof snapshots.$inferSelect | null;
  candidate?: SnapshotDto | null;
  degradedReason?: string;
}

function llmSnapshotInput(items: NormalizedItem[], diffSummary: unknown) {
  return {
    items: items.slice(0, 5).map((item) => ({
      title: item.title ?? "",
      category: item.category ?? "",
    })),
    diffSummary,
  };
}

/**
 * Judge a before/after snapshot pair with the regression-purpose provider.
 * Used for cases without patrol evidence and for rule replays whose frozen
 * config or baseline cannot be reconstructed (degraded verdict).
 */
async function runLlmDiff(
  deps: RegressionConsumerDeps,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
  runId: string,
  options: LlmDiffOptions = {},
): Promise<void> {
  const { db, services, fetchFn } = deps;

  const baseline =
    options.baseline ?? (await latestCaseSnapshot(db, tenantId, caseRow.id));
  if (baseline === undefined || baseline === null) {
    await markError(db, tenantId, caseRow.id, runId, "no_baseline");
    return;
  }

  let candidate = options.candidate ?? null;
  if (candidate !== null && candidate.connectorId !== baseline.connectorId) {
    // llm_diff must compare two snapshots from the same connector. A candidate
    // captured by the rule-replay connector is re-captured from the baseline's
    // connector before the LLM sees it.
    candidate = null;
  }
  if (candidate === null) {
    const connectorId = await chooseConnector(db, tenantId, [
      baseline.connectorId,
    ]);
    if (connectorId === null) {
      await markError(db, tenantId, caseRow.id, runId, "no_connector");
      return;
    }
    try {
      candidate = await captureSnapshotCore(
        { db, services, fetchFn },
        {
          tenantId,
          connectorId,
          query: caseRow.query,
          caseId: caseRow.id,
          trigger: "regression",
        },
      );
    } catch {
      await markError(db, tenantId, caseRow.id, runId, "capture_failed");
      return;
    }
  }

  let provider: LlmProviderConfig | null;
  try {
    provider = await resolveProvider(db, services, tenantId, "regression");
  } catch (error) {
    if (error instanceof LlmError) {
      await markError(db, tenantId, caseRow.id, runId, error.code);
      return;
    }
    throw error;
  }
  if (provider === null) {
    await markError(db, tenantId, caseRow.id, runId, "llm_not_configured");
    return;
  }

  let verdict;
  try {
    verdict = await proposeRegressionVerdict(
      { fetchFn, ai: services.ai },
      provider,
      {
        query: caseRow.query,
        description: caseRow.description,
        severity: caseRow.severity,
        before: llmSnapshotInput(
          parseItems(baseline.items),
          parseDiffSummary(baseline.diffSummary),
        ),
        after: llmSnapshotInput(candidate.items, candidate.diffSummary),
      },
    );
  } catch (error) {
    if (error instanceof LlmError) {
      await markError(db, tenantId, caseRow.id, runId, error.code);
      return;
    }
    throw error;
  }

  const payload: Record<string, unknown> = {
    method: "llm_diff",
    passed: verdict.passed,
    confidence: verdict.confidence,
    reasoning: verdict.reasoning,
    baselineSnapshotId: baseline.id,
    candidateSnapshotId: candidate.id,
    ...(options.degradedReason === undefined
      ? {}
      : { degraded: true, degradedReason: options.degradedReason }),
  };

  await finishRun(db, runId, {
    status: verdict.passed ? "passed" : "failed",
    verdictMethod: "llm_diff",
    verdict: payload,
    baselineSnapshotId: baseline.id,
    candidateSnapshotId: candidate.id,
  });

  await writeEvidence(
    db,
    tenantId,
    caseRow.id,
    verdict.passed
      ? { type: "regression_passed", runId, method: "llm_diff" }
      : { type: "regression_failed", runId, verdict: payload },
  );

  if (!verdict.passed) {
    await autoReturnToFixing(deps, tenantId, caseRow.id, runId);
  }

  await startQjTrack(deps, tenantId, caseRow, runId, candidate);
}

async function processRuleReplay(
  deps: RegressionConsumerDeps,
  tenantId: string,
  caseRow: typeof cases.$inferSelect,
  runId: string,
  latestHit: typeof patrolHits.$inferSelect,
): Promise<void> {
  const { db, services, fetchFn } = deps;

  const hits = await db
    .select()
    .from(patrolHits)
    .where(
      and(
        eq(patrolHits.tenantId, tenantId),
        eq(patrolHits.runId, latestHit.runId),
        eq(patrolHits.query, latestHit.query),
      ),
    )
    .orderBy(asc(patrolHits.createdAt), sql`rowid asc`);
  const rules = [
    ...new Set((hits.length === 0 ? [latestHit] : hits).map((hit) => hit.rule)),
  ];

  const [task] = await db
    .select()
    .from(patrolTasks)
    .where(
      and(
        eq(patrolTasks.tenantId, tenantId),
        eq(patrolTasks.id, latestHit.taskId),
      ),
    )
    .limit(1);

  let baseline = null;
  if (latestHit.snapshotId !== null) {
    baseline = await snapshotById(db, tenantId, latestHit.snapshotId);
  }
  if (baseline === null) {
    const fallbackId = await timelineSnapshotId(db, caseRow.id);
    if (fallbackId !== null) {
      baseline = await snapshotById(db, tenantId, fallbackId);
    }
  }

  let config = parseFrozenRuleConfig(latestHit.ruleConfig);
  let configDrift = false;
  if (config === null && task !== undefined) {
    config = {
      ruleConfig: parseTaskRuleConfig(task.ruleConfig),
      llmThreshold: task.llmThreshold,
      sampleSize: task.sampleSize,
    };
    configDrift = true;
  }
  if (config === null) {
    await runLlmDiff(deps, tenantId, caseRow, runId, {
      baseline,
      degradedReason: "missing_config",
    });
    return;
  }

  const connectorId = await chooseConnector(db, tenantId, [
    task?.connectorId,
    baseline?.connectorId,
  ]);
  if (connectorId === null) {
    await markError(db, tenantId, caseRow.id, runId, "no_connector");
    return;
  }

  let candidate;
  try {
    candidate = await captureSnapshotCore(
      { db, services, fetchFn },
      {
        tenantId,
        connectorId,
        query: caseRow.query,
        caseId: caseRow.id,
        trigger: "regression",
      },
    );
  } catch {
    await markError(db, tenantId, caseRow.id, runId, "capture_failed");
    return;
  }

  const baselineItems =
    baseline === null ? null : parseItems(baseline.items);
  const replayable = replayableRules(
    rules,
    config,
    baselineItems,
    candidate.items,
  );
  if (replayable.length === 0) {
    await runLlmDiff(deps, tenantId, caseRow, runId, {
      baseline,
      candidate,
      degradedReason: "unjudgeable_rules",
    });
    return;
  }

  const deterministicRules = replayable.filter(
    (rule) => rule !== "llm_low_relevance",
  );
  const deterministicHits = replayPatrolRules({
    candidate: candidate.items,
    baseline: baselineItems,
    rules: deterministicRules,
    config: config.ruleConfig,
  });

  let llm: { average: number; threshold: number } | undefined;
  let llmFailed = false;
  if (
    deterministicHits.length === 0 &&
    replayable.includes("llm_low_relevance")
  ) {
    let provider: LlmProviderConfig | null;
    try {
      provider = await resolveProvider(db, services, tenantId, "patrol");
    } catch (error) {
      if (error instanceof LlmError) {
        await markError(db, tenantId, caseRow.id, runId, error.code);
        return;
      }
      throw error;
    }
    if (provider === null) {
      await markError(
        db,
        tenantId,
        caseRow.id,
        runId,
        "llm_not_configured",
      );
      return;
    }

    try {
      const sample = candidate.items.slice(0, config.sampleSize);
      const { scores } = await judgeRelevance(
        { fetchFn, ai: services.ai },
        provider,
        caseRow.query,
        sample.map((item) => ({
          id: item.item_id,
          title: item.title ?? "",
          category: item.category,
        })),
      );
      const average =
        scores.reduce((sum, score) => sum + score, 0) / scores.length;
      llm = { average, threshold: config.llmThreshold };
      llmFailed = average < config.llmThreshold;
    } catch (error) {
      if (error instanceof LlmError) {
        await markError(db, tenantId, caseRow.id, runId, error.code);
        return;
      }
      throw error;
    }
  }

  const failed = deterministicHits.length > 0 || llmFailed;
  const verdict: Record<string, unknown> = {
    method: "rule_replay",
    hits: deterministicHits,
    baselineSnapshotId: baseline?.id ?? null,
    ...(configDrift ? { configDrift: true } : {}),
    ...(llm === undefined ? {} : { llm }),
  };

  await finishRun(db, runId, {
    status: failed ? "failed" : "passed",
    verdictMethod: "rule_replay",
    verdict,
    baselineSnapshotId: baseline?.id ?? null,
    candidateSnapshotId: candidate.id,
  });

  await writeEvidence(
    db,
    tenantId,
    caseRow.id,
    failed
      ? { type: "regression_failed", runId, verdict }
      : { type: "regression_passed", runId, method: "rule_replay" },
  );

  if (failed) {
    await autoReturnToFixing(deps, tenantId, caseRow.id, runId);
  }

  await startQjTrack(deps, tenantId, caseRow, runId, candidate);
}

/**
 * Consume one CASE_REGRESSION message.
 *
 * Business failures (missing connector/baseline, capture failure, LLM failure)
 * are recorded on the run and acked. Unexpected errors mark the run error and
 * escape so handleQueue can retry.
 */
export async function processRegressionMessage(
  deps: RegressionConsumerDeps,
  message: RegressionQueueMessage,
): Promise<void> {
  const { db, services } = deps;

  const caseRow = await findCase(db, message.tenantId, message.caseId);
  if (caseRow === undefined) {
    console.warn(
      `regression: case ${message.caseId} not found for tenant ${message.tenantId}`,
    );
    return;
  }

  if (message.runId === undefined) {
    console.warn("regression: message has no runId; skipped");
    return;
  }

  const [run] = await db
    .select()
    .from(regressionRuns)
    .where(
      and(
        eq(regressionRuns.id, message.runId),
        eq(regressionRuns.tenantId, message.tenantId),
        eq(regressionRuns.caseId, caseRow.id),
      ),
    )
    .limit(1);
  if (run === undefined) {
    console.warn(`regression: run ${message.runId} not found; skipped`);
    return;
  }

  if (message.qjPoll === true) {
    await processQjPoll(deps, message.tenantId, caseRow, run, message);
    return;
  }

  if (run.status !== "running") {
    // Duplicate/late delivery: the run already reached a terminal state.
    return;
  }

  try {
    if (caseRow.status !== "pending_regression") {
      await markError(
        db,
        message.tenantId,
        caseRow.id,
        run.id,
        "case_moved",
      );
      return;
    }

    const [latestHit] = await db
      .select()
      .from(patrolHits)
      .where(
        and(
          eq(patrolHits.tenantId, message.tenantId),
          eq(patrolHits.caseId, caseRow.id),
        ),
      )
      .orderBy(desc(patrolHits.createdAt), sql`rowid desc`)
      .limit(1);

    if (latestHit === undefined) {
      await runLlmDiff(deps, message.tenantId, caseRow, run.id);
      return;
    }

    await processRuleReplay(
      deps,
      message.tenantId,
      caseRow,
      run.id,
      latestHit,
    );
  } catch (error) {
    try {
      const [current] = await db
        .select({ status: regressionRuns.status })
        .from(regressionRuns)
        .where(eq(regressionRuns.id, run.id))
        .limit(1);
      if (current?.status === "running") {
        await db
          .update(regressionRuns)
          .set({ status: "error", reason: "internal", finishedAt: new Date() })
          .where(eq(regressionRuns.id, run.id));
      }
    } catch (markError) {
      console.error("regression: failed to mark run internal", markError);
    }
    throw error;
  }
}
