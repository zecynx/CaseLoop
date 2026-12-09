/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/adapters/cloudflare/db";
import {
  attributions,
  caseEvents,
  cases,
  snapshots,
  type AttributionCategory,
} from "@caseloop/core/db/schema";
import {
  runEvidenceSteps,
  type StepResult,
} from "@caseloop/core/domain/attribution-steps";
import type { PlaybookStep, PlaybookStepType } from "@caseloop/core/domain/playbook";
import type { Env } from "../src/env";

const testEnv = env as unknown as Env;
const db = createDb(testEnv);

const tenantA = "tenant-attribution-steps-a";
const tenantB = "tenant-attribution-steps-b";

const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);

const STEPS: PlaybookStep[] = [
  { type: "latest_snapshot", enabled: true },
  { type: "snapshot_diff", enabled: true },
  { type: "query_features", enabled: true },
  { type: "case_history", enabled: true },
  { type: "llm_hypothesis", enabled: true },
];

interface LatestEvidenceGroup {
  snapshotId: string;
  connectorId: string;
  query: string;
  createdAt: string;
  items: Array<{ item_id: string; category: string | null }>;
}

interface DiffEvidenceGroup {
  connectorId: string;
  query: string;
  snapshotId: string;
  previousSnapshotId: string;
  added: string[];
  removed: string[];
  rankChanged: Array<{ item_id: string; from: number; to: number }>;
  total: { before: number; after: number };
}

interface QueryFeaturesEvidence {
  length: number;
  hasSpecialChars: boolean;
  specialChars: string[];
  categoryTop5: Array<{ category: string; count: number }>;
}

interface CaseHistoryEvidence {
  status: string;
  severity: string;
  source: string;
  recurrenceCount: number;
  eventCount: number;
  recentEvents: Array<{
    kind: string;
    fromStatus: string | null;
    toStatus: string | null;
    createdAt: string;
  }>;
  attributions: Array<{
    category: string;
    status: string;
    reason?: string;
  }>;
}

function stepOf(results: StepResult[], type: PlaybookStepType): StepResult {
  const found = results.find((result) => result.type === type);
  if (found === undefined) {
    throw new Error(`step ${type} missing from results`);
  }
  return found;
}

function normalizedItems(
  entries: Array<{ id: string; category?: string | null }>,
): string {
  return JSON.stringify(
    entries.map((entry, index) => ({
      item_id: entry.id,
      title: entry.id,
      category: entry.category ?? null,
      imageUrl: null,
      price: null,
      attrs: null,
      rank: index + 1,
    })),
  );
}

async function insertCase(
  overrides: Partial<typeof cases.$inferInsert> = {},
): Promise<typeof cases.$inferSelect> {
  const id = overrides.id ?? "case-1";
  await db.insert(cases).values({
    id,
    tenantId: tenantA,
    query: "手机壳",
    source: "manual",
    status: "triaged",
    severity: "high",
    recurrenceCount: 0,
    createdAt: new Date(baseMs),
    updatedAt: new Date(baseMs),
    ...overrides,
  });
  const [row] = await db.select().from(cases).where(eq(cases.id, id)).limit(1);
  if (row === undefined) throw new Error("case insert failed");
  return row;
}

async function insertSnapshot(input: {
  id: string;
  at: number;
  items: string;
  caseId?: string | null;
  connectorId?: string;
  query?: string;
  trigger?: "manual" | "enrichment" | "patrol" | "regression";
  tenantId?: string;
}): Promise<void> {
  await db.insert(snapshots).values({
    id: input.id,
    tenantId: input.tenantId ?? tenantA,
    caseId: input.caseId ?? null,
    connectorId: input.connectorId ?? "conn-a",
    query: input.query ?? "手机壳",
    items: input.items,
    rawJson: "{}",
    truncated: false,
    diffSummary: null,
    trigger: input.trigger ?? "manual",
    createdAt: new Date(input.at),
  });
}

