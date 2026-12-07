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
} from "../db/schema";
import { captureSnapshotCore, parseItems } from "../domain/capture";
import {
  judgeRelevance,
  LlmError,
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
async function resolvePatrolProvider(
  db: Database,
  services: ActionServices,
  tenantId: string,
): Promise<LlmProviderConfig | null> {
  const row = await findLlmProvider(db, tenantId, "patrol");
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
        "patrol provider credential is unusable",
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
        "patrol provider credential could not be decrypted",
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
        return true;
      case "result_count_drop":
        return (
          baselineItems !== null &&
          baselineItems.length > 0 &&
          config.ruleConfig.resultCountDropPct !== undefined
        );
      case "category_concentration":
        return (
          candidateItems.length >= 3 &&
          config.ruleConfig.categoryConcentrationPct !== undefined
        );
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
    verdict: Record<string, unknown>;
    baselineSnapshotId: string | null;
    candidateSnapshotId: string;
  },
): Promise<void> {
  await db
    .update(regressionRuns)
    .set({
      status: input.status,
      verdictMethod: "rule_replay",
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

/**
 * T4 fallback for llm_diff and for rule replays without a usable frozen
 * config. T5 replaces the placeholder error with the actual LLM verdict; the
 * baseline resolution and candidate capture are already final here.
 */
async function handleLlmDiff(
  deps: RegressionConsumerDeps,
  tenantId: string,
  caseId: string,
  runId: string,
): Promise<void> {
  const { db, fetchFn } = deps;
  const baseline = await latestCaseSnapshot(db, tenantId, caseId);
  if (baseline === undefined) {
    await markError(db, tenantId, caseId, runId, "no_baseline");
    return;
  }

  const connectorId = await chooseConnector(db, tenantId, [
    baseline.connectorId,
  ]);
  if (connectorId === null) {
    await markError(db, tenantId, caseId, runId, "no_connector");
    return;
  }

  const [caseRow] = await db
    .select()
    .from(cases)
    .where(and(eq(cases.tenantId, tenantId), eq(cases.id, caseId)))
    .limit(1);
  if (caseRow === undefined) {
    await markError(db, tenantId, caseId, runId, "case_moved");
    return;
  }

  try {
    await captureSnapshotCore(
      { db, services: deps.services, fetchFn },
      {
        tenantId,
        connectorId,
        query: caseRow.query,
        caseId,
        trigger: "regression",
      },
    );
  } catch {
    await markError(db, tenantId, caseId, runId, "capture_failed");
    return;
  }

  await markError(db, tenantId, caseId, runId, "llm_not_configured");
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
    await handleLlmDiff(deps, tenantId, caseRow.id, runId);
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
    // T5 upgrades this placeholder to a real llm_diff verdict using the
    // candidate snapshot captured above.
    await markError(db, tenantId, caseRow.id, runId, "llm_not_configured");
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
      provider = await resolvePatrolProvider(db, services, tenantId);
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
      await handleLlmDiff(deps, message.tenantId, caseRow.id, run.id);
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
