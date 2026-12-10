import { eq, inArray } from "drizzle-orm";
import type { NormalizedItem } from "../connector/rest";
import type {
  Database,
  DatabaseBatch,
  DrizzleDb,
} from "../db/database";
import {
  attributions,
  attributionRuns,
  caseEvents,
  cases,
  regressionRuns,
  snapshots,
  type AttributionCategory,
  type CaseStatus,
} from "../db/schema";
import {
  DEMO_CASES,
  demoResultsFor,
  type DemoCaseSpec,
  type DemoProduct,
} from "./fixtures";
import {
  DEMO_ADMIN_USER_ID,
  DEMO_CONNECTOR_ID,
  DEMO_MEMBER_USER_ID,
  DEMO_PATROL_TASK_CORE_ID,
  DEMO_PLAYBOOK_ID,
  DEMO_TENANT_ID,
} from "./constants";
import type { DemoSeedDeps } from "./seed-base";

type StatementBuilder = (tx: DrizzleDb) => DatabaseBatch;
type SnapshotTrigger = "enrichment" | "patrol" | "manual" | "regression";

interface DemoAttributionSpec {
  id: string;
  caseId: string;
  category: AttributionCategory;
  hypothesis: string;
  confidence: number | null;
  status: "proposed" | "confirmed" | "rejected";
  proposedBy: "human" | "agent";
  ageHours: number;
}

const ATTRIBUTIONS: DemoAttributionSpec[] = [
  {
    id: "demo-attr-01",
    caseId: "demo-case-01",
    category: "召回",
    hypothesis: "核心词索引切换后商品未回流，导致零结果。",
    confidence: 88,
    status: "confirmed",
    proposedBy: "agent",
    ageHours: 260,
  },
  {
    id: "demo-attr-02",
    caseId: "demo-case-02",
    category: "召回",
    hypothesis: "羊毛大衣的类目召回策略把针织衫误扩进来。",
    confidence: 91,
    status: "confirmed",
    proposedBy: "agent",
    ageHours: 190,
  },
  {
    id: "demo-attr-03",
    caseId: "demo-case-02",
    category: "排序",
    hypothesis: "排序权重更偏向销量，导致针织衫排到前面。",
    confidence: 62,
    status: "rejected",
    proposedBy: "agent",
    ageHours: 180,
  },
  {
    id: "demo-attr-04",
    caseId: "demo-case-05",
    category: "排序",
    hypothesis: "大包装猫粮的销量权重低于小包装，排序被压低。",
    confidence: 76,
    status: "confirmed",
    proposedBy: "agent",
    ageHours: 120,
  },
  {
    id: "demo-attr-05",
    caseId: "demo-case-06",
    category: "数据",
    hypothesis: "部分空调商品缺少匹数属性，无法被 1.5 匹查询召回。",
    confidence: null,
    status: "confirmed",
    proposedBy: "human",
    ageHours: 280,
  },
  {
    id: "demo-attr-06",
    caseId: "demo-case-07",
    category: "召回",
    hypothesis: "帐篷类目词与户外装备词发生混召，天幕挤占结果。",
    confidence: 83,
    status: "confirmed",
    proposedBy: "agent",
    ageHours: 140,
  },
  {
    id: "demo-attr-07",
    caseId: "demo-case-08",
    category: "排序",
    hypothesis: "容量字段未参与排序，50ml 规格被 100ml 压制。",
    confidence: null,
    status: "confirmed",
    proposedBy: "human",
    ageHours: 80,
  },
  {
    id: "demo-attr-08",
    caseId: "demo-case-11",
    category: "数据",
    hypothesis: "尺码属性存在 42/42码 两种写法，过滤条件未归一化。",
    confidence: 79,
    status: "confirmed",
    proposedBy: "agent",
    ageHours: 160,
  },
  {
    id: "demo-attr-09",
    caseId: "demo-case-12",
    category: "同义词",
    hypothesis: "耶加雪菲未配置为咖啡豆产地的同义词。",
    confidence: null,
    status: "confirmed",
    proposedBy: "human",
    ageHours: 220,
  },
  {
    id: "demo-attr-10",
    caseId: "demo-case-03",
    category: "召回",
    hypothesis: "儿童保温杯的年龄段过滤条件过宽，混入成人款。",
    confidence: 86,
    status: "proposed",
    proposedBy: "agent",
    ageHours: 20,
  },
  {
    id: "demo-attr-11",
    caseId: "demo-case-09",
    category: "排序",
    hypothesis: "配列字段识别错误，104 键商品被当成 87 键召回。",
    confidence: 78,
    status: "proposed",
    proposedBy: "agent",
    ageHours: 8,
  },
];

