import { describe, expect, it } from "vitest";
import { summaryTiles } from "./dashboard";

describe("dashboard", () => {
  it("maps summary counts to KPI tiles", () => {
    const tiles = summaryTiles({
      total: 10,
      open: 4,
      closed: 6,
      reopened: 2,
      awaitingAttribution: 1,
      recurrenceTotal: 3,
      byStatus: {} as never,
      bySeverity: {} as never,
      bySource: {} as never,
    });

    expect(tiles.map((tile) => [tile.key, tile.value])).toEqual([
      ["open", 4],
      ["awaitingAttribution", 1],
      ["closed", 6],
      ["recurrenceTotal", 3],
    ]);
  });
});
