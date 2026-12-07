import type { NormalizedItem } from "../connector/rest";

export interface DiffSummary {
  added: string[];
  removed: string[];
  rankChanged: Array<{ item_id: string; from: number; to: number }>;
  total: { before: number; after: number };
}

/**
 * Compares two normalized result sets. `prev === null` means there is no
 * previous snapshot in the group, so the first snapshot has no diff.
 *
 * Item identity is `item_id` (first-occurrence dedupe happens in fetchSearch,
 * so ids are unique within a result set). `added` follows the next order and
 * `removed` follows the previous order, keeping the output deterministic.
 */
export function computeDiff(
  prev: NormalizedItem[] | null,
  next: NormalizedItem[],
): DiffSummary | null {
  if (prev === null) return null;

  const prevRanks = new Map(prev.map((item) => [item.item_id, item.rank]));
  const nextRanks = new Map(next.map((item) => [item.item_id, item.rank]));

  const added = next
    .filter((item) => !prevRanks.has(item.item_id))
    .map((item) => item.item_id);
  const removed = prev
    .filter((item) => !nextRanks.has(item.item_id))
    .map((item) => item.item_id);
  const rankChanged: DiffSummary["rankChanged"] = [];
  for (const item of next) {
    const from = prevRanks.get(item.item_id);
    if (from !== undefined && from !== item.rank) {
      rankChanged.push({ item_id: item.item_id, from, to: item.rank });
    }
  }

  return {
    added,
    removed,
    rankChanged,
    total: { before: prev.length, after: next.length },
  };
}

/**
 * Caps a raw response at `cap` UTF-8 bytes (the stored column limit in the
 * spec is expressed in bytes). When the cut would split a multi-byte
 * character, the cut moves back to the character boundary so the stored text
 * stays valid UTF-8. ASCII input truncates at exactly `cap` characters.
 */
export function truncateRaw(
  raw: string,
  cap: number,
): { text: string; truncated: boolean } {
  const limit = Math.max(0, Math.floor(cap));
  const bytes = new TextEncoder().encode(raw);
  if (bytes.length <= limit) {
    return { text: raw, truncated: false };
  }

  let end = Math.min(limit, bytes.length);
  // UTF-8 continuation bytes are 10xxxxxx; walk back to the start of the
  // character that the cap would otherwise split.
  while (end > 0 && (bytes[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return {
    text: new TextDecoder().decode(bytes.subarray(0, end)),
    truncated: true,
  };
}