const CURRENT_ATTRIBUTION: Record<string, string> = {
  "demo-case-01": "demo-attr-01",
  "demo-case-02": "demo-attr-02",
  "demo-case-05": "demo-attr-04",
  "demo-case-06": "demo-attr-05",
  "demo-case-07": "demo-attr-06",
  "demo-case-08": "demo-attr-07",
  "demo-case-11": "demo-attr-08",
  "demo-case-12": "demo-attr-09",
};

const TRANSITION_CHAINS: Record<CaseStatus, CaseStatus[]> = {
  new: [],
  triaged: ["triaged"],
  attributed: ["triaged", "attributed"],
  fixing: ["triaged", "attributed", "fixing"],
  pending_regression: ["triaged", "attributed", "fixing", "pending_regression"],
  closed: ["triaged", "attributed", "fixing", "pending_regression", "closed"],
  reopened: [
    "triaged",
    "attributed",
    "fixing",
    "pending_regression",
    "closed",
    "reopened",
  ],
};

interface PlannedTransition {
  from: CaseStatus | null;
  to: CaseStatus;
  at: Date;
  reason: string;
}

/**
 * One clock per case. Default transitions run at +2h, +3h, ... from creation;
 * the two auto-return stories (#7 failed, #11 error) add a
 * pending_regression -> fixing bounce; #1's reopen is recent so its recurrence
 * hit can precede it.
 */
function transitionPlan(spec: DemoCaseSpec): PlannedTransition[] {
  const base = caseBaseTime(spec);
  const now = Date.now();
  const chain = [...TRANSITION_CHAINS[spec.status]];
  if (spec.id === "demo-case-07" || spec.id === "demo-case-11") {
    chain.push("pending_regression", "fixing");
  }

  const plan: PlannedTransition[] = [];
  let from: CaseStatus | null = "new";
  let offset = 2;
  for (const to of chain) {
    let at = addHours(base, offset);
    if (to === "closed") {
      const pending = plan.find((transition) => transition.to === "pending_regression");
      if (pending !== undefined) at = addHours(pending.at, 2);
    }
    if (to === "fixing") {
      const pending = plan.find(
        (transition) => transition.to === "pending_regression",
      );
      if (pending !== undefined) at = addHours(pending.at, 3);
    }
    plan.push({ from, to, at, reason: `demo ${from ?? "created"} -> ${to}` });
    from = to;
    offset += 1;
  }

  if (spec.id === "demo-case-01") {
    const reopened = plan.find((transition) => transition.to === "reopened");
    if (reopened !== undefined) {
      reopened.at = new Date(now - 2 * 3_600_000);
    }
  }
  return plan;
}

function normalize(products: DemoProduct[]): NormalizedItem[] {
  return products.map((product, index) => ({
    item_id: product.id,
    title: product.title,
    category: product.category,
    imageUrl: product.image_url,
    price: product.price,
    attrs: null,
    rank: index + 1,
  }));
}

