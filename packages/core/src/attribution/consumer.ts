import { and, eq } from "drizzle-orm";
import { findCase, eventActor } from "../actions/case";
import { findLlmProvider } from "../actions/llm-provider";
import type { Actor } from "../actions/types";
import { writeAuditLog } from "../audit/log";
import {
  decryptCredential,
  loadCredentialKey,
} from "../crypto/credentials";
import type { Database } from "../db/database";
import {
  attributions,
  attributionRuns,
  caseEvents,
} from "../db/schema";
import {
  runEvidenceSteps,
  type StepResult,
} from "../domain/attribution-steps";
import {
  LlmError,
  proposeAttribution,
  type AttributionProposal,
  type LlmProviderConfig,
} from "../domain/llm";
import {
  getOrSeedDefaultPlaybook,
  parsePlaybookSteps,
} from "../domain/playbook";
import type { AttributionQueueMessage } from "../queues";
import type { ActionServices } from "../runtime/services";

export interface AttributionConsumerDeps {
  db: Database;
  services: ActionServices;
  fetchFn: typeof fetch;
}

const NO_EVIDENCE_REASON = "证据步骤全部跳过或失败，无可用证据";
const LLM_FAILED_REASON = "归因 LLM 调用失败";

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

/**
 * Resolve the tenant's attribution LLM provider into the plain shape
 * domain/llm.ts expects. A missing provider returns null; an unusable
 * credential is a configuration failure surfaced as LlmError so the run can
 * record llm_not_configured instead of retrying forever.
 */
async function resolveAttributionProvider(
  db: Database,
  services: ActionServices,
  tenantId: string,
): Promise<LlmProviderConfig | null> {
  const row = await findLlmProvider(db, tenantId, "attribution");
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
        "attribution provider credential is unusable",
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
        "attribution provider credential could not be decrypted",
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

/** Business failure: the run records it on the timeline and the message acks. */
async function failRun(
  db: Database,
  runId: string,
  steps: StepResult[],
  llmError?: string,
): Promise<void> {
  await db
    .update(attributionRuns)
    .set({
      status: "failed",
      steps: JSON.stringify(steps),
      finishedAt: new Date(),
      ...(llmError === undefined ? {} : { llmError }),
    })
    .where(eq(attributionRuns.id, runId));
}

async function writeTimelineEvent(
  db: Database,
  caseId: string,
  tenantId: string,
  kind: "attribution" | "evidence",
  payload: Record<string, unknown>,
): Promise<void> {
  await db.insert(caseEvents).values({
    id: crypto.randomUUID(),
    caseId,
    ...eventActor(systemActor(tenantId)),
    kind,
    payload: JSON.stringify(payload),
    createdAt: new Date(),
  });
}

/**
 * Consume one CASE_ATTRIBUTION message.
 *
 * Business failures (no evidence, a missing/broken LLM) are recorded on the
 * run and the case timeline, then acked. Unexpected failures escape so
 * handleQueue can retry; the run row is marked failed first. The case never
 * changes status here: an attribution is only a proposal.
 */
export async function processAttributionMessage(
  deps: AttributionConsumerDeps,
  message: AttributionQueueMessage,
): Promise<void> {
  const { db, services, fetchFn } = deps;

  const caseRow = await findCase(db, message.tenantId, message.caseId);
  if (caseRow === undefined) {
    // Tenant-scoped miss: nothing to run, and no run row to leave behind.
    console.warn(
      `attribution: case ${message.caseId} not found for tenant ${message.tenantId}`,
    );
    return;
  }

  // Idempotency: a proposal is only actionable from triaged. Anything else
  // was already decided (or rejected), so a retry must not write a run.
  if (caseRow.status !== "triaged") return;

  const playbook = await getOrSeedDefaultPlaybook(db, message.tenantId);
  const steps = parsePlaybookSteps(playbook.steps);

  const runId = crypto.randomUUID();
  const startedAt = new Date();
  await db.insert(attributionRuns).values({
    id: runId,
    tenantId: message.tenantId,
    caseId: caseRow.id,
    playbookId: playbook.id,
    status: "running",
    steps: null,
    llmError: null,
    attributionId: null,
    startedAt,
    finishedAt: null,
    createdAt: startedAt,
  });

  let stepResults: StepResult[] | undefined;
  try {
    stepResults = await runEvidenceSteps(
      db,
      message.tenantId,
      caseRow,
      steps,
    );

    const completed = stepResults.filter(
      (result) => result.status === "completed",
    );

    // No evidence means no hypothesis: a hard failure, not an empty proposal.
    if (completed.length === 0) {
      await failRun(db, runId, stepResults);
      await writeTimelineEvent(db, caseRow.id, message.tenantId, "evidence", {
        type: "attribution_failed",
        reason: NO_EVIDENCE_REASON,
        runId,
      });
      return;
    }

    let proposed: AttributionProposal;
    try {
      const provider = await resolveAttributionProvider(
        db,
        services,
        message.tenantId,
      );
      if (provider === null) {
        throw new LlmError(
          "llm_not_configured",
          "attribution provider is not configured",
        );
      }
      proposed = await proposeAttribution(
        { fetchFn, ai: services.ai },
        provider,
        {
          query: caseRow.query,
          description: caseRow.description,
          severity: caseRow.severity,
          evidence: completed.map((result) => ({
            step: result.type,
            evidence: result.evidence,
          })),
        },
      );
    } catch (error) {
      if (error instanceof LlmError) {
        await failRun(db, runId, stepResults, error.code);
        await writeTimelineEvent(db, caseRow.id, message.tenantId, "evidence", {
          type: "attribution_failed",
          reason: LLM_FAILED_REASON,
          runId,
          llmError: error.code,
        });
        return;
      }
      throw error;
    }

    const attributionId = crypto.randomUUID();
    const now = new Date();
    // Self-contained evidence (design §4): the card never needs the run row.
    // The LLM's raw refs are preserved alongside the resolved steps.
    const evidence = {
      refs: proposed.evidenceRefs,
      steps: completed.map((result) => ({
        step: result.type,
        evidence: result.evidence,
      })),
    };

    await db.insert(attributions).values({
      id: attributionId,
      caseId: caseRow.id,
      category: proposed.category,
      hypothesis: proposed.hypothesis,
      confidence: proposed.confidence,
      evidence: JSON.stringify(evidence),
      status: "proposed",
      proposedBy: "agent",
      createdAt: now,
    });

    await db
      .update(attributionRuns)
      .set({
        status: "completed",
        steps: JSON.stringify(stepResults),
        attributionId,
        finishedAt: now,
      })
      .where(eq(attributionRuns.id, runId));

    await writeTimelineEvent(db, caseRow.id, message.tenantId, "attribution", {
      attributionId,
      category: proposed.category,
      confidence: proposed.confidence,
      runId,
    });

    // System-agent mutation audit; writeAuditLog is best-effort by design.
    await writeAuditLog(db, {
      tenantId: message.tenantId,
      userId: null,
      action: "attribution.run",
      entity: "case",
      entityId: caseRow.id,
      detail: { attributionId, runId, category: proposed.category },
    });
  } catch (error) {
    try {
      await db
        .update(attributionRuns)
        .set({
          status: "failed",
          finishedAt: new Date(),
          ...(stepResults === undefined
            ? {}
            : { steps: JSON.stringify(stepResults) }),
        })
        .where(
          and(
            eq(attributionRuns.id, runId),
            eq(attributionRuns.status, "running"),
          ),
        );
    } catch (markError) {
      console.error("attribution: failed to mark run failed", markError);
    }
    throw error;
  }
}
