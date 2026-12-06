import type { NormalizedItem } from "../connector/rest";

/**
 * Per-task rule switches. An omitted (undefined) numeric rule is off; the
 * boolean `zeroResults` rule is on unless explicitly set to `false`
 * (per the plan's `config.zeroResults !== false` semantics).
 */
export interface PatrolRuleConfig {
  zeroResults?: boolean;
  resultCountDropPct?: number;
  categoryConcentrationPct?: number;
}

export type PatrolRuleName =
  | "zero_results"
  | "result_count_drop"
  | "category_concentration";

export interface RuleHit {
  rule: PatrolRuleName;
  /** Chinese, human-readable, and always carries the concrete numbers. */
  detail: string;
}

/**
 * A single patrol run evaluates at most this many pooled queries; the rest is
 * reported as `stats.truncated` by the run consumer (Task 7).
 */
export const PATROL_QUERY_CAP = 100;

/** A category rule needs at least this many categorized items to be meaningful. */
const MIN_CATEGORY_SAMPLE = 3;

function pct(part: number, total: number): number {
  return (part / total) * 100;
}

/**
 * Evaluates the three degradation rules over one query's snapshot pair.
 * Pure: the caller supplies both sides (snapshots are capped at 20 items by
 * capture, so a >20 → ≤20 drop is invisible by design — Review Focus 5).
 *
 * `previous === null` means this is the group's first run: the count-drop
 * rule is skipped (Review Focus 2) while zero-results still applies.
 * Hits are returned in a stable order for deterministic case descriptions.
 */
export function evaluateRules(
  current: NormalizedItem[],
  previous: NormalizedItem[] | null,
  config: PatrolRuleConfig,
): RuleHit[] {
  const hits: RuleHit[] = [];

  // --- zero_results -------------------------------------------------------
  if (config.zeroResults !== false && current.length === 0) {
    hits.push({ rule: "zero_results", detail: "结果数为 0" });
  }

  // --- result_count_drop --------------------------------------------------
  const dropPct = config.resultCountDropPct;
  if (dropPct !== undefined && previous !== null && previous.length > 0) {
    const drop = pct(previous.length - current.length, previous.length);
    if (drop >= dropPct) {
      hits.push({
        rule: "result_count_drop",
        detail: `结果数从 ${previous.length} 降至 ${current.length}（降幅 ${Math.round(
          drop,
        )}%，阈值 ${dropPct}%）`,
      });
    }
  }

  // --- category_concentration --------------------------------------------
  const concentrationPct = config.categoryConcentrationPct;
  if (concentrationPct !== undefined) {
    const counts = new Map<string, number>();
    let categorized = 0;
    for (const item of current) {
      if (item.category === null || item.category === "") continue;
      categorized++;
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    }

    if (categorized >= MIN_CATEGORY_SAMPLE) {
      // Ties are broken by first appearance (Map insertion order).
      let topCategory: string | null = null;
      let topCount = 0;
      for (const [category, count] of counts) {
        if (count > topCount) {
          topCategory = category;
          topCount = count;
        }
      }
      if (topCategory !== null) {
        const share = pct(topCount, categorized);
        if (share >= concentrationPct) {
          hits.push({
            rule: "category_concentration",
            detail: `类目「${topCategory}」占比 ${Math.round(
              share,
            )}%（${topCount}/${categorized}，阈值 ${concentrationPct}%）`,
          });
        }
      }
    }
  }

  return hits;
}
