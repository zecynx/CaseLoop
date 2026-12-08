export type CaseStatus =
  | "new"
  | "triaged"
  | "attributed"
  | "fixing"
  | "pending_regression"
  | "closed"
  | "reopened";

export type CaseSeverity = "low" | "medium" | "high" | "critical";

export type CaseSource = "manual" | "webhook" | "patrol";

export interface CaseSummary {
  total: number;
  open: number;
  closed: number;
  reopened: number;
  awaitingAttribution: number;
  recurrenceTotal: number;
  byStatus: Record<CaseStatus, number>;
  bySeverity: Record<CaseSeverity, number>;
  bySource: Record<CaseSource, number>;
}

export interface SummaryTile {
  key: "open" | "awaitingAttribution" | "closed" | "recurrenceTotal";
  labelKey: string;
  value: number;
}

export function summaryTiles(summary: CaseSummary): SummaryTile[] {
  return [
    {
      key: "open",
      labelKey: "page.dashboard.tiles.open",
      value: summary.open,
    },
    {
      key: "awaitingAttribution",
      labelKey: "page.dashboard.tiles.awaitingAttribution",
      value: summary.awaitingAttribution,
    },
    {
      key: "closed",
      labelKey: "page.dashboard.tiles.closed",
      value: summary.closed,
    },
    {
      key: "recurrenceTotal",
      labelKey: "page.dashboard.tiles.recurrenceTotal",
      value: summary.recurrenceTotal,
    },
  ];
}
