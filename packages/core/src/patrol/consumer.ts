import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { findLlmProvider } from "../actions/llm-provider";
import {
  eventActor,
  transitionCaseCore,
} from "../actions/case";
import {
  openPatrolCaseAction,
  patrolOpenCaseCore,
} from "../actions/patrol";
import { ActionError, type Actor } from "../actions/types";
import { writeAuditLog } from "../audit/log";
import { ConnectorError } from "../connector/rest";
import {
  decryptCredential,
  loadCredentialKey,
} from "../crypto/credentials";
import type { Database } from "../db/database";
import {
  caseEvents,
  cases,
  patrolHits,
  patrolQueries,
  patrolRuns,
  patrolTasks,
  snapshots,
  type CaseSeverity,
} from "../db/schema";
import {
  captureSnapshotCore,
  parseItems,
  type SnapshotDto,
} from "../domain/capture";
import {
  describeAnomaly,
  judgeRelevance,
  LlmError,
  type LlmProviderConfig,
} from "../domain/llm";
import {
  evaluateRules,
  PATROL_QUERY_CAP,
  type PatrolRuleConfig,
} from "../domain/patrol-rules";
import { resolveTrust, type Trust } from "../domain/trust";
import type { PatrolQueueMessage } from "../queues";
import type { ActionServices } from "../runtime/services";

export interface PatrolConsumerDeps {
  db: Database;
  services: ActionServices;
  fetchFn: typeof fetch;
}

interface PatrolHitDraft {
  rule: string;
  detail: string;
}