async function insertEvent(input: {
  id: string;
  at: number;
  caseId?: string;
  kind?: "transition" | "attribution" | "evidence" | "snapshot" | "note";
  fromStatus?: string | null;
  toStatus?: string | null;
  payload?: string | null;
}): Promise<void> {
  await db.insert(caseEvents).values({
    id: input.id,
    caseId: input.caseId ?? "case-1",
    actorType: "system",
    actorId: null,
    kind: input.kind ?? "note",
    fromStatus: input.fromStatus ?? null,
    toStatus: input.toStatus ?? null,
    payload: input.payload ?? null,
    createdAt: new Date(input.at),
  });
}

async function insertAttribution(input: {
  id: string;
  at: number;
  category: AttributionCategory;
  status?: "proposed" | "confirmed" | "rejected";
  caseId?: string;
}): Promise<void> {
  await db.insert(attributions).values({
    id: input.id,
    caseId: input.caseId ?? "case-1",
    category: input.category,
    hypothesis: "测试假设",
    confidence: 80,
    evidence: null,
    status: input.status ?? "proposed",
    proposedBy: "agent",
    createdAt: new Date(input.at),
  });
}

beforeAll(async () => {
  await applyD1Migrations(
    testEnv.DB,
    testEnv.TEST_MIGRATIONS as unknown as D1Migration[],
  );
});

beforeEach(async () => {
  await db.delete(attributions);
  await db.delete(caseEvents);
  await db.delete(snapshots);
  await db.delete(cases);
});

