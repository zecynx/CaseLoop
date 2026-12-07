import type { NormalizedItem } from "../connector/rest";
import {
  evaluateRules,
  type PatrolRuleConfig,
  type RuleHit,
} from "./patrol-rules";

export const DEFAULT_LLM_THRESHOLD = 2;
export const DEFAULT_SAMPLE_SIZE = 10;

/** Rule configuration frozen onto a patrol hit at detection time. */
export interface FrozenRuleConfig {
  ruleConfig: PatrolRuleConfig;
  llmThreshold: number;
  sampleSize: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseRuleConfig(value: unknown): PatrolRuleConfig | null {
  if (!isRecord(value)) return null;

  const config: PatrolRuleConfig = {};

  if (value.zeroResults !== undefined) {
    if (typeof value.zeroResults !== "boolean") return null;
    config.zeroResults = value.zeroResults;
  }
  if (value.resultCountDropPct !== undefined) {
    if (!Number.isFinite(value.resultCountDropPct)) return null;
    config.resultCountDropPct = value.resultCountDropPct as number;
  }
  if (value.categoryConcentrationPct !== undefined) {
    if (!Number.isFinite(value.categoryConcentrationPct)) return null;
    config.categoryConcentrationPct = value.categoryConcentrationPct as number;
  }

  return config;
}

/** Lenient parser for the task's *current* config (drift fallback). */
export function parseTaskRuleConfig(raw: string | null): PatrolRuleConfig {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    return parseRuleConfig(parsed) ?? {};
  } catch {
    return {};
  }
}

/**
 * Decode the frozen `patrol_hits.rule_config` payload. A missing or corrupt
 * payload returns null so the caller can fall back to the task's current
 * config (and flag the drift); it never invents a config from partial data.
 */
export function parseFrozenRuleConfig(
  raw: string | null,
): FrozenRuleConfig | null {
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const ruleConfig = parseRuleConfig(parsed.ruleConfig);
  if (ruleConfig === null) return null;

  let llmThreshold = DEFAULT_LLM_THRESHOLD;
  if (parsed.llmThreshold !== undefined) {
    if (!Number.isFinite(parsed.llmThreshold)) return null;
    llmThreshold = parsed.llmThreshold as number;
  }

  let sampleSize = DEFAULT_SAMPLE_SIZE;
  if (parsed.sampleSize !== undefined) {
    if (!Number.isFinite(parsed.sampleSize)) return null;
    sampleSize = parsed.sampleSize as number;
  }

  return { ruleConfig, llmThreshold, sampleSize };
}

/**
 * Replay the deterministic patrol rules against a candidate snapshot and the
 * snapshot that produced the hit. `llm_low_relevance` is intentionally not
 * handled here: it needs the configured provider and is re-judged by the
 * regression consumer. `baseline === null` follows `evaluateRules`' first-run
 * semantics (count-drop skipped, zero-results still applies).
 */
export function replayPatrolRules(input: {
  candidate: NormalizedItem[];
  baseline: NormalizedItem[] | null;
  rules: string[];
  config: PatrolRuleConfig;
}): RuleHit[] {
  const requested = new Set(input.rules);
  return evaluateRules(input.candidate, input.baseline, input.config).filter(
    (hit) => requested.has(hit.rule),
  );
}