interface RunStats {
  queries: number;
  hits: number;
  casesCreated: number;
  deduped: number;
  reopened: number;
  errors: number;
  llmError?: string;
  truncated?: number;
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

/** The most recently touched closed case for an exact query in this tenant. */
async function findClosedCaseForQuery(
  db: Database,
  tenantId: string,
  query: string,
) {
  const [row] = await db
    .select()
    .from(cases)
    .where(
      and(
        eq(cases.tenantId, tenantId),
        eq(cases.query, query),
        eq(cases.status, "closed"),
      ),
    )
    .orderBy(desc(cases.updatedAt))
    .limit(1);
  return row;
}

/**
 * v1 recurrence identity: a case with patrol history is the same problem only
 * when a current rule was also seen historically; a manual case has no rule
 * history, so exact query equality is the only signal available.
 */
async function isSameRecurrenceProblem(
  db: Database,
  tenantId: string,
  caseId: string,
  currentRules: string[],
): Promise<boolean> {
  const historical = await db
    .select({ rule: patrolHits.rule })
    .from(patrolHits)
    .where(
      and(
        eq(patrolHits.tenantId, tenantId),
        eq(patrolHits.caseId, caseId),
      ),
    );
  if (historical.length === 0) return true;

  const known = new Set(historical.map((row) => row.rule));
  return currentRules.some((rule) => known.has(rule));
}

async function reopenRecurrence(
  deps: PatrolConsumerDeps,
  tenantId: string,
  closedCase: typeof cases.$inferSelect,
  hits: PatrolHitDraft[],
  snapshot: SnapshotDto,
  hitIds: string[],
  runId: string,
): Promise<void> {
  const { db, services } = deps;

  await transitionCaseCore(
    { db, services },
    systemActor(tenantId),
    closedCase.id,
    "reopened",
  );

  await db.insert(caseEvents).values({
    id: crypto.randomUUID(),
    caseId: closedCase.id,
    ...eventActor(systemActor(tenantId)),
    kind: "evidence",
    payload: JSON.stringify({
      patrol: true,
      hits,
      snapshotId: snapshot.id,
      recurrence: true,
    }),
    createdAt: new Date(),
  });

  await db
    .update(patrolHits)
    .set({ caseId: closedCase.id })
    .where(
      and(
        eq(patrolHits.tenantId, tenantId),
        inArray(patrolHits.id, hitIds),
      ),
    );

  // System-agent mutation audit; writeAuditLog is best-effort by design.
  await writeAuditLog(db, {
    tenantId,
    userId: null,
    action: "patrol.reopenCase",
    entity: "case",
    entityId: closedCase.id,
    detail: { runId, hitCount: hits.length },
  });
}

/** JSON columns are written by the action layer; reads stay defensive. */
function parseLayers(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function parseRuleConfig(raw: string | null): PatrolRuleConfig {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as PatrolRuleConfig;
  } catch {
    return {};
  }
}

/**
 * Resolve the tenant's patrol LLM provider into the plain shape domain/llm.ts
 * expects. A missing provider returns null; any unusable credential is a
 * configuration failure surfaced as LlmError so the run degrades instead of
 * failing (rules still run).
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

/** A per-query connector/capture failure is isolated, not a run failure. */
function isQueryFailure(error: unknown): boolean {
  return error instanceof ActionError || error instanceof ConnectorError;
}

/**
 * Consume one CASE_PATROL message.
 *
 * Business failures (a connector fetch, a single query, the LLM) are recorded
 * on the run and acked. Unexpected failures escape so handleQueue can retry;
 * the run row is marked failed first.
 *
 * Deliberately does not check `task.enabled`: the dispatcher owns that filter
 * for cron runs, while a message may also come from an explicit manual run.
 */
export async function processPatrolMessage(
  deps: PatrolConsumerDeps,
  message: PatrolQueueMessage,
): Promise<void> {
  const { db, services, fetchFn } = deps;

  const [task] = await db
    .select()
    .from(patrolTasks)
    .where(
      and(
        eq(patrolTasks.id, message.taskId),
        eq(patrolTasks.tenantId, message.tenantId),
      ),
    )
    .limit(1);

  if (task === undefined) {
    // Tenant-scoped miss: nothing to run, and no run row to leave behind.
    console.warn(
      `patrol: task ${message.taskId} not found for tenant ${message.tenantId}`,
    );
    return;
  }

  const runId = crypto.randomUUID();
  const startedAt = new Date();
  await db.insert(patrolRuns).values({
    id: runId,
    tenantId: message.tenantId,
    taskId: task.id,
    status: "running",
    stats: null,
    startedAt,
    finishedAt: null,
    createdAt: startedAt,
  });

  try {
    const stats: RunStats = {
      queries: 0,
      hits: 0,
      casesCreated: 0,
      deduped: 0,
      reopened: 0,
      errors: 0,
    };

    const layers = parseLayers(task.layers);
    const pool = layers.length === 0
      ? []
      : await db
          .select()
          .from(patrolQueries)
          .where(
            and(
              eq(patrolQueries.tenantId, message.tenantId),
              inArray(patrolQueries.layer, layers),
            ),
          )
          .orderBy(asc(patrolQueries.createdAt), asc(patrolQueries.id));

    const queries = pool.slice(0, PATROL_QUERY_CAP);
    stats.queries = queries.length;
    if (pool.length > PATROL_QUERY_CAP) {
      stats.truncated = pool.length - PATROL_QUERY_CAP;
    }

    const ruleConfig = parseRuleConfig(task.ruleConfig);
    const actor = systemActor(message.tenantId);

    let provider: LlmProviderConfig | null = null;
    let llmDisabled = false;
    let llmError: string | undefined;

    if (task.llmJudge) {
      try {
        provider = await resolvePatrolProvider(db, services, message.tenantId);
        if (provider === null) {
          llmError = "llm_not_configured";
          llmDisabled = true;
        }
      } catch (error) {
        if (error instanceof LlmError) {
          llmError = error.code;
          llmDisabled = true;
        } else {
          throw error;
        }
      }
    } else {
      // Relevance judging is off, but an available provider may still write a
      // better case description; failure simply falls back to the template.
      try {
        provider = await resolvePatrolProvider(db, services, message.tenantId);
      } catch {
        provider = null;
      }
    }

    let trust: Trust | null = null;

    for (const patrolQuery of queries) {
      let snapshot: SnapshotDto;
      try {
        snapshot = await captureSnapshotCore(
          { db, services, fetchFn },
          {
            tenantId: message.tenantId,
            connectorId: task.connectorId,
            query: patrolQuery.query,
            trigger: "patrol",
          },
        );
      } catch (error) {
        if (isQueryFailure(error)) {
          stats.errors += 1;
          continue;
        }
        throw error;
      }

      const [previousRow] = await db
        .select()
        .from(snapshots)
        .where(
          and(
            eq(snapshots.tenantId, message.tenantId),
            eq(snapshots.connectorId, task.connectorId),
            eq(snapshots.query, patrolQuery.query),
            isNull(snapshots.caseId),
            eq(snapshots.trigger, "patrol"),
            ne(snapshots.id, snapshot.id),
          ),
        )
        .orderBy(desc(snapshots.createdAt), desc(snapshots.id))
        .limit(1);
      const previous =
        previousRow === undefined ? null : parseItems(previousRow.items);

      const hits: PatrolHitDraft[] = evaluateRules(
        snapshot.items,
        previous,
        ruleConfig,
      ).map((hit) => ({ rule: hit.rule, detail: hit.detail }));

      // `sampleSize` is the relevance-judging sample, capped by the snapshot.
      const judgeItems = snapshot.items.slice(0, task.sampleSize);

      if (
        task.llmJudge &&
        !llmDisabled &&
        provider !== null &&
        judgeItems.length > 0
      ) {
        try {
          const { scores } = await judgeRelevance(
            { fetchFn, ai: services.ai },
            provider,
            patrolQuery.query,
            judgeItems.map((item) => ({
              id: item.item_id,
              title: item.title ?? "",
              category: item.category,
            })),
          );
          const average =
            scores.reduce((sum, score) => sum + score, 0) / scores.length;
          if (average < task.llmThreshold) {
            hits.push({
              rule: "llm_low_relevance",
              detail: `LLM 相关性平均分 ${average.toFixed(2)}（阈值 ${
                task.llmThreshold
              }，评分 ${scores.join("/")}）`,
            });
          }
        } catch (error) {
          if (error instanceof LlmError) {
            // One broken provider would fail every remaining query too.
            llmError = error.code;
            llmDisabled = true;
          } else {
            throw error;
          }
        }
      }

      if (hits.length === 0) continue;

      const hitIds = hits.map(() => crypto.randomUUID());
      const hitCreatedAt = new Date();
      await db.insert(patrolHits).values(
        hits.map((hit, index) => ({
          id: hitIds[index] as string,
          tenantId: message.tenantId,
          runId,
          taskId: task.id,
          query: patrolQuery.query,
          rule: hit.rule,
          detail: JSON.stringify(hit.detail),
          caseId: null,
          snapshotId: snapshot.id,
          ruleConfig: JSON.stringify({
            ruleConfig,
            llmThreshold: task.llmThreshold,
            sampleSize: task.sampleSize,
          }),
          createdAt: hitCreatedAt,
        })),
      );
      stats.hits += hits.length;

      // Recurrence detection runs before the openCase trust gate: a closed case
      // hit by the same problem is reopened regardless of the tenant's
      // "create a case" confirmation policy.
      const closedCase = await findClosedCaseForQuery(
        db,
        message.tenantId,
        patrolQuery.query,
      );
      if (
        closedCase !== undefined &&
        (await isSameRecurrenceProblem(
          db,
          message.tenantId,
          closedCase.id,
          hits.map((hit) => hit.rule),
        ))
      ) {
        try {
          await reopenRecurrence(
            deps,
            message.tenantId,
            closedCase,
            hits,
            snapshot,
            hitIds,
            runId,
          );
          stats.reopened += 1;
          continue;
        } catch (error) {
          // A concurrent human transition won the race; fall back to the
          // normal open/dedupe path rather than losing the hit.
          console.error(
            "patrol: recurrence reopen failed; falling back to open",
            error,
          );
        }
      }

      if (trust === null) {
        trust = await resolveTrust(
          db,
          message.tenantId,
          openPatrolCaseAction,
        );
      }
      if (trust !== "auto") continue;

      let description = `${patrolQuery.query}：${hits
        .map((hit) => hit.detail)
        .join("；")}`;
      if (!llmDisabled && provider !== null) {
        try {
          description = await describeAnomaly(
            { fetchFn, ai: services.ai },
            provider,
            {
              query: patrolQuery.query,
              hits: hits.map(({ rule, detail }) => ({ rule, detail })),
            },
          );
        } catch (error) {
          if (error instanceof LlmError) {
            llmError = error.code;
            llmDisabled = true;
          } else {
            throw error;
          }
        }
      }

      const severity: CaseSeverity = hits.some(
        (hit) => hit.rule === "llm_low_relevance",
      )
        ? "high"
        : "medium";

      const opened = await patrolOpenCaseCore(
        { db, services, actor },
        {
          query: patrolQuery.query,
          description,
          severity,
          hits,
          snapshotId: snapshot.id,
        },
      );
      if (opened.deduped) stats.deduped += 1;
      else stats.casesCreated += 1;

      // System-agent mutation audit; writeAuditLog is best-effort by design.
      await writeAuditLog(db, {
        tenantId: message.tenantId,
        userId: null,
        action: "patrol.openCase",
        entity: "case",
        entityId: opened.caseId,
        detail: { deduped: opened.deduped, hitCount: hits.length, runId },
      });

      // Backfill only this query's hits; older confirm-era rows stay null.
      await db
        .update(patrolHits)
        .set({ caseId: opened.caseId })
        .where(
          and(
            eq(patrolHits.tenantId, message.tenantId),
            inArray(patrolHits.id, hitIds),
          ),
        );
    }

    if (llmError !== undefined) stats.llmError = llmError;

    const finishedAt = new Date();
    await db
      .update(patrolRuns)
      .set({
        status: "completed",
        stats: JSON.stringify(stats),
        finishedAt,
      })
      .where(eq(patrolRuns.id, runId));
    await db
      .update(patrolTasks)
      .set({ lastRunAt: finishedAt })
      .where(
        and(
          eq(patrolTasks.id, task.id),
          eq(patrolTasks.tenantId, message.tenantId),
        ),
      );
  } catch (error) {
    try {
      await db
        .update(patrolRuns)
        .set({ status: "failed", finishedAt: new Date() })
        .where(eq(patrolRuns.id, runId));
    } catch (markError) {
      console.error("patrol: failed to mark run failed", markError);
    }
    throw error;
  }
}
