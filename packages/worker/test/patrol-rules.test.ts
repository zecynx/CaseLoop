/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import type { NormalizedItem } from "@caseloop/core/connector/rest";
import {
  evaluateRules,
  PATROL_QUERY_CAP,
  type PatrolRuleConfig,
} from "@caseloop/core/domain/patrol-rules";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function item(id: string, category: string | null = null): NormalizedItem {
  return {
    item_id: id,
    title: null,
    category,
    imageUrl: null,
    price: null,
    attrs: null,
    rank: 1,
  };
}

function items(count: number, category: string | null = null): NormalizedItem[] {
  return Array.from({ length: count }, (_, i) => item(`i-${i}`, category));
}

const allRules: PatrolRuleConfig = {
  zeroResults: true,
  resultCountDropPct: 50,
  categoryConcentrationPct: 70,
};

// ---------------------------------------------------------------------------
// PATROL_QUERY_CAP
// ---------------------------------------------------------------------------

describe("PATROL_QUERY_CAP", () => {
  it("is 100", () => {
    expect(PATROL_QUERY_CAP).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// zero_results
// ---------------------------------------------------------------------------

describe("zero_results", () => {
  it("hits when the current result set is empty", () => {
    const hits = evaluateRules([], null, {});
    expect(hits).toEqual([{ rule: "zero_results", detail: "结果数为 0" }]);
  });

  it("hits when explicitly enabled", () => {
    const hits = evaluateRules([], null, { zeroResults: true });
    expect(hits.map((hit) => hit.rule)).toEqual(["zero_results"]);
  });

  it("does not hit when zeroResults is false", () => {
    expect(evaluateRules([], null, { zeroResults: false })).toEqual([]);
  });

  it("does not hit when results are present", () => {
    expect(evaluateRules(items(3), null, allRules)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// result_count_drop
// ---------------------------------------------------------------------------

describe("result_count_drop", () => {
  it("is off when resultCountDropPct is undefined", () => {
    expect(evaluateRules(items(1), items(20), {})).toEqual([]);
  });

  it("is skipped on the first run (previous === null)", () => {
    expect(evaluateRules(items(1), null, allRules)).toEqual([]);
  });

  it("is skipped when the previous snapshot was empty", () => {
    expect(
      evaluateRules(items(0), [], {
        zeroResults: false,
        resultCountDropPct: 50,
      }),
    ).toEqual([]);
  });

  it("hits at the exact threshold and reports concrete numbers", () => {
    const hits = evaluateRules(items(10), items(20), {
      resultCountDropPct: 50,
    });
    expect(hits).toEqual([
      {
        rule: "result_count_drop",
        detail: "结果数从 20 降至 10（降幅 50%，阈值 50%）",
      },
    ]);
  });

  it("rounds the reported drop percentage", () => {
    const hits = evaluateRules(items(6), items(18), {
      resultCountDropPct: 50,
    });
    expect(hits).toEqual([
      {
        rule: "result_count_drop",
        detail: "结果数从 18 降至 6（降幅 67%，阈值 50%）",
      },
    ]);
  });

  it("does not hit just below the threshold", () => {
    // 20 → 11 is a 45% drop, below the 50% threshold.
    expect(
      evaluateRules(items(11), items(20), { resultCountDropPct: 50 }),
    ).toEqual([]);
  });

  it("does not hit when the result count grows", () => {
    expect(
      evaluateRules(items(20), items(10), { resultCountDropPct: 50 }),
    ).toEqual([]);
  });

  it("hits together with zero_results when everything disappears", () => {
    const hits = evaluateRules([], items(20), {
      zeroResults: true,
      resultCountDropPct: 50,
    });
    expect(hits.map((hit) => hit.rule)).toEqual([
      "zero_results",
      "result_count_drop",
    ]);
    expect(hits[1].detail).toBe("结果数从 20 降至 0（降幅 100%，阈值 50%）");
  });
});

// ---------------------------------------------------------------------------
// category_concentration
// ---------------------------------------------------------------------------

describe("category_concentration", () => {
  it("is off when categoryConcentrationPct is undefined", () => {
    const current = [...items(3, "手机"), item("x", "配件")];
    expect(evaluateRules(current, null, {})).toEqual([]);
  });

  it("is skipped when fewer than 3 items have a category", () => {
    // 2/2 are the same category, but the sample is too small to judge.
    const current = [item("a", "手机"), item("b", "手机")];
    expect(
      evaluateRules(current, null, { categoryConcentrationPct: 50 }),
    ).toEqual([]);
  });

  it("is skipped when every item lacks a category", () => {
    expect(
      evaluateRules(items(10, null), null, { categoryConcentrationPct: 50 }),
    ).toEqual([]);
  });

  it("hits at the exact threshold with concrete numbers", () => {
    const current = [...items(3, "手机"), item("other", "配件")];
    const hits = evaluateRules(current, null, {
      categoryConcentrationPct: 75,
    });
    expect(hits).toEqual([
      {
        rule: "category_concentration",
        detail: "类目「手机」占比 75%（3/4，阈值 75%）",
      },
    ]);
  });

  it("does not hit below the threshold", () => {
    const current = [...items(2, "手机"), item("b", "配件"), item("c", "耳机")];
    expect(
      evaluateRules(current, null, { categoryConcentrationPct: 70 }),
    ).toEqual([]);
  });

  it("compares the unrounded share against the threshold", () => {
    // 2/3 = 66.67%: below 67 (must not round up into a hit), at/above 66.
    const current = [...items(2, "手机"), item("b", "配件")];
    expect(
      evaluateRules(current, null, { categoryConcentrationPct: 67 }),
    ).toEqual([]);
    expect(
      evaluateRules(current, null, { categoryConcentrationPct: 66 }).map(
        (hit) => hit.rule,
      ),
    ).toEqual(["category_concentration"]);
  });

  it("ignores items without a category in the denominator", () => {
    const current = [
      ...items(3, "手机"),
      item("b", "配件"),
      item("null-1"),
      item("null-2"),
    ];
    const hits = evaluateRules(current, null, {
      categoryConcentrationPct: 75,
    });
    expect(hits).toEqual([
      {
        rule: "category_concentration",
        detail: "类目「手机」占比 75%（3/4，阈值 75%）",
      },
    ]);
  });

  it("reports drop and concentration together in a stable order", () => {
    const current = [
      ...items(3, "手机"),
      item("b", "配件"),
      item("c", "耳机"),
    ];
    const hits = evaluateRules(current, items(20), {
      resultCountDropPct: 50,
      categoryConcentrationPct: 60,
    });
    expect(hits.map((hit) => hit.rule)).toEqual([
      "result_count_drop",
      "category_concentration",
    ]);
  });
});