function diffSummary(
  before: NormalizedItem[],
  after: NormalizedItem[],
): {
  added: string[];
  removed: string[];
  rankChanged: { item_id: string; from: number; to: number }[];
  total: { before: number; after: number };
} {
  const beforeIds = new Set(before.map((item) => item.item_id));
  const afterIds = new Set(after.map((item) => item.item_id));
  const beforeRanks = new Map(before.map((item) => [item.item_id, item.rank]));
  const rankChanged: { item_id: string; from: number; to: number }[] = [];
  for (const item of after) {
    const from = beforeRanks.get(item.item_id);
    if (from !== undefined && from !== item.rank) {
      rankChanged.push({ item_id: item.item_id, from, to: item.rank });
    }
  }
  return {
    added: [...afterIds].filter((id) => !beforeIds.has(id)),
    removed: [...beforeIds].filter((id) => !afterIds.has(id)),
    rankChanged,
    total: { before: before.length, after: after.length },
  };
}

function caseBaseTime(spec: DemoCaseSpec): Date {
  const hours = Math.max(spec.ageDays * 24, 6);
  return new Date(Date.now() - hours * 3_600_000);
}

function actorFor(spec: DemoCaseSpec): {
  actorType: "user" | "token" | "system";
  actorId: string | null;
} {
  switch (spec.source) {
    case "manual":
      return { actorType: "user", actorId: DEMO_MEMBER_USER_ID };
    case "webhook":
      return { actorType: "token", actorId: "demo-webhook-token" };
    case "patrol":
      return { actorType: "system", actorId: null };
  }
}

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 3_600_000);
}

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

async function runBatches(
  db: Database,
  builders: StatementBuilder[],
): Promise<void> {
  for (const batch of chunk(builders, 50)) {
    await db.unitOfWork((tx) => batch.map((build) => build(tx)));
  }
}

function snapshotPlan(spec: DemoCaseSpec): {
  items: NormalizedItem[];
  trigger: SnapshotTrigger;
  at?: Date;
}[] {
  const first = demoResultsFor(spec.query);
  switch (spec.id) {
    case "demo-case-01":
      return [
        { items: [], trigger: "patrol" },
        { items: normalize(demoResultsFor("无线蓝牙耳机")), trigger: "manual" },
        {
          items: normalize(demoResultsFor("无线蓝牙耳机")),
          trigger: "patrol",
          at: new Date(Date.now() - 2 * 3_600_000 - 30 * 60_000),
        },
      ];
    case "demo-case-02":
      return [
        { items: normalize(first.slice(0, 4)), trigger: "enrichment" },
        { items: normalize(demoResultsFor("女士羊毛大衣")), trigger: "manual" },
      ];
    case "demo-case-03":
      return [
        {
          items: normalize([...first, ...demoResultsFor("未知词")]).slice(0, 8),
          trigger: "enrichment",
        },
        { items: normalize(first), trigger: "manual" },
      ];
    case "demo-case-05":
      return [
        { items: normalize(first), trigger: "patrol" },
        { items: normalize([...first].reverse()), trigger: "regression" },
      ];
    case "demo-case-06":
      return [
        { items: normalize(first.slice(0, 4)), trigger: "enrichment" },
        { items: normalize(demoResultsFor("空调 1.5匹")), trigger: "manual" },
      ];
    case "demo-case-07":
      return [
        { items: normalize(first), trigger: "patrol" },
        {
          items: normalize([...first.slice(2), ...first.slice(0, 2)]),
          trigger: "regression",
        },
      ];
    case "demo-case-11":
      return [
        { items: normalize(first), trigger: "enrichment" },
        { items: normalize(first.slice(0, 4)), trigger: "regression" },
      ];
    case "demo-case-12":
      return [
        { items: normalize(first.slice(0, 4)), trigger: "enrichment" },
        { items: normalize(demoResultsFor("咖啡豆 1kg")), trigger: "manual" },
      ];
    default:
      return [{ items: normalize(first), trigger: "enrichment" }];
  }
}

/**
 * Seeds the 12-case narrative. Case-scoped tables are replaced on every run,
 * so the seed is idempotent; identity/config rows from seedDemoBase stay put.
 */
