import { describe, expect, it } from "vitest";
import type { NormalizedItem } from "@caseloop/core/connector/rest";
import {
  parseFrozenRuleConfig,
  replayPatrolRules,
} from "@caseloop/core/domain/regression-rules";

function item(id: string, category: string | null = "鞋类"): NormalizedItem {
  return {
    item_id: id,
    title: `商品 ${id}`,
    category,
    imageUrl: null,
    price: "100",
    attrs: null,
    rank: 1,
  };
}

function items(count: number, category: string | null = "鞋类"): NormalizedItem[] {
  return Array.from({ length: count }, (_, index) => item(`${index + 1}`, category));
}

describe("parseFrozenRuleConfig", () => {
  it("roundtrips the frozen rule config", () => {
    const raw = JSON.stringify({
      ruleConfig: { zeroResults: true, resultCountDropPct: 30 },
      llmThreshold: 2,
      sampleSize: 10,
    });

    expect(parseFrozenRuleConfig(raw)).toEqual({
      ruleConfig: { zeroResults: true, resultCountDropPct: 30 },
      llmThreshold: 2,
      sampleSize: 10,
    });
  });

  it("returns null for missing or corrupt values", () => {
    expect(parseFrozenRuleConfig(null)).toBeNull();
    expect(parseFrozenRuleConfig("not-json")).toBeNull();
    expect(parseFrozenRuleConfig(JSON.stringify({ llmThreshold: 2 }))).toBeNull();
    expect(parseFrozenRuleConfig(JSON.stringify({ ruleConfig: "oops" }))).toBeNull();
  });

  it("falls back to the schema defaults for missing threshold and sample size", () => {
    expect(
      parseFrozenRuleConfig(JSON.stringify({ ruleConfig: { zeroResults: true } })),
    ).toEqual({
      ruleConfig: { zeroResults: true },
      llmThreshold: 2,
      sampleSize: 10,
    });
  });
});

describe("replayPatrolRules", () => {
  it("replays zero_results on a first run", () => {
    expect(
      replayPatrolRules({
        candidate: [],
        baseline: null,
        rules: ["zero_results"],
        config: { zeroResults: true },
      }),
    ).toEqual([{ rule: "zero_results", detail: "结果数为 0" }]);
  });

  it("replays result_count_drop against the frozen baseline", () => {
    const hits = replayPatrolRules({
      candidate: items(6),
      baseline: items(10),
      rules: ["result_count_drop"],
      config: { resultCountDropPct: 30 },
    });

    expect(hits.map((hit) => hit.rule)).toEqual(["result_count_drop"]);
    expect(hits[0]?.detail).toContain("40%");
  });

  it("replays category_concentration against the candidate", () => {
    const candidate = [
      item("1", "鞋类"),
      item("2", "鞋类"),
      item("3", "鞋类"),
      item("4", "服装"),
    ];
    const hits = replayPatrolRules({
      candidate,
      baseline: null,
      rules: ["category_concentration"],
      config: { categoryConcentrationPct: 70 },
    });

    expect(hits.map((hit) => hit.rule)).toEqual(["category_concentration"]);
    expect(hits[0]?.detail).toContain("75%");
  });

  it("returns only the requested rules", () => {
    const hits = replayPatrolRules({
      candidate: [],
      baseline: items(10),
      rules: ["result_count_drop"],
      config: { zeroResults: true, resultCountDropPct: 30 },
    });

    expect(hits.map((hit) => hit.rule)).toEqual(["result_count_drop"]);
  });

  it("keeps the first-run semantics when the baseline is missing", () => {
    expect(
      replayPatrolRules({
        candidate: items(5),
        baseline: null,
        rules: ["zero_results", "result_count_drop"],
        config: { zeroResults: true, resultCountDropPct: 20 },
      }),
    ).toEqual([]);
  });

  it("does not judge llm_low_relevance; that replay is consumer-owned", () => {
    expect(
      replayPatrolRules({
        candidate: items(1),
        baseline: items(1),
        rules: ["llm_low_relevance"],
        config: { zeroResults: true },
      }),
    ).toEqual([]);
  });
});