describe("runEvidenceSteps", () => {
  it("produces evidence for all four evidence steps in order", async () => {
    const caseRow = await insertCase({
      query: "手机壳",
      source: "webhook",
      severity: "high",
      recurrenceCount: 3,
    });

    await insertSnapshot({
      id: "snap-prev",
      at: baseMs + 1_000,
      caseId: caseRow.id,
      items: normalizedItems([
        { id: "a", category: "配件" },
        { id: "b", category: "配件" },
      ]),
    });
    await insertSnapshot({
      id: "snap-latest",
      at: baseMs + 2_000,
      caseId: caseRow.id,
      trigger: "enrichment",
      items: normalizedItems([
        { id: "b", category: "手机" },
        { id: "c", category: "手机" },
      ]),
    });

    await insertEvent({
      id: "event-1",
      at: baseMs + 1_000,
      kind: "transition",
      fromStatus: "new",
      toStatus: "triaged",
    });
    await insertAttribution({
      id: "attr-rejected",
      at: baseMs + 2_000,
      category: "分词",
      status: "rejected",
    });
    await insertEvent({
      id: "event-2",
      at: baseMs + 3_000,
      kind: "attribution",
      payload: JSON.stringify({
        attributionId: "attr-rejected",
        reason: "分词错误",
      }),
    });
    await insertAttribution({
      id: "attr-confirmed",
      at: baseMs + 3_000,
      category: "召回",
      status: "confirmed",
    });

    const results = await runEvidenceSteps(db, tenantA, caseRow, STEPS);

    expect(results.map((result) => result.type)).toEqual([
      "latest_snapshot",
      "snapshot_diff",
      "query_features",
      "case_history",
    ]);
    expect(results.every((result) => result.status === "completed")).toBe(true);

    const latest = stepOf(results, "latest_snapshot")
      .evidence as LatestEvidenceGroup[];
    expect(latest).toHaveLength(1);
    expect(latest[0]).toMatchObject({
      snapshotId: "snap-latest",
      connectorId: "conn-a",
      query: "手机壳",
      createdAt: new Date(baseMs + 2_000).toISOString(),
    });
    expect(latest[0]?.items.map((item) => item.item_id)).toEqual(["b", "c"]);

    const diff = stepOf(results, "snapshot_diff")
      .evidence as DiffEvidenceGroup[];
    expect(diff).toEqual([
      {
        connectorId: "conn-a",
        query: "手机壳",
        snapshotId: "snap-latest",
        previousSnapshotId: "snap-prev",
        added: ["c"],
        removed: ["a"],
        rankChanged: [{ item_id: "b", from: 2, to: 1 }],
        total: { before: 2, after: 2 },
      },
    ]);

    expect(stepOf(results, "query_features").evidence).toEqual({
      length: 3,
      hasSpecialChars: false,
      specialChars: [],
      categoryTop5: [{ category: "手机", count: 2 }],
    });

    const history = stepOf(results, "case_history")
      .evidence as CaseHistoryEvidence;
    expect(history).toMatchObject({
      status: "triaged",
      severity: "high",
      source: "webhook",
      recurrenceCount: 3,
      eventCount: 2,
    });
    expect(history.recentEvents.map((event) => event.kind)).toEqual([
      "attribution",
      "transition",
    ]);
    expect(history.attributions).toEqual([
      { category: "召回", status: "confirmed" },
      { category: "分词", status: "rejected", reason: "分词错误" },
    ]);
  });

  it("skips snapshot steps with no snapshots and skips history with no events", async () => {
    const caseRow = await insertCase({ query: "耳机!!" });

    const results = await runEvidenceSteps(db, tenantA, caseRow, STEPS);

    expect(stepOf(results, "latest_snapshot")).toEqual({
      type: "latest_snapshot",
      status: "skipped",
      reason: "无可用快照",
    });
    expect(stepOf(results, "snapshot_diff")).toEqual({
      type: "snapshot_diff",
      status: "skipped",
      reason: "快照不足两条",
    });
    // query_features must still produce from the query text alone.
    expect(stepOf(results, "query_features").evidence).toEqual({
      length: 4,
      hasSpecialChars: true,
      specialChars: ["!"],
      categoryTop5: [],
    });
    expect(stepOf(results, "case_history")).toEqual({
      type: "case_history",
      status: "skipped",
      reason: "无历史",
    });
  });

  it("skips the diff with a single snapshot and caps latest items at 20", async () => {
    const caseRow = await insertCase();
    const many = Array.from({ length: 21 }, (_, index) => ({
      id: `item-${String(index).padStart(2, "0")}`,
      category: "手机",
    }));
    await insertSnapshot({
      id: "snap-only",
      at: baseMs + 1_000,
      caseId: caseRow.id,
      items: normalizedItems(many),
    });

    const results = await runEvidenceSteps(db, tenantA, caseRow, STEPS);

    const latest = stepOf(results, "latest_snapshot");
    expect(latest.status).toBe("completed");
    const items = (latest.evidence as LatestEvidenceGroup[])[0]?.items ?? [];
    expect(items).toHaveLength(20);
    expect(items[0]?.item_id).toBe("item-00");

    expect(stepOf(results, "snapshot_diff")).toEqual({
      type: "snapshot_diff",
      status: "skipped",
      reason: "快照不足两条",
    });
  });

  it("includes case-less patrol snapshots for the same tenant and query only", async () => {
    const caseRow = await insertCase({ query: "手机壳" });
    await insertCase({ id: "case-other", query: "手机壳" });

    await insertSnapshot({
      id: "snap-case",
      at: baseMs + 1_000,
      caseId: caseRow.id,
      items: normalizedItems([{ id: "a", category: "手机" }]),
    });
    // The patrol drift signal: case-less, same tenant/query, trigger patrol.
    await insertSnapshot({
      id: "snap-patrol",
      at: baseMs + 2_000,
      items: normalizedItems([{ id: "b", category: "手机" }]),
      trigger: "patrol",
    });
    // Excluded: another case's snapshot, a different query, a non-patrol
    // case-less snapshot, and a foreign tenant's patrol snapshot.
    await insertSnapshot({
      id: "snap-other-case",
      at: baseMs + 3_000,
      caseId: "case-other",
      items: normalizedItems([{ id: "z" }]),
    });
    await insertSnapshot({
      id: "snap-other-query",
      at: baseMs + 4_000,
      query: "手表",
      items: normalizedItems([{ id: "q" }]),
      trigger: "patrol",
    });
    await insertSnapshot({
      id: "snap-manual-caseless",
      at: baseMs + 5_000,
      items: normalizedItems([{ id: "m" }]),
      trigger: "manual",
    });
    await insertSnapshot({
      id: "snap-foreign",
      at: baseMs + 6_000,
      tenantId: tenantB,
      items: normalizedItems([{ id: "f" }]),
      trigger: "patrol",
    });

    const results = await runEvidenceSteps(db, tenantA, caseRow, STEPS);

    const latest = stepOf(results, "latest_snapshot")
      .evidence as LatestEvidenceGroup[];
    expect(latest).toHaveLength(1);
    expect(latest[0]).toMatchObject({
      snapshotId: "snap-patrol",
      connectorId: "conn-a",
      query: "手机壳",
    });
    expect(latest[0]?.items.map((item) => item.item_id)).toEqual(["b"]);

    const diff = stepOf(results, "snapshot_diff")
      .evidence as DiffEvidenceGroup[];
    expect(diff).toHaveLength(1);
    expect(diff[0]).toMatchObject({
      snapshotId: "snap-patrol",
      previousSnapshotId: "snap-case",
      added: ["b"],
      removed: ["a"],
    });
  });

  it("keeps diffs within their (connector, query) group", async () => {
    const caseRow = await insertCase();
    await insertSnapshot({
      id: "snap-a1",
      at: baseMs + 1_000,
      caseId: caseRow.id,
      connectorId: "conn-a",
      items: normalizedItems([{ id: "a" }]),
    });
    await insertSnapshot({
      id: "snap-a2",
      at: baseMs + 2_000,
      caseId: caseRow.id,
      connectorId: "conn-a",
      items: normalizedItems([{ id: "b" }]),
    });
    // A single snapshot on another connector must not join conn-a's diff.
    await insertSnapshot({
      id: "snap-b1",
      at: baseMs + 3_000,
      caseId: caseRow.id,
      connectorId: "conn-b",
      items: normalizedItems([{ id: "x", category: "配件" }]),
    });

    const results = await runEvidenceSteps(db, tenantA, caseRow, STEPS);

    const latest = stepOf(results, "latest_snapshot")
      .evidence as LatestEvidenceGroup[];
    expect(latest.map((group) => group.connectorId)).toEqual([
      "conn-b",
      "conn-a",
    ]);

    const diff = stepOf(results, "snapshot_diff")
      .evidence as DiffEvidenceGroup[];
    expect(diff).toEqual([
      {
        connectorId: "conn-a",
        query: "手机壳",
        snapshotId: "snap-a2",
        previousSnapshotId: "snap-a1",
        added: ["b"],
        removed: ["a"],
        rankChanged: [],
        total: { before: 1, after: 1 },
      },
    ]);
  });

  it("isolates a corrupt snapshot to the failing step and keeps running", async () => {
    const caseRow = await insertCase();
    await insertSnapshot({
      id: "snap-valid",
      at: baseMs + 1_000,
      caseId: caseRow.id,
      items: normalizedItems([{ id: "a" }]),
    });
    await insertSnapshot({
      id: "snap-corrupt",
      at: baseMs + 2_000,
      caseId: caseRow.id,
      items: "{ not valid json",
    });
    await insertEvent({ id: "event-1", at: baseMs + 1_000 });

    const results = await runEvidenceSteps(db, tenantA, caseRow, STEPS);

    expect(results.map((result) => result.type)).toEqual([
      "latest_snapshot",
      "snapshot_diff",
      "query_features",
      "case_history",
    ]);
    for (const type of [
      "latest_snapshot",
      "snapshot_diff",
      "query_features",
    ] as const) {
      const step = stepOf(results, type);
      expect(step.status).toBe("failed");
      expect(step.reason).toContain("快照条目 JSON 损坏");
    }
    expect(stepOf(results, "case_history").status).toBe("completed");
  });

  it("does not execute disabled steps or llm_hypothesis", async () => {
    const caseRow = await insertCase();
    await insertSnapshot({
      id: "snap-only",
      at: baseMs + 1_000,
      caseId: caseRow.id,
      items: normalizedItems([{ id: "a" }]),
    });
    await insertEvent({ id: "event-1", at: baseMs + 1_000 });

    const steps: PlaybookStep[] = [
      { type: "latest_snapshot", enabled: false },
      { type: "snapshot_diff", enabled: true },
      { type: "query_features", enabled: false },
      { type: "case_history", enabled: true },
      { type: "llm_hypothesis", enabled: true },
    ];
    const results = await runEvidenceSteps(db, tenantA, caseRow, steps);

    expect(results.map((result) => result.type)).toEqual([
      "snapshot_diff",
      "case_history",
    ]);
    expect(stepOf(results, "snapshot_diff").status).toBe("skipped");
    expect(stepOf(results, "case_history").status).toBe("completed");
  });
});