export async function seedDemoCases(
  db: Database,
  _deps: DemoSeedDeps,
): Promise<void> {
  const demoTenantCaseIds = db
    .select({ id: cases.id })
    .from(cases)
    .where(eq(cases.tenantId, DEMO_TENANT_ID));

  await db.unitOfWork((tx) => [
    tx.delete(attributionRuns).where(eq(attributionRuns.tenantId, DEMO_TENANT_ID)),
    tx.delete(regressionRuns).where(eq(regressionRuns.tenantId, DEMO_TENANT_ID)),
    tx.delete(attributions).where(inArray(attributions.caseId, demoTenantCaseIds)),
    tx.delete(caseEvents).where(inArray(caseEvents.caseId, demoTenantCaseIds)),
    tx.delete(snapshots).where(eq(snapshots.tenantId, DEMO_TENANT_ID)),
    tx.delete(cases).where(eq(cases.tenantId, DEMO_TENANT_ID)),
  ]);

  const snapshotBuilders: StatementBuilder[] = [];
  const eventBuilders: StatementBuilder[] = [];
  const caseBuilders: StatementBuilder[] = [];
  const regressionBuilders: StatementBuilder[] = [];
  const attributionRunBuilders: StatementBuilder[] = [];

  const snapshotIdFor = (caseId: string, index: number) =>
    `demo-snap-${caseId.slice("demo-case-".length)}-${index + 1}`;

  const transitionPlans = new Map<string, PlannedTransition[]>();
  const attributionTimes = new Map<string, Date>();
  const latestByCase = new Map<string, Date>(
    DEMO_CASES.map((spec) => [spec.id, caseBaseTime(spec)]),
  );
  const touch = (caseId: string, at: Date) => {
    const current = latestByCase.get(caseId);
    if (current === undefined || at.getTime() > current.getTime()) {
      latestByCase.set(caseId, at);
    }
  };

  for (const spec of DEMO_CASES) {
    const base = caseBaseTime(spec);
    const actor = actorFor(spec);
    const plans = snapshotPlan(spec);
    const transitions = transitionPlan(spec);
    transitionPlans.set(spec.id, transitions);
    const planSnapshots: {
      id: string;
      items: NormalizedItem[];
      trigger: SnapshotTrigger;
      at: Date;
    }[] = [];

    plans.forEach((plan, index) => {
      const at = plan.at ?? addHours(base, index === 0 ? 1 : 5);
      const id = snapshotIdFor(spec.id, index);
      const before = index === 0 ? [] : plans[index - 1].items;
      const summary =
        index === 0 ? null : diffSummary(before, plan.items);
      planSnapshots.push({ id, items: plan.items, trigger: plan.trigger, at });
      touch(spec.id, at);
      touch(spec.id, addMinutes(at, 5));
      snapshotBuilders.push((tx) =>
        tx.insert(snapshots).values({
          id,
          tenantId: DEMO_TENANT_ID,
          caseId: spec.id,
          connectorId: DEMO_CONNECTOR_ID,
          query: spec.query,
          items: JSON.stringify(plan.items),
          rawJson: JSON.stringify({ data: plan.items }),
          truncated: false,
          diffSummary: summary === null ? null : JSON.stringify(summary),
          trigger: plan.trigger,
          createdAt: at,
        }),
      );
    });

    eventBuilders.push((tx) =>
      tx.insert(caseEvents).values({
        id: `demo-evt-${spec.id}-created`,
        caseId: spec.id,
        ...actor,
        kind: "transition",
        fromStatus: null,
        toStatus: "new",
        payload: JSON.stringify({ reason: "created", source: spec.source }),
        createdAt: base,
      }),
    );
    touch(spec.id, base);
    const evidenceAt = addMinutes(base, 30);
    eventBuilders.push((tx) =>
      tx.insert(caseEvents).values({
        id: `demo-evt-${spec.id}-evidence`,
        caseId: spec.id,
        ...actor,
        kind: "evidence",
        fromStatus: null,
        toStatus: null,
        payload: JSON.stringify({
          source: spec.source,
          title: spec.title,
          description: spec.description,
        }),
        createdAt: evidenceAt,
      }),
    );
    touch(spec.id, evidenceAt);

    transitions.forEach((transition, index) => {
      eventBuilders.push((tx) =>
        tx.insert(caseEvents).values({
          id: `demo-evt-${spec.id}-to-${index + 1}-${transition.to}`,
          caseId: spec.id,
          ...actor,
          kind: "transition",
          fromStatus: transition.from,
          toStatus: transition.to,
          payload: JSON.stringify({ reason: transition.reason }),
          createdAt: transition.at,
        }),
      );
      touch(spec.id, transition.at);
    });

    for (const [index, snapshot] of planSnapshots.entries()) {
      eventBuilders.push((tx) =>
        tx.insert(caseEvents).values({
          id: `demo-evt-${spec.id}-snap-${index + 1}`,
          caseId: spec.id,
          ...actor,
          kind: "snapshot",
          fromStatus: null,
          toStatus: null,
          payload: JSON.stringify({
            snapshotId: snapshot.id,
            trigger: snapshot.trigger,
            itemCount: snapshot.items.length,
          }),
          createdAt: addMinutes(snapshot.at, 5),
        }),
      );
    }

  }

  for (const attr of ATTRIBUTIONS) {
    const plan = transitionPlans.get(attr.caseId) ?? [];
    const triagedAt = plan.find((transition) => transition.to === "triaged")?.at;
    const attributedAt = plan.find(
      (transition) => transition.to === "attributed",
    )?.at;
    const at =
      attr.status === "confirmed"
        ? addMinutes(attributedAt ?? triagedAt ?? caseBaseTime(
            DEMO_CASES.find((spec) => spec.id === attr.caseId)!,
          ), -15)
        : addMinutes(
            triagedAt ?? caseBaseTime(
              DEMO_CASES.find((spec) => spec.id === attr.caseId)!,
            ),
            30,
          );
    attributionTimes.set(attr.id, at);
    eventBuilders.push((tx) =>
      tx.insert(caseEvents).values({
        id: `demo-evt-${attr.id}`,
        caseId: attr.caseId,
        actorType: "system",
        actorId: null,
        kind: "attribution",
        fromStatus: null,
        toStatus: null,
        payload: JSON.stringify({
          attributionId: attr.id,
          category: attr.category,
          status: attr.status,
          hypothesis: attr.hypothesis,
        }),
        createdAt: at,
      }),
    );
    touch(attr.caseId, at);
  }

  const regressionSpecs = [
    {
      id: "demo-reg-01",
      caseId: "demo-case-01",
      status: "passed" as const,
      method: "rule_replay" as const,
      verdict: { passed: true, confidence: 82, reasoning: "零结果已恢复，核心商品回到前六位。" },
      reason: null,
      qj: false,
      ageHours: 240,
    },
    {
      id: "demo-reg-02",
      caseId: "demo-case-05",
      status: "passed" as const,
      method: "rule_replay" as const,
      verdict: { passed: true, confidence: 86, reasoning: "大包装猫粮已回到前三。" },
      reason: null,
      qj: true,
      ageHours: 60,
    },
    {
      id: "demo-reg-03",
      caseId: "demo-case-06",
      status: "passed" as const,
      method: "rule_replay" as const,
      verdict: { passed: true, confidence: 84, reasoning: "匹数属性补齐后召回恢复。" },
      reason: null,
      qj: false,
      ageHours: 300,
    },
    {
      id: "demo-reg-04",
      caseId: "demo-case-07",
      status: "failed" as const,
      method: "llm_diff" as const,
      verdict: { passed: false, confidence: 74, reasoning: "候选结果仍缺少核心帐篷商品。" },
      reason: null,
      qj: false,
      ageHours: 96,
    },
    {
      id: "demo-reg-05",
      caseId: "demo-case-11",
      status: "error" as const,
      method: "llm_diff" as const,
      verdict: null,
      reason: "connector timeout",
      qj: false,
      ageHours: 72,
    },
  ];

  for (const run of regressionSpecs) {
    const snapshotsForCase = snapshotsFor(run.caseId);
    const plan = transitionPlans.get(run.caseId) ?? [];
    const pendingAt = plan.find(
      (transition) => transition.to === "pending_regression",
    )?.at;
    const startedAt = pendingAt
      ? addHours(pendingAt, 1)
      : new Date(Date.now() - 24 * 3_600_000);
    const finishedAt =
      run.status === "error" ? startedAt : addMinutes(startedAt, 8);
    touch(run.caseId, finishedAt);
    regressionBuilders.push((tx) =>
      tx.insert(regressionRuns).values({
        id: run.id,
        tenantId: DEMO_TENANT_ID,
        caseId: run.caseId,
        status: run.status,
        verdictMethod: run.method,
        baselineSnapshotId: snapshotsForCase[0] ?? null,
        candidateSnapshotId: snapshotsForCase[1] ?? null,
        verdict: run.verdict === null ? null : JSON.stringify(run.verdict),
        reason: run.reason,
        qjRoundId: run.qj ? "qj-demo-round-1" : null,
        qjStatus: run.qj ? "done" : null,
        qjMetrics: run.qj
          ? JSON.stringify({
              overall: {
                ndcg: { "10": 0.82 },
                precision: { "10": 0.75 },
                mrr: { "10": 0.68 },
              },
            })
          : null,
        startedAt,
        finishedAt,
        createdAt: startedAt,
      }),
    );
    eventBuilders.push((tx) =>
      tx.insert(caseEvents).values({
        id: `demo-evt-${run.id}`,
        caseId: run.caseId,
        actorType: "system",
        actorId: null,
        kind: "evidence",
        fromStatus: null,
        toStatus: null,
        payload: JSON.stringify({
          type: `regression_${run.status}`,
          runId: run.id,
          method: run.method,
        }),
        createdAt: addMinutes(finishedAt, 2),
      }),
    );
  }

  const attributionRunSpecs = [
    { id: "demo-arun-01", caseId: "demo-case-01", status: "completed" as const, attr: "demo-attr-01", ageHours: 250 },
    { id: "demo-arun-02", caseId: "demo-case-03", status: "completed" as const, attr: "demo-attr-10", ageHours: 20 },
    { id: "demo-arun-03", caseId: "demo-case-07", status: "completed" as const, attr: "demo-attr-06", ageHours: 130 },
    { id: "demo-arun-04", caseId: "demo-case-11", status: "failed" as const, attr: null, ageHours: 150 },
  ];
  for (const run of attributionRunSpecs) {
    const plan = transitionPlans.get(run.caseId) ?? [];
    const triagedAt = plan.find((transition) => transition.to === "triaged")?.at;
    const attrAt = run.attr === null ? undefined : attributionTimes.get(run.attr);
    const startedAt = addMinutes(
      attrAt ?? triagedAt ?? caseBaseTime(
        DEMO_CASES.find((spec) => spec.id === run.caseId)!,
      ),
      -3,
    );
    const finishedAt = addMinutes(startedAt, 3);
    touch(run.caseId, finishedAt);
    attributionRunBuilders.push((tx) =>
      tx.insert(attributionRuns).values({
        id: run.id,
        tenantId: DEMO_TENANT_ID,
        caseId: run.caseId,
        playbookId: DEMO_PLAYBOOK_ID,
        status: run.status,
        steps: JSON.stringify([
          { type: "latest_snapshot", status: "completed" },
          { type: "snapshot_diff", status: "completed" },
          { type: "query_features", status: "completed" },
          { type: "case_history", status: "completed" },
          { type: "llm_hypothesis", status: run.status === "failed" ? "failed" : "completed" },
        ]),
        llmError: run.status === "failed" ? "llm_call_failed" : null,
        attributionId: run.attr,
        startedAt,
        finishedAt,
        createdAt: startedAt,
      }),
    );
  }

  const lastTransitionAt = (caseId: string, to: CaseStatus): Date | undefined => {
    const plan = transitionPlans.get(caseId) ?? [];
    return [...plan].reverse().find((transition) => transition.to === to)?.at;
  };

  // A few human notes make the hero timelines feel lived-in; each sits after
  // the event it talks about.
  const notes = [
    {
      caseId: "demo-case-02",
      text: "已联系类目运营补充羊毛大衣的类目白名单。",
      at: addHours(
        lastTransitionAt("demo-case-02", "attributed") ??
          caseBaseTime(DEMO_CASES[1]),
        1,
      ),
    },
    {
      caseId: "demo-case-05",
      text: "修复已上线，等待明天巡检回归确认。",
      at: addHours(
        lastTransitionAt("demo-case-05", "pending_regression") ??
          caseBaseTime(DEMO_CASES[4]),
        2,
      ),
    },
    {
      caseId: "demo-case-07",
      text: "回归失败，已退回修复；正在排查类目混召。",
      at: addMinutes(
        lastTransitionAt("demo-case-07", "fixing") ??
          caseBaseTime(DEMO_CASES[6]),
        30,
      ),
    },
    {
      caseId: "demo-case-11",
      text: "尺码归一化脚本已提交，等待重新抓取快照。",
      at: addMinutes(
        lastTransitionAt("demo-case-11", "fixing") ??
          caseBaseTime(DEMO_CASES[10]),
        30,
      ),
    },
  ];
  notes.forEach((note, index) => {
    eventBuilders.push((tx) =>
      tx.insert(caseEvents).values({
        id: `demo-note-${index + 1}`,
        caseId: note.caseId,
        actorType: "user",
        actorId: DEMO_ADMIN_USER_ID,
        kind: "note",
        fromStatus: null,
        toStatus: null,
        payload: JSON.stringify({ text: note.text }),
        createdAt: note.at,
      }),
    );
    touch(note.caseId, note.at);
  });

  for (const spec of DEMO_CASES) {
    const base = caseBaseTime(spec);
    const current = CURRENT_ATTRIBUTION[spec.id];
    caseBuilders.push((tx) =>
      tx.insert(cases).values({
        id: spec.id,
        tenantId: DEMO_TENANT_ID,
        query: spec.query,
        title: spec.title,
        description: spec.description,
        source: spec.source,
        status: spec.status,
        severity: spec.severity,
        assigneeId:
          spec.status === "fixing" || spec.status === "pending_regression"
            ? DEMO_MEMBER_USER_ID
            : null,
        currentAttributionId: current ?? null,
        variantId: spec.variantId ?? null,
        variantKey: spec.variantKey ?? null,
        recurrenceCount: spec.recurrenceCount ?? 0,
        createdAt: base,
        updatedAt: latestByCase.get(spec.id) ?? base,
      }),
    );
  }

  await runBatches(db, caseBuilders);
  await runBatches(db, eventBuilders);
  await runBatches(
    db,
    ATTRIBUTIONS.map(
      (attr) =>
        (tx: DrizzleDb) =>
          tx.insert(attributions).values({
            id: attr.id,
            caseId: attr.caseId,
            category: attr.category,
            hypothesis: attr.hypothesis,
            confidence: attr.confidence,
            evidence: JSON.stringify([
              "latest_snapshot",
              "snapshot_diff",
              "query_features",
              "llm_hypothesis",
            ]),
            status: attr.status,
            proposedBy: attr.proposedBy,
            createdAt: attributionTimes.get(attr.id) ?? new Date(),
          }),
    ),
  );
  await runBatches(db, snapshotBuilders);
  await runBatches(db, regressionBuilders);
  await runBatches(db, attributionRunBuilders);
}

/** Snapshot ids for a case, ordered by creation; used by regression seeds. */
function snapshotsFor(caseId: string): string[] {
  const number = caseId.slice("demo-case-".length);
  return [`demo-snap-${number}-1`, `demo-snap-${number}-2`];
}
