import { eq } from "drizzle-orm";
import type { Database } from "../db/database";
import {
  auditLogs,
  patrolHits,
  patrolRuns,
  patrolTasks,
} from "../db/schema";
import {
  DEMO_ADMIN_USER_ID,
  DEMO_CONNECTOR_ID,
  DEMO_MEMBER_USER_ID,
  DEMO_PATROL_TASK_CORE_ID,
  DEMO_PATROL_TASK_LONGTAIL_ID,
  DEMO_TENANT_ID,
} from "./constants";

const HOUR = 3_600_000;
const now = () => Date.now();

function at(hoursAgo: number): Date {
  return new Date(now() - hoursAgo * HOUR);
}

function runStats(input: {
  queries: number;
  hits: number;
  casesCreated: number;
  deduped?: number;
  reopened?: number;
  errors?: number;
  llmError?: string;
}): string {
  return JSON.stringify({
    queries: input.queries,
    hits: input.hits,
    casesCreated: input.casesCreated,
    deduped: input.deduped ?? 0,
    reopened: input.reopened ?? 0,
    errors: input.errors ?? 0,
    ...(input.llmError === undefined ? {} : { llmError: input.llmError }),
  });
}

/** Patrol tasks, historical runs and hits used by the dashboard/patrol pages. */
export async function seedDemoPatrol(db: Database): Promise<void> {
  await db.unitOfWork((tx) => [
    tx.delete(patrolHits).where(eq(patrolHits.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolRuns).where(eq(patrolRuns.tenantId, DEMO_TENANT_ID)),
    tx.delete(patrolTasks).where(eq(patrolTasks.tenantId, DEMO_TENANT_ID)),
  ]);

  const coreRule = {
    zeroResults: true,
    resultCountDropPct: 40,
  };
  const frozenRule = JSON.stringify({
    ruleConfig: coreRule,
    llmThreshold: 2,
    sampleSize: 10,
  });

  await db.unitOfWork((tx) => [
    tx.insert(patrolTasks).values({
      id: DEMO_PATROL_TASK_CORE_ID,
      tenantId: DEMO_TENANT_ID,
      name: "核心词每日巡检",
      connectorId: DEMO_CONNECTOR_ID,
      layers: JSON.stringify(["核心词"]),
      intervalMinutes: 1440,
      enabled: true,
      ruleConfig: JSON.stringify(coreRule),
      llmJudge: true,
      sampleSize: 10,
      llmThreshold: 2,
      lastRunAt: at(26),
      nextRunAt: new Date(now() + 24 * HOUR),
      createdAt: at(24 * 14),
      updatedAt: at(26),
    }),
    tx.insert(patrolTasks).values({
      id: DEMO_PATROL_TASK_LONGTAIL_ID,
      tenantId: DEMO_TENANT_ID,
      name: "长尾词巡检",
      connectorId: DEMO_CONNECTOR_ID,
      layers: JSON.stringify(["长尾词"]),
      intervalMinutes: 1440,
      enabled: false,
      ruleConfig: JSON.stringify({ zeroResults: true }),
      llmJudge: false,
      sampleSize: 10,
      llmThreshold: 2,
      lastRunAt: at(48),
      nextRunAt: null,
      createdAt: at(24 * 10),
      updatedAt: at(48),
    }),
  ]);

  const runs = [
    {
      id: "demo-run-01",
      taskId: DEMO_PATROL_TASK_CORE_ID,
      status: "completed" as const,
      stats: runStats({ queries: 3, hits: 1, casesCreated: 1 }),
      startedAt: at(72),
      finishedAt: at(71),
    },
    {
      id: "demo-run-02",
      taskId: DEMO_PATROL_TASK_CORE_ID,
      status: "completed" as const,
      stats: runStats({ queries: 3, hits: 1, casesCreated: 1 }),
      startedAt: at(48),
      finishedAt: at(47),
    },
    {
      id: "demo-run-03",
      taskId: DEMO_PATROL_TASK_CORE_ID,
      status: "completed" as const,
      stats: runStats({ queries: 3, hits: 1, casesCreated: 1 }),
      startedAt: at(30),
      finishedAt: at(29),
    },
    {
      id: "demo-run-04",
      taskId: DEMO_PATROL_TASK_CORE_ID,
      status: "completed" as const,
      stats: runStats({ queries: 3, hits: 2, casesCreated: 1, deduped: 1 }),
      startedAt: at(26),
      finishedAt: at(25),
    },
    {
      id: "demo-run-05",
      taskId: DEMO_PATROL_TASK_CORE_ID,
      status: "failed" as const,
      stats: runStats({
        queries: 0,
        hits: 0,
        casesCreated: 0,
        errors: 1,
        llmError: "llm_call_failed",
      }),
      startedAt: at(20),
      finishedAt: at(20),
    },
  ];

  await db.unitOfWork((tx) =>
    runs.map((run) =>
      tx.insert(patrolRuns).values({
        id: run.id,
        tenantId: DEMO_TENANT_ID,
        taskId: run.taskId,
        status: run.status,
        stats: run.stats,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        createdAt: run.startedAt,
      }),
    ),
  );

  const hits = [
    {
      id: "demo-hit-01",
      runId: "demo-run-01",
      query: "无线蓝牙耳机",
      rule: "zero_results",
      detail: JSON.stringify({ count: 0 }),
      caseId: "demo-case-01",
      snapshotId: "demo-snap-01-1",
    },
    {
      id: "demo-hit-02",
      runId: "demo-run-02",
      query: "猫粮 10kg",
      rule: "result_count_drop",
      detail: JSON.stringify({ before: 6, after: 2, dropPct: 66 }),
      caseId: "demo-case-05",
      snapshotId: "demo-snap-05-1",
    },
    {
      id: "demo-hit-03",
      runId: "demo-run-03",
      query: "露营帐篷",
      rule: "category_concentration",
      detail: JSON.stringify({ category: "户外", concentrationPct: 83 }),
      caseId: "demo-case-07",
      snapshotId: "demo-snap-07-1",
    },
    {
      id: "demo-hit-04",
      runId: "demo-run-04",
      query: "婴儿纸尿裤",
      rule: "zero_results",
      detail: JSON.stringify({ count: 0 }),
      caseId: "demo-case-10",
      snapshotId: "demo-snap-10-1",
    },
    {
      id: "demo-hit-05",
      runId: "demo-run-04",
      query: "儿童保温杯",
      rule: "low_relevance",
      detail: JSON.stringify({ averageScore: 1.25, threshold: 2 }),
      caseId: null,
      snapshotId: "demo-snap-03-1",
    },
  ];

  await db.unitOfWork((tx) =>
    hits.map((hit, index) =>
      tx.insert(patrolHits).values({
        id: hit.id,
        tenantId: DEMO_TENANT_ID,
        runId: hit.runId,
        taskId: DEMO_PATROL_TASK_CORE_ID,
        query: hit.query,
        rule: hit.rule,
        detail: hit.detail,
        caseId: hit.caseId,
        snapshotId: hit.snapshotId,
        ruleConfig: frozenRule,
        createdAt: at(72 - index * 12),
      }),
    ),
  );
}

/** Ten representative audit rows for the admin audit page. */
export async function seedDemoAudit(db: Database): Promise<void> {
  await db.unitOfWork((tx) => [
    tx.delete(auditLogs).where(eq(auditLogs.tenantId, DEMO_TENANT_ID)),
  ]);

  const entries = [
    { action: "case.create", entity: "case", entityId: "demo-case-01", userId: DEMO_MEMBER_USER_ID, detail: { input: { query: "无线蓝牙耳机" } } },
    { action: "case.transition", entity: "case", entityId: "demo-case-02", userId: DEMO_MEMBER_USER_ID, detail: { input: { toStatus: "attributed" } } },
    { action: "case.confirmAttribution", entity: "case", entityId: "demo-case-02", userId: DEMO_ADMIN_USER_ID, detail: { input: { attributionId: "demo-attr-02" } } },
    { action: "patrolTask.run", entity: "patrol_task", entityId: DEMO_PATROL_TASK_CORE_ID, userId: DEMO_ADMIN_USER_ID, detail: { input: { id: DEMO_PATROL_TASK_CORE_ID } } },
    { action: "snapshot.capture", entity: "snapshot", entityId: "demo-snap-01-1", userId: DEMO_MEMBER_USER_ID, detail: { input: { connectorId: DEMO_CONNECTOR_ID } } },
    { action: "regression.run", entity: "regression_run", entityId: "demo-reg-02", userId: DEMO_ADMIN_USER_ID, detail: { input: { caseId: "demo-case-05" } } },
    { action: "member.invite", entity: "membership", entityId: "demo-m-fake-1", userId: DEMO_ADMIN_USER_ID, detail: { input: { email: "lin.xiao@caseloop.dev", role: "member" } } },
    { action: "llmProvider.create", entity: "llm_provider", entityId: "demo-llm-attribution", userId: DEMO_ADMIN_USER_ID, detail: { input: { name: "演示 LLM · 归因", apiKey: "[redacted]" } } },
    { action: "connector.test", entity: "connector", entityId: DEMO_CONNECTOR_ID, userId: DEMO_MEMBER_USER_ID, detail: { input: { query: "无线蓝牙耳机" } } },
    { action: "trust.set", entity: "trust_policy", entityId: "case.confirmAttribution", userId: DEMO_ADMIN_USER_ID, detail: { input: { action: "case.confirmAttribution", trust: "confirm" } } },
  ];

  await db.unitOfWork((tx) =>
    entries.map((entry, index) =>
      tx.insert(auditLogs).values({
        id: `demo-audit-${index + 1}`,
        tenantId: DEMO_TENANT_ID,
        userId: entry.userId,
        action: entry.action,
        entity: entry.entity,
        entityId: entry.entityId,
        detail: JSON.stringify(entry.detail),
        createdAt: at(4 + index * 6),
      }),
    ),
  );
}
