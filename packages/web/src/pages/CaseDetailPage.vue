<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { apiAction } from "../api/actions";
import { ApiError } from "../api/client";
import type {
  AttributionCategory,
  AttributionDto,
  AttributionRunSummary,
  AttributionStatus,
  LatestRegressionRun,
  RegressionQjStatus,
  RegressionRunDto,
  RegressionRunStatus,
  RegressionVerdictMethod,
} from "../api/types";
import { useAuthStore } from "../stores/auth";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiDiff from "../ui/UiDiff.vue";
import UiInput from "../ui/UiInput.vue";
import UiTable from "../ui/UiTable.vue";
import UiTimeline from "../ui/UiTimeline.vue";

type CaseStatus =
  | "new"
  | "triaged"
  | "attributed"
  | "fixing"
  | "pending_regression"
  | "closed"
  | "reopened";
type CaseSource = "manual" | "webhook" | "patrol";
type CaseSeverity = "low" | "medium" | "high" | "critical";
type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

/**
 * Mirrors packages/worker/src/domain/case-machine.ts. The backend state machine
 * is authoritative: this map only decides which buttons to render, and the
 * worker rejects illegal moves with 409 invalid_transition.
 */
const TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  new: ["triaged"],
  triaged: ["attributed"],
  attributed: ["fixing", "triaged"],
  fixing: ["pending_regression"],
  pending_regression: ["closed", "fixing"],
  closed: ["reopened"],
  reopened: ["triaged"],
};

const ATTRIBUTION_CATEGORIES = [
  "分词",
  "同义词",
  "召回",
  "排序",
  "数据",
  "前端",
  "其他",
] as const satisfies readonly AttributionCategory[];

interface CaseEvent {
  id: string;
  caseId: string;
  actorType: "user" | "token" | "system";
  actorId: string | null;
  kind: "transition" | "attribution" | "evidence" | "snapshot" | "note";
  fromStatus: CaseStatus | null;
  toStatus: CaseStatus | null;
  payload: unknown;
  createdAt: string;
}

interface CaseDetail {
  id: string;
  query: string;
  title: string | null;
  description: string | null;
  source: CaseSource;
  status: CaseStatus;
  severity: CaseSeverity;
  assigneeId: string | null;
  currentAttributionId: string | null;
  recurrenceCount: number;
  createdAt: string;
  updatedAt: string;
  events?: CaseEvent[];
  currentAttribution?: AttributionDto;
  pendingAttribution?: AttributionDto;
  latestAttributionRun?: AttributionRunSummary;
  latestRegressionRun?: LatestRegressionRun;
}

interface DiffSummary {
  added: string[];
  removed: string[];
  rankChanged: Array<{ item_id: string; from: number; to: number }>;
  total: { before: number; after: number };
}

interface Snapshot {
  id: string;
  tenantId: string;
  caseId: string | null;
  connectorId: string;
  query: string;
  items: unknown[];
  rawJson: string | null;
  truncated: boolean;
  diffSummary: DiffSummary | null;
  trigger: "manual" | "enrichment" | "patrol" | "regression";
  createdAt: string;
}

interface SnapshotListOutput {
  rows: Snapshot[];
  nextCursor?: string;
}

interface Connector {
  id: string;
  name: string;
  type: "generic" | "elasticsearch" | "solr";
}

interface TimelineEntry {
  id: string;
  kind: string;
  title: string;
  detail?: string | null;
  meta?: string | null;
  tone?: Tone;
}

type SnapshotRow = Record<string, unknown> & {
  id: string;
  createdAt: string;
  connector: string;
  trigger: string;
  items: string;
  diff: string;
};

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const canMutate = computed(
  () => auth.role === "tenant_admin" || auth.role === "member",
);

const caseId = computed(() => String(route.params.id ?? ""));

const loading = ref(false);
const errorKey = ref<string | null>(null);
const actionErrorKey = ref<string | null>(null);
const noticeKey = ref<string | null>(null);
const noticeTone = ref<"success" | "warning">("success");
const busy = ref<string | null>(null);
const caseData = ref<CaseDetail | null>(null);

const attributions = ref<AttributionDto[]>([]);
const attributionsLoading = ref(false);
const attributionsErrorKey = ref<string | null>(null);

const regressionRuns = ref<RegressionRunDto[]>([]);
const regressionLoading = ref(false);
const regressionErrorKey = ref<string | null>(null);

const rejectOpen = ref(false);
const rejectReason = ref("");
const rejectSubmitting = ref(false);
const rejectErrorKey = ref<string | null>(null);

const connectors = ref<Connector[]>([]);
const connectorsErrorKey = ref<string | null>(null);
const snapshots = ref<Snapshot[]>([]);
const snapshotsLoading = ref(false);
const snapshotsErrorKey = ref<string | null>(null);
const expandedSnapshotId = ref<string | null>(null);

const captureForm = reactive({
  connectorId: "",
  query: "",
});

const attributionForm = reactive({
  category: ATTRIBUTION_CATEGORIES[0] as AttributionCategory,
  hypothesis: "",
  confidence: "",
});

const KNOWN_ERRORS = new Set([
  "forbidden",
  "not_found",
  "invalid_params",
  "no_pending_attribution",
  "invalid_transition",
  "invalid_state",
  "encryption_not_configured",
  "fetch_failed",
  "http_error",
  "invalid_json",
  "mapping_error",
  "invalid_config",
  "invalid_connector_config",
  "llm_not_configured",
  "llm_call_failed",
  "llm_bad_response",
]);

// One-shot notices handed over by the report page via ?notice=<code>.
const ROUTE_NOTICES: Record<string, string> = {
  enrichment_pending: "page.report.notices.enrichmentPending",
  deduped: "page.report.notices.deduped",
};

const statusTone: Record<CaseStatus, Tone> = {
  new: "accent",
  triaged: "warning",
  attributed: "warning",
  fixing: "accent",
  pending_regression: "warning",
  closed: "success",
  reopened: "danger",
};

const severityTone: Record<CaseSeverity, "neutral" | "accent" | "warning" | "danger"> = {
  low: "neutral",
  medium: "accent",
  high: "warning",
  critical: "danger",
};

const transitionTargets = computed<CaseStatus[]>(() => {
  const status = caseData.value?.status;
  return status === undefined ? [] : TRANSITIONS[status];
});

const currentAttribution = computed(
  () => caseData.value?.currentAttribution ?? null,
);
const pendingAttribution = computed(
  () => caseData.value?.pendingAttribution ?? null,
);
const isTriaged = computed(() => caseData.value?.status === "triaged");

// confirm_attribution is only legal from triaged, and it always acts on the
// latest proposed attribution. Reject on attributed acts on the pinned one.
const canConfirmAttribution = computed(
  () => canMutate.value && isTriaged.value && pendingAttribution.value !== null,
);
const canRejectCurrentAttribution = computed(
  () =>
    canMutate.value &&
    caseData.value?.status === "attributed" &&
    currentAttribution.value !== null,
);
const canRunAttribution = computed(
  () => canMutate.value && isTriaged.value,
);

interface RegressionVerdictHit {
  rule: string;
  detail: string;
}

const latestRegressionRun = computed(
  () => caseData.value?.latestRegressionRun ?? null,
);
const latestRegressionDetail = computed(
  () => regressionRuns.value[0] ?? null,
);
const isPendingRegression = computed(
  () => caseData.value?.status === "pending_regression",
);
const canRunRegression = computed(
  () => canMutate.value && isPendingRegression.value,
);

const regressionStatusTone: Record<RegressionRunStatus, Tone> = {
  running: "accent",
  passed: "success",
  failed: "danger",
  error: "danger",
};

const regressionVerdict = computed<Record<string, unknown>>(() =>
  asRecord(latestRegressionDetail.value?.verdict),
);

const regressionHits = computed<RegressionVerdictHit[]>(() => {
  const hits = regressionVerdict.value.hits;
  if (!Array.isArray(hits)) return [];
  return hits.flatMap((hit) => {
    const record = asRecord(hit);
    return typeof record.rule === "string"
      ? [
          {
            rule: record.rule,
            detail: typeof record.detail === "string" ? record.detail : "",
          },
        ]
      : [];
  });
});

const regressionLlmAverage = computed<number | null>(() => {
  const llm = asRecord(regressionVerdict.value.llm);
  return typeof llm.average === "number" ? llm.average : null;
});

const regressionLlmThreshold = computed<number | null>(() => {
  const llm = asRecord(regressionVerdict.value.llm);
  return typeof llm.threshold === "number" ? llm.threshold : null;
});

const regressionDegradedReason = computed<string | null>(() => {
  if (regressionVerdict.value.degraded !== true) return null;
  const reason = regressionVerdict.value.degradedReason;
  return typeof reason === "string" ? reason : "";
});

const regressionConfigDrift = computed(
  () => regressionVerdict.value.configDrift === true,
);

const regressionReasoning = computed<string | null>(() => {
  const reasoning = regressionVerdict.value.reasoning;
  return typeof reasoning === "string" && reasoning.trim() !== ""
    ? reasoning
    : null;
});

const regressionConfidence = computed<number | null>(() => {
  const confidence = regressionVerdict.value.confidence;
  return typeof confidence === "number" ? confidence : null;
});

const regressionSummaryText = computed<string>(() => {
  const run = latestRegressionRun.value;
  if (run === null) return "";
  if (run.status === "running") {
    return t("page.caseDetail.regression.summary.running");
  }
  if (run.status === "error") {
    return t("page.caseDetail.regression.summary.error", {
      reason: regressionReasonLabel(run.reason),
    });
  }
  return t(`page.caseDetail.regression.summary.${run.status}`);
});

function regressionReasonLabel(reason: string | null): string {
  const known = new Set([
    "case_moved",
    "no_connector",
    "no_baseline",
    "capture_failed",
    "llm_not_configured",
    "llm_call_failed",
    "llm_bad_response",
    "internal",
    "timeout",
    "not_configured",
    "queue_missing",
    "missing_config",
    "unjudgeable_rules",
    "no_candidate_items",
  ]);
  return reason !== null && known.has(reason)
    ? t(`page.caseDetail.regression.reasons.${reason}`)
    : t("page.caseDetail.regression.reasons.generic");
}

function regressionMethodLabel(method: RegressionVerdictMethod | null): string {
  return method === null
    ? ""
    : t(`page.caseDetail.regression.methods.${method}`);
}

function regressionRuleLabel(rule: string): string {
  const known = new Set([
    "zero_results",
    "result_count_drop",
    "category_concentration",
    "llm_low_relevance",
  ]);
  return known.has(rule)
    ? t(`page.caseDetail.regression.rules.${rule}`)
    : rule;
}

function qjMetricValue(
  group: "ndcg" | "precision" | "mrr",
  k: number,
): string {
  const metrics = asRecord(latestRegressionDetail.value?.qjMetrics);
  const overall = asRecord(metrics.overall);
  const grouped = asRecord(overall[group]);
  const value = grouped[String(k)];
  return typeof value === "number" ? value.toFixed(3) : "—";
}

const qjStatusTone: Record<RegressionQjStatus, Tone> = {
  pending: "warning",
  failed: "danger",
  done: "success",
};

function qjTone(status: RegressionQjStatus | null): Tone {
  return status === null ? "neutral" : qjStatusTone[status];
}

const RUN_ERROR_KEYS = new Set([
  "llm_not_configured",
  "llm_call_failed",
  "llm_bad_response",
]);

const latestRunFailed = computed(
  () => caseData.value?.latestAttributionRun?.status === "failed",
);

const runFailureKey = computed(() => {
  const code = caseData.value?.latestAttributionRun?.llmError;
  return code !== null && code !== undefined && RUN_ERROR_KEYS.has(code)
    ? `page.caseDetail.attribution.runErrors.${code}`
    : "page.caseDetail.attribution.runErrors.generic";
});

/**
 * Rejection reasons live on the timeline event, not on the attribution row.
 * Fold them into a lookup so the history fold can show why a proposal failed.
 */
const rejectionReasons = computed<Map<string, string>>(() => {
  const reasons = new Map<string, string>();
  for (const event of caseData.value?.events ?? []) {
    if (event.kind !== "attribution") continue;
    const payload = asRecord(event.payload);
    if (
      typeof payload.attributionId === "string" &&
      typeof payload.reason === "string" &&
      payload.reason !== ""
    ) {
      reasons.set(payload.attributionId, payload.reason);
    }
  }
  return reasons;
});

const attributionStatusTone: Record<AttributionStatus, Tone> = {
  proposed: "warning",
  confirmed: "success",
  rejected: "danger",
};

function rejectionReasonFor(attributionId: string): string {
  return rejectionReasons.value.get(attributionId) ?? "";
}

const timeline = computed<TimelineEntry[]>(() =>
  (caseData.value?.events ?? []).map((event) => {
    const payload = asRecord(event.payload);
    const meta = `${formatDate(event.createdAt)} · ${t(
      `page.caseDetail.timeline.actors.${event.actorType}`,
    )}`;

    if (event.kind === "transition") {
      const from =
        event.fromStatus === null ? "—" : t(`case.status.${event.fromStatus}`);
      const to =
        event.toStatus === null ? "—" : t(`case.status.${event.toStatus}`);
      return {
        id: event.id,
        kind: t("page.caseDetail.timeline.kinds.transition"),
        title: `${from} → ${to}`,
        meta,
        tone: "accent",
      };
    }

    if (event.kind === "attribution") {
      // Worker event shapes: submit → proposedBy; confirm → confirmedBy;
      // reject → reason. No explicit action field.
      const action =
        typeof payload.confirmedBy === "string"
          ? "confirmed"
          : typeof payload.reason === "string"
            ? "rejected"
            : "submitted";
      const category =
        typeof payload.category === "string" ? payload.category : "";
      const reason =
        typeof payload.reason === "string" ? payload.reason : "";
      let detail: string | null = null;
      let tone: Tone = "warning";

      if (action === "confirmed") {
        tone = "success";
        detail = t("page.caseDetail.timeline.attributionActions.confirmed");
      } else if (action === "rejected") {
        tone = "danger";
        detail =
          reason === ""
            ? t("page.caseDetail.timeline.attributionActions.rejected")
            : t("page.caseDetail.timeline.rejectedWithReason", { reason });
      } else if (typeof payload.hypothesis === "string") {
        detail = payload.hypothesis;
      }

      return {
        id: event.id,
        kind: t("page.caseDetail.timeline.kinds.attribution"),
        title:
          category === ""
            ? t("page.caseDetail.timeline.unknownCategory")
            : t(`attribution.category.${category}`),
        detail,
        meta,
        tone,
      };
    }

    if (
      event.kind === "evidence" &&
      payload.deduped === true &&
      typeof payload.query === "string"
    ) {
      return {
        id: event.id,
        kind: t("page.caseDetail.timeline.kinds.evidence"),
        title: t("page.caseDetail.timeline.deduped", { query: payload.query }),
        meta,
        tone: "neutral",
      };
    }

    const kindKey =
      event.kind === "evidence"
        ? "evidence"
        : event.kind === "snapshot"
          ? "snapshot"
          : "note";
    return {
      id: event.id,
      kind: t(`page.caseDetail.timeline.kinds.${kindKey}`),
      title: t(`page.caseDetail.timeline.kinds.${kindKey}`),
      detail: payloadSummary(event.payload),
      meta,
      tone: "neutral",
    };
  }),
);

const snapshotColumns = computed(() => [
  { key: "createdAt", label: t("page.caseDetail.snapshots.columns.createdAt") },
  { key: "connector", label: t("page.caseDetail.snapshots.columns.connector") },
  { key: "trigger", label: t("page.caseDetail.snapshots.columns.trigger") },
  { key: "items", label: t("page.caseDetail.snapshots.columns.items") },
  { key: "diff", label: t("page.caseDetail.snapshots.columns.diff") },
  { key: "actions", label: t("page.caseDetail.snapshots.columns.actions") },
]);

const snapshotRows = computed<SnapshotRow[]>(() =>
  snapshots.value.map((snapshot) => ({
    id: snapshot.id,
    createdAt: formatDate(snapshot.createdAt),
    connector: connectorName(snapshot.connectorId),
    trigger: t(`page.caseDetail.snapshots.triggers.${snapshot.trigger}`),
    items: String(snapshot.items.length),
    diff: diffLabel(snapshot.diffSummary),
  })),
);

const expandedSnapshot = computed<Snapshot | null>(
  () =>
    snapshots.value.find(
      (snapshot) => snapshot.id === expandedSnapshotId.value,
    ) ?? null,
);

const diffLabels = computed(() => ({
  added: t("page.caseDetail.diff.added"),
  removed: t("page.caseDetail.diff.removed"),
  rankChanged: t("page.caseDetail.diff.rankChanged"),
  first: t("page.caseDetail.diff.first"),
  none: t("page.caseDetail.diff.none"),
}));

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function payloadSummary(payload: unknown): string {
  if (payload === null || payload === undefined) return "";
  if (typeof payload === "string") return payload;
  try {
    const text = JSON.stringify(payload);
    if (text === undefined) return String(payload);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return String(payload);
  }
}

interface EvidenceStep {
  step: string;
  evidence: unknown;
}

/** Agent evidence is {refs, steps}; human evidence is arbitrary JSON. */
function evidenceRefs(evidence: unknown): string[] {
  const record = asRecord(evidence);
  if (!Array.isArray(record.refs)) return [];
  return record.refs.filter((ref): ref is string => typeof ref === "string");
}

function evidenceSteps(evidence: unknown): EvidenceStep[] {
  const record = asRecord(evidence);
  if (!Array.isArray(record.steps)) return [];
  const steps: EvidenceStep[] = [];
  for (const item of record.steps) {
    const entry = asRecord(item);
    if (typeof entry.step === "string") {
      steps.push({ step: entry.step, evidence: entry.evidence });
    }
  }
  return steps;
}

function evidenceText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function hasEvidence(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  return true;
}

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.caseDetail.errors.${error.code}`;
  }
  return "page.caseDetail.errors.generic";
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function categoryLabel(category: string): string {
  return t(`attribution.category.${category}`);
}

function connectorName(connectorId: string): string {
  return (
    connectors.value.find((connector) => connector.id === connectorId)?.name ??
    connectorId
  );
}

function diffLabel(summary: DiffSummary | null): string {
  if (summary === null) return t("page.caseDetail.snapshots.diffSummary.first");
  const changes =
    summary.added.length +
    summary.removed.length +
    summary.rankChanged.length;
  if (changes === 0) {
    return t("page.caseDetail.snapshots.diffSummary.none");
  }
  return t("page.caseDetail.snapshots.diffSummary.changes", {
    added: summary.added.length,
    removed: summary.removed.length,
    rankChanged: summary.rankChanged.length,
  });
}

async function loadDetail(showLoading = true) {
  const id = caseId.value;
  if (id === "") return;

  if (showLoading) loading.value = true;
  errorKey.value = null;
  try {
    const data = await apiAction<CaseDetail>("case.get", { id });
    caseData.value = data;
    // Only prefill; never overwrite a query the user is editing.
    if (captureForm.query.trim() === "") {
      captureForm.query = data.query;
    }
  } catch (error) {
    errorKey.value = errorKeyFor(error);
    // Keep the last successfully loaded detail on screen (and in the action
    // forms); only a first load with no data falls back to the error alert.
  } finally {
    if (showLoading) loading.value = false;
  }
}

async function loadConnectors() {
  connectorsErrorKey.value = null;
  try {
    connectors.value = await apiAction<Connector[]>("connector.list", {});
    if (captureForm.connectorId === "" && connectors.value[0] !== undefined) {
      captureForm.connectorId = connectors.value[0].id;
    }
  } catch (error) {
    connectorsErrorKey.value = errorKeyFor(error);
  }
}

async function loadSnapshots() {
  const id = caseId.value;
  if (id === "") return;

  snapshotsLoading.value = true;
  snapshotsErrorKey.value = null;
  try {
    const page = await apiAction<SnapshotListOutput>("snapshot.list", {
      caseId: id,
    });
    snapshots.value = page.rows;
  } catch (error) {
    snapshotsErrorKey.value = errorKeyFor(error);
    snapshots.value = [];
  } finally {
    snapshotsLoading.value = false;
  }
}

async function loadAttributions() {
  const id = caseId.value;
  if (id === "") return;

  attributionsLoading.value = true;
  attributionsErrorKey.value = null;
  try {
    attributions.value = await apiAction<AttributionDto[]>("attribution.list", {
      caseId: id,
    });
  } catch (error) {
    attributionsErrorKey.value = errorKeyFor(error);
    attributions.value = [];
  } finally {
    attributionsLoading.value = false;
  }
}

async function loadRegressionRuns() {
  const id = caseId.value;
  if (id === "") return;

  regressionLoading.value = true;
  regressionErrorKey.value = null;
  try {
    regressionRuns.value = await apiAction<RegressionRunDto[]>(
      "regression.list",
      { caseId: id },
    );
  } catch (error) {
    regressionErrorKey.value = errorKeyFor(error);
    regressionRuns.value = [];
  } finally {
    regressionLoading.value = false;
  }
}

async function runAction(
  key: string,
  action: string,
  input: Record<string, unknown>,
  notice: string,
  reloadSnapshots = false,
  reloadAttributions = false,
  reloadRegression = false,
): Promise<void> {
  if (busy.value !== null) return;

  busy.value = key;
  actionErrorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction(action, input);
    // confirm/reject responses omit pendingAttribution, so always refetch
    // instead of patching the card from the action output.
    await loadDetail(false);
    if (reloadSnapshots) await loadSnapshots();
    if (reloadAttributions) await loadAttributions();
    if (reloadRegression) await loadRegressionRuns();
    noticeTone.value = "success";
    noticeKey.value = notice;
  } catch (error) {
    actionErrorKey.value = errorKeyFor(error);
  } finally {
    busy.value = null;
  }
}

function transitionTo(to: CaseStatus) {
  if (caseData.value === null) return;
  void runAction(
    `transition:${to}`,
    "case.transition",
    { id: caseData.value.id, to },
    "page.caseDetail.notices.transition",
    false,
    false,
    true,
  );
}

async function submitAttribution() {
  const current = caseData.value;
  if (current === null) return;

  actionErrorKey.value = null;
  const hypothesis = attributionForm.hypothesis.trim();
  if (hypothesis === "") return;

  const input: Record<string, unknown> = {
    caseId: current.id,
    category: attributionForm.category,
    hypothesis,
  };
  const rawConfidence = attributionForm.confidence.trim();
  if (rawConfidence !== "") {
    const confidence = Number(rawConfidence);
    if (
      !Number.isInteger(confidence) ||
      confidence < 0 ||
      confidence > 100
    ) {
      actionErrorKey.value = "page.caseDetail.errors.confidence";
      return;
    }
    input.confidence = confidence;
  }

  await runAction(
    "submit-attribution",
    "case.submitAttribution",
    input,
    "page.caseDetail.notices.attributionSubmitted",
    false,
    true,
  );
  if (actionErrorKey.value === null) {
    attributionForm.hypothesis = "";
    attributionForm.confidence = "";
  }
}

function confirmAttribution() {
  if (!canConfirmAttribution.value || caseData.value === null) return;
  void runAction(
    "confirm-attribution",
    "case.confirmAttribution",
    { caseId: caseData.value.id },
    "page.caseDetail.notices.attributionConfirmed",
    false,
    true,
  );
}

function openReject() {
  if (!canMutate.value) return;
  rejectReason.value = "";
  rejectErrorKey.value = null;
  rejectOpen.value = true;
}

function closeReject() {
  if (rejectSubmitting.value) return;
  rejectOpen.value = false;
}

async function submitReject() {
  const current = caseData.value;
  if (current === null || rejectSubmitting.value) return;

  const reason = rejectReason.value.trim();
  if (reason === "") {
    rejectErrorKey.value = "page.caseDetail.attribution.rejectReasonRequired";
    return;
  }

  rejectSubmitting.value = true;
  rejectErrorKey.value = null;
  actionErrorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction("case.rejectAttribution", {
      caseId: current.id,
      reason,
    });
    rejectOpen.value = false;
    await Promise.all([loadDetail(false), loadAttributions()]);
    noticeTone.value = "success";
    noticeKey.value = "page.caseDetail.notices.attributionRejected";
  } catch (error) {
    rejectErrorKey.value = errorKeyFor(error);
  } finally {
    rejectSubmitting.value = false;
  }
}

async function runAttribution() {
  const current = caseData.value;
  if (current === null || busy.value !== null || !canRunAttribution.value) return;

  busy.value = "run-attribution";
  actionErrorKey.value = null;
  noticeKey.value = null;
  try {
    const result = await apiAction<{ enqueued: boolean }>("attribution.run", {
      caseId: current.id,
    });
    noticeTone.value = result.enqueued ? "success" : "warning";
    noticeKey.value = result.enqueued
      ? "page.caseDetail.notices.attributionRunEnqueued"
      : "page.caseDetail.notices.attributionRunNotEnqueued";
    await Promise.all([loadDetail(false), loadAttributions()]);
  } catch (error) {
    actionErrorKey.value = errorKeyFor(error);
  } finally {
    busy.value = null;
  }
}

async function runRegression() {
  const current = caseData.value;
  if (current === null || busy.value !== null || !canRunRegression.value) return;

  busy.value = "run-regression";
  actionErrorKey.value = null;
  noticeKey.value = null;
  try {
    const result = await apiAction<{ runId: string; enqueued: boolean }>(
      "regression.run",
      { caseId: current.id },
    );
    noticeTone.value = result.enqueued ? "success" : "warning";
    noticeKey.value = result.enqueued
      ? "page.caseDetail.regression.notices.enqueued"
      : "page.caseDetail.regression.notices.notEnqueued";
    await Promise.all([loadDetail(false), loadRegressionRuns()]);
  } catch (error) {
    actionErrorKey.value = errorKeyFor(error);
  } finally {
    busy.value = null;
  }
}

async function captureSnapshot() {
  const current = caseData.value;
  if (current === null) return;

  const connectorId = captureForm.connectorId;
  const query = captureForm.query.trim();
  if (connectorId === "" || query === "") return;

  busy.value = "capture";
  actionErrorKey.value = null;
  noticeKey.value = null;
  try {
    const snapshot = await apiAction<Snapshot>("snapshot.capture", {
      connectorId,
      query,
      caseId: current.id,
    });
    expandedSnapshotId.value = snapshot.id;
    await Promise.all([loadDetail(false), loadSnapshots()]);
    noticeKey.value = "page.caseDetail.notices.snapshotCaptured";
  } catch (error) {
    actionErrorKey.value = errorKeyFor(error);
  } finally {
    busy.value = null;
  }
}

function toggleSnapshot(id: string) {
  expandedSnapshotId.value = expandedSnapshotId.value === id ? null : id;
}

function resetForRoute() {
  caseData.value = null;
  loading.value = false;
  errorKey.value = null;
  actionErrorKey.value = null;
  noticeKey.value = null;
  noticeTone.value = "success";
  busy.value = null;
  attributions.value = [];
  attributionsErrorKey.value = null;
  regressionRuns.value = [];
  regressionErrorKey.value = null;
  rejectOpen.value = false;
  rejectReason.value = "";
  rejectErrorKey.value = null;
  snapshots.value = [];
  snapshotsErrorKey.value = null;
  expandedSnapshotId.value = null;
  captureForm.query = "";
  attributionForm.hypothesis = "";
  attributionForm.confidence = "";
}

async function applyRouteNotice() {
  const notice = route.query.notice;
  if (typeof notice !== "string") return;

  const key = ROUTE_NOTICES[notice];
  if (key !== undefined) {
    noticeKey.value = key;
  }

  // One-shot: strip the flag from the URL so a refresh does not repeat it.
  const query = { ...route.query };
  delete query.notice;
  await router.replace({
    name: "case-detail",
    params: { id: caseId.value },
    query,
  });
}

onMounted(() => {
  void applyRouteNotice();
  void loadDetail();
  void loadConnectors();
  void loadSnapshots();
  void loadAttributions();
  void loadRegressionRuns();
});

watch(caseId, () => {
  resetForRoute();
  void loadDetail();
  void loadSnapshots();
  void loadAttributions();
  void loadRegressionRuns();
});
</script>

<template>
  <section class="case-detail">
    <p class="case-detail__back">
      <RouterLink :to="{ name: 'cases' }">
        {{ t("page.caseDetail.back") }}
      </RouterLink>
    </p>

    <p v-if="loading && caseData === null" class="case-detail__hint">
      {{ t("page.caseDetail.loading") }}
    </p>

    <p v-if="errorKey" class="page-alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <template v-if="caseData">
      <UiCard class="case-detail__hero">
        <div class="case-detail__headline">
          <div>
            <h1 class="case-detail__query">{{ caseData.query }}</h1>
            <p v-if="caseData.title" class="case-detail__title">
              {{ caseData.title }}
            </p>
            <p v-if="caseData.description" class="case-detail__description">
              {{ caseData.description }}
            </p>
          </div>
          <div class="case-detail__badges">
            <UiBadge :tone="statusTone[caseData.status]">
              {{ t(`case.status.${caseData.status}`) }}
            </UiBadge>
            <UiBadge :tone="severityTone[caseData.severity]">
              {{ t(`case.severity.${caseData.severity}`) }}
            </UiBadge>
          </div>
        </div>

        <dl class="case-detail__meta">
          <div>
            <dt>{{ t("page.caseDetail.header.source") }}</dt>
            <dd>{{ t(`case.source.${caseData.source}`) }}</dd>
          </div>
          <div>
            <dt>{{ t("page.caseDetail.header.assignee") }}</dt>
            <dd>
              {{
                caseData.assigneeId ??
                t("page.caseDetail.header.unassigned")
              }}
            </dd>
          </div>
          <div>
            <dt>{{ t("page.caseDetail.header.recurrence") }}</dt>
            <dd>{{ caseData.recurrenceCount }}</dd>
          </div>
          <div>
            <dt>{{ t("page.caseDetail.header.createdAt") }}</dt>
            <dd>{{ formatDate(caseData.createdAt) }}</dd>
          </div>
          <div>
            <dt>{{ t("page.caseDetail.header.updatedAt") }}</dt>
            <dd>{{ formatDate(caseData.updatedAt) }}</dd>
          </div>
        </dl>
      </UiCard>

      <p v-if="actionErrorKey" class="page-alert" role="alert">
        {{ t(actionErrorKey) }}
      </p>
      <p
        v-if="noticeKey"
        class="page-notice"
        :class="{ 'page-notice--warning': noticeTone === 'warning' }"
        role="status"
      >
        {{ t(noticeKey) }}
      </p>

      <p v-if="!canMutate" class="case-detail__hint">
        {{ t("page.caseDetail.readOnlyHint") }}
      </p>

      <UiCard :title="t('page.caseDetail.sections.timeline')">
        <UiTimeline
          :items="timeline"
          :empty-text="t('page.caseDetail.timeline.empty')"
        />
      </UiCard>

      <UiCard :title="t('page.caseDetail.sections.transitions')">
        <p class="case-detail__hint">
          {{ t("page.caseDetail.transitions.hint") }}
        </p>
        <template v-if="canMutate">
          <div
            v-if="transitionTargets.length > 0"
            class="case-detail__transitions"
          >
            <UiButton
              v-for="target in transitionTargets"
              :key="target"
              variant="secondary"
              :disabled="busy !== null"
              @click="transitionTo(target)"
            >
              {{
                busy === `transition:${target}`
                  ? t("page.caseDetail.transitions.pending")
                  : t("page.caseDetail.transitions.button", {
                      status: t(`case.status.${target}`),
                    })
              }}
            </UiButton>
          </div>
          <p v-else class="case-detail__hint">
            {{ t("page.caseDetail.transitions.empty") }}
          </p>
        </template>
      </UiCard>

      <UiCard :title="t('page.caseDetail.sections.attribution')">
        <section class="attribution-block">
          <h3>{{ t("page.caseDetail.attribution.current") }}</h3>
          <template v-if="currentAttribution">
            <div class="attribution-block__head">
              <UiBadge tone="success">
                {{ currentAttribution.category }}
              </UiBadge>
              <span
                v-if="currentAttribution.confidence !== null"
                class="attribution-confidence"
              >
                {{
                  t("page.caseDetail.attribution.confidence", {
                    value: currentAttribution.confidence,
                  })
                }}
              </span>
              <span class="case-detail__hint">
                {{
                  t(
                    `page.caseDetail.attribution.proposedBy.${currentAttribution.proposedBy}`,
                  )
                }}
              </span>
              <span class="case-detail__hint">
                {{ formatDate(currentAttribution.createdAt) }}
              </span>
            </div>
            <p class="attribution-block__hypothesis">
              {{ currentAttribution.hypothesis }}
            </p>
            <details
              v-if="hasEvidence(currentAttribution.evidence)"
              class="attribution-evidence"
            >
              <summary>{{ t("page.caseDetail.attribution.evidence") }}</summary>
              <div
                v-if="evidenceRefs(currentAttribution.evidence).length > 0"
                class="attribution-evidence__refs"
              >
                <UiBadge
                  v-for="(ref, index) in evidenceRefs(currentAttribution.evidence)"
                  :key="`${ref}-${index}`"
                >
                  {{ ref }}
                </UiBadge>
              </div>
              <ol
                v-if="evidenceSteps(currentAttribution.evidence).length > 0"
                class="attribution-evidence__steps"
              >
                <li
                  v-for="(step, index) in evidenceSteps(currentAttribution.evidence)"
                  :key="`${step.step}-${index}`"
                >
                  <strong>{{ step.step }}</strong>
                  <pre>{{ evidenceText(step.evidence) }}</pre>
                </li>
              </ol>
              <pre
                v-if="
                  evidenceRefs(currentAttribution.evidence).length === 0 &&
                  evidenceSteps(currentAttribution.evidence).length === 0
                "
                >{{ evidenceText(currentAttribution.evidence) }}</pre
              >
            </details>
            <div
              v-if="canRejectCurrentAttribution"
              class="attribution-actions"
            >
              <UiButton
                variant="danger"
                :disabled="busy !== null"
                @click="openReject"
              >
                {{ t("page.caseDetail.attribution.reject") }}
              </UiButton>
            </div>
          </template>
          <p v-else class="case-detail__hint">
            {{ t("page.caseDetail.attribution.noCurrent") }}
          </p>
        </section>

        <section class="attribution-block">
          <h3>{{ t("page.caseDetail.attribution.pending") }}</h3>
          <template v-if="pendingAttribution">
            <div class="attribution-block__head">
              <UiBadge tone="warning">
                {{ pendingAttribution.category }}
              </UiBadge>
              <span
                v-if="pendingAttribution.confidence !== null"
                class="attribution-confidence"
              >
                {{
                  t("page.caseDetail.attribution.confidence", {
                    value: pendingAttribution.confidence,
                  })
                }}
              </span>
              <span class="case-detail__hint">
                {{
                  t(
                    `page.caseDetail.attribution.proposedBy.${pendingAttribution.proposedBy}`,
                  )
                }}
              </span>
              <span class="case-detail__hint">
                {{ formatDate(pendingAttribution.createdAt) }}
              </span>
            </div>
            <p class="attribution-block__hypothesis">
              {{ pendingAttribution.hypothesis }}
            </p>
            <details
              v-if="hasEvidence(pendingAttribution.evidence)"
              class="attribution-evidence"
            >
              <summary>{{ t("page.caseDetail.attribution.evidence") }}</summary>
              <div
                v-if="evidenceRefs(pendingAttribution.evidence).length > 0"
                class="attribution-evidence__refs"
              >
                <UiBadge
                  v-for="(ref, index) in evidenceRefs(pendingAttribution.evidence)"
                  :key="`${ref}-${index}`"
                >
                  {{ ref }}
                </UiBadge>
              </div>
              <ol
                v-if="evidenceSteps(pendingAttribution.evidence).length > 0"
                class="attribution-evidence__steps"
              >
                <li
                  v-for="(step, index) in evidenceSteps(pendingAttribution.evidence)"
                  :key="`${step.step}-${index}`"
                >
                  <strong>{{ step.step }}</strong>
                  <pre>{{ evidenceText(step.evidence) }}</pre>
                </li>
              </ol>
              <pre
                v-if="
                  evidenceRefs(pendingAttribution.evidence).length === 0 &&
                  evidenceSteps(pendingAttribution.evidence).length === 0
                "
                >{{ evidenceText(pendingAttribution.evidence) }}</pre
              >
            </details>
            <div v-if="canMutate && isTriaged" class="attribution-actions">
              <UiButton
                variant="secondary"
                :disabled="busy !== null"
                @click="confirmAttribution"
              >
                {{
                  busy === "confirm-attribution"
                    ? t("page.caseDetail.attribution.confirming")
                    : t("page.caseDetail.attribution.confirm")
                }}
              </UiButton>
              <UiButton
                variant="danger"
                :disabled="busy !== null"
                @click="openReject"
              >
                {{ t("page.caseDetail.attribution.reject") }}
              </UiButton>
              <UiButton
                variant="secondary"
                :disabled="busy !== null"
                @click="runAttribution"
              >
                {{
                  busy === "run-attribution"
                    ? t("page.caseDetail.attribution.running")
                    : t("page.caseDetail.attribution.rerun")
                }}
              </UiButton>
            </div>
            <p v-if="canMutate && !isTriaged" class="case-detail__hint">
              {{ t("page.caseDetail.attribution.confirmNeedsTriaged") }}
            </p>
          </template>
          <p v-else class="case-detail__hint">
            {{ t("page.caseDetail.attribution.noPending") }}
          </p>
        </section>

        <p
          v-if="latestRunFailed && !currentAttribution && !pendingAttribution"
          class="page-alert attribution-run-error"
          role="alert"
        >
          {{ t(runFailureKey) }}
        </p>

        <section
          v-if="
            !currentAttribution &&
            !pendingAttribution &&
            (canMutate || latestRunFailed)
          "
          class="attribution-block"
        >
          <h3>{{ t("page.caseDetail.attribution.runTitle") }}</h3>
          <template v-if="canMutate">
            <div v-if="canRunAttribution" class="attribution-actions">
              <UiButton
                variant="secondary"
                :disabled="busy !== null"
                @click="runAttribution"
              >
                {{
                  busy === "run-attribution"
                    ? t("page.caseDetail.attribution.running")
                    : t("page.caseDetail.attribution.run")
                }}
              </UiButton>
            </div>
            <p v-else class="case-detail__hint">
              {{ t("page.caseDetail.attribution.runNeedsTriaged") }}
            </p>
          </template>
        </section>

        <section v-if="canMutate" class="attribution-block">
          <h3>{{ t("page.caseDetail.attribution.submitTitle") }}</h3>
          <form class="attribution-form" @submit.prevent="submitAttribution">
            <div class="field">
              <label for="attribution-category">
                {{ t("page.caseDetail.attribution.category") }}
              </label>
              <select
                id="attribution-category"
                v-model="attributionForm.category"
                class="ui-select"
                :disabled="busy !== null"
              >
                <option
                  v-for="category in ATTRIBUTION_CATEGORIES"
                  :key="category"
                  :value="category"
                >
                  {{ categoryLabel(category) }}
                </option>
              </select>
            </div>
            <div class="field">
              <label for="attribution-hypothesis">
                {{ t("page.caseDetail.attribution.hypothesis") }}
              </label>
              <textarea
                id="attribution-hypothesis"
                v-model="attributionForm.hypothesis"
                class="ui-textarea"
                rows="3"
                :placeholder="
                  t('page.caseDetail.attribution.hypothesisPlaceholder')
                "
                :disabled="busy !== null"
              />
            </div>
            <div class="field">
              <label for="attribution-confidence">
                {{ t("page.caseDetail.attribution.confidenceLabel") }}
              </label>
              <UiInput
                id="attribution-confidence"
                v-model="attributionForm.confidence"
                :placeholder="
                  t('page.caseDetail.attribution.confidencePlaceholder')
                "
                :disabled="busy !== null"
              />
            </div>
            <div>
              <UiButton
                type="submit"
                :disabled="
                  busy !== null || attributionForm.hypothesis.trim() === ''
                "
              >
                {{
                  busy === "submit-attribution"
                    ? t("page.caseDetail.attribution.submitting")
                    : t("page.caseDetail.attribution.submit")
                }}
              </UiButton>
            </div>
          </form>
        </section>

        <details class="attribution-history">
          <summary class="attribution-history__summary">
            {{ t("page.caseDetail.attribution.history") }}
            <span
              v-if="attributions.length > 0"
              class="attribution-history__count"
            >
              {{ attributions.length }}
            </span>
          </summary>
          <p v-if="attributionsErrorKey" class="page-alert" role="alert">
            {{ t(attributionsErrorKey) }}
          </p>
          <p
            v-else-if="attributionsLoading && attributions.length === 0"
            class="case-detail__hint"
          >
            {{ t("page.caseDetail.attribution.historyLoading") }}
          </p>
          <p v-else-if="attributions.length === 0" class="case-detail__hint">
            {{ t("page.caseDetail.attribution.historyEmpty") }}
          </p>
          <ul v-else class="attribution-list">
            <li
              v-for="entry in attributions"
              :key="entry.id"
              class="attribution-list__item"
            >
              <div class="attribution-list__main">
                <div class="attribution-list__head">
                  <UiBadge>{{ entry.category }}</UiBadge>
                  <UiBadge :tone="attributionStatusTone[entry.status]">
                    {{ t(`page.caseDetail.attribution.status.${entry.status}`) }}
                  </UiBadge>
                  <span
                    v-if="entry.confidence !== null"
                    class="case-detail__hint"
                  >
                    {{
                      t("page.caseDetail.attribution.confidence", {
                        value: entry.confidence,
                      })
                    }}
                  </span>
                  <span class="case-detail__hint">
                    {{
                      t(
                        `page.caseDetail.attribution.proposedBy.${entry.proposedBy}`,
                      )
                    }}
                  </span>
                  <span class="case-detail__hint">
                    {{ formatDate(entry.createdAt) }}
                  </span>
                </div>
                <p class="attribution-list__hypothesis">
                  {{ entry.hypothesis }}
                </p>
                <p
                  v-if="
                    entry.status === 'rejected' &&
                    rejectionReasonFor(entry.id) !== ''
                  "
                  class="attribution-list__reason"
                >
                  {{
                    t("page.caseDetail.attribution.historyRejectedReason", {
                      reason: rejectionReasonFor(entry.id),
                    })
                  }}
                </p>
              </div>
            </li>
          </ul>
        </details>
      </UiCard>

      <UiCard :title="t('page.caseDetail.sections.regression')">
        <p v-if="regressionErrorKey" class="page-alert" role="alert">
          {{ t(regressionErrorKey) }}
        </p>

        <template v-if="latestRegressionRun">
          <div class="regression-head">
            <UiBadge :tone="regressionStatusTone[latestRegressionRun.status]">
              {{
                t(
                  `page.caseDetail.regression.status.${latestRegressionRun.status}`,
                )
              }}
            </UiBadge>
            <span
              v-if="latestRegressionRun.verdictMethod"
              class="case-detail__hint"
            >
              {{ regressionMethodLabel(latestRegressionRun.verdictMethod) }}
            </span>
            <span class="case-detail__hint">
              {{ formatDate(latestRegressionRun.createdAt) }}
            </span>
            <span v-if="regressionLoading" class="case-detail__hint">
              {{ t("page.caseDetail.regression.loading") }}
            </span>
          </div>

          <p class="regression-summary">{{ regressionSummaryText }}</p>

          <div v-if="regressionHits.length > 0" class="regression-verdict">
            <h3>{{ t("page.caseDetail.regression.hits") }}</h3>
            <ul class="regression-hit-list">
              <li v-for="hit in regressionHits" :key="hit.rule">
                <UiBadge tone="danger">
                  {{ regressionRuleLabel(hit.rule) }}
                </UiBadge>
                <span v-if="hit.detail !== ''" class="case-detail__hint">
                  {{ hit.detail }}
                </span>
              </li>
            </ul>
          </div>
          <p
            v-else-if="
              latestRegressionRun.verdictMethod === 'rule_replay' &&
              latestRegressionRun.status === 'passed'
            "
            class="case-detail__hint"
          >
            {{ t("page.caseDetail.regression.noHits") }}
          </p>

          <p v-if="regressionLlmAverage !== null" class="case-detail__hint">
            {{
              t("page.caseDetail.regression.llmAverage", {
                average: regressionLlmAverage.toFixed(2),
                threshold: regressionLlmThreshold ?? "—",
              })
            }}
          </p>
          <p v-if="regressionConfidence !== null" class="case-detail__hint">
            {{
              t("page.caseDetail.regression.confidence", {
                value: regressionConfidence,
              })
            }}
          </p>
          <p v-if="regressionReasoning" class="regression-reasoning">
            <strong>{{ t("page.caseDetail.regression.reasoning") }}：</strong>
            {{ regressionReasoning }}
          </p>
          <p v-if="regressionDegradedReason !== null" class="case-detail__hint">
            {{
              t("page.caseDetail.regression.degraded", {
                reason: regressionReasonLabel(regressionDegradedReason),
              })
            }}
          </p>
          <p v-if="regressionConfigDrift" class="case-detail__hint">
            {{ t("page.caseDetail.regression.configDrift") }}
          </p>

          <div v-if="latestRegressionRun.qjStatus" class="regression-qj">
            <div class="regression-qj__head">
              <h3>{{ t("page.caseDetail.regression.qj.title") }}</h3>
              <UiBadge :tone="qjTone(latestRegressionRun.qjStatus)">
                {{
                  t(
                    `page.caseDetail.regression.qj.status.${latestRegressionRun.qjStatus}`,
                  )
                }}
              </UiBadge>
            </div>
            <p
              v-if="latestRegressionRun.qjStatus === 'pending'"
              class="case-detail__hint"
            >
              {{ t("page.caseDetail.regression.qj.pending") }}
            </p>
            <p
              v-else-if="latestRegressionRun.qjStatus === 'failed'"
              class="case-detail__hint"
            >
              {{ t("page.caseDetail.regression.qj.failed") }}
            </p>
            <dl v-else class="regression-metrics">
              <div>
                <dt>NDCG@5</dt>
                <dd>{{ qjMetricValue("ndcg", 5) }}</dd>
              </div>
              <div>
                <dt>NDCG@10</dt>
                <dd>{{ qjMetricValue("ndcg", 10) }}</dd>
              </div>
              <div>
                <dt>NDCG@20</dt>
                <dd>{{ qjMetricValue("ndcg", 20) }}</dd>
              </div>
              <div>
                <dt>Precision@5</dt>
                <dd>{{ qjMetricValue("precision", 5) }}</dd>
              </div>
              <div>
                <dt>MRR@10</dt>
                <dd>{{ qjMetricValue("mrr", 10) }}</dd>
              </div>
            </dl>
          </div>

          <div v-if="canRunRegression" class="attribution-actions">
            <UiButton
              variant="secondary"
              :disabled="busy !== null"
              @click="runRegression"
            >
              {{
                busy === "run-regression"
                  ? t("page.caseDetail.regression.running")
                  : t("page.caseDetail.regression.rerun")
              }}
            </UiButton>
          </div>
        </template>

        <template v-else>
          <p class="case-detail__hint">
            {{
              isPendingRegression
                ? t("page.caseDetail.regression.emptyPending")
                : t("page.caseDetail.regression.emptyOther")
            }}
          </p>
          <div v-if="canRunRegression" class="attribution-actions">
            <UiButton
              variant="secondary"
              :disabled="busy !== null"
              @click="runRegression"
            >
              {{
                busy === "run-regression"
                  ? t("page.caseDetail.regression.running")
                  : t("page.caseDetail.regression.run")
              }}
            </UiButton>
          </div>
        </template>
      </UiCard>

      <UiCard :title="t('page.caseDetail.sections.snapshots')">
        <template v-if="canMutate">
          <form class="snapshot-capture" @submit.prevent="captureSnapshot">
            <div class="field">
              <label for="snapshot-connector">
                {{ t("page.caseDetail.snapshots.connector") }}
              </label>
              <select
                id="snapshot-connector"
                v-model="captureForm.connectorId"
                class="ui-select"
                :disabled="busy !== null || connectors.length === 0"
              >
                <option value="" disabled>
                  {{ t("page.caseDetail.snapshots.connectorPlaceholder") }}
                </option>
                <option
                  v-for="connector in connectors"
                  :key="connector.id"
                  :value="connector.id"
                >
                  {{ connector.name }} ({{ connector.type }})
                </option>
              </select>
            </div>
            <div class="field">
              <label for="snapshot-query">
                {{ t("page.caseDetail.snapshots.query") }}
              </label>
              <UiInput
                id="snapshot-query"
                v-model="captureForm.query"
                :disabled="busy !== null"
              />
            </div>
            <UiButton
              type="submit"
              :disabled="
                busy !== null ||
                captureForm.connectorId === '' ||
                captureForm.query.trim() === ''
              "
            >
              {{
                busy === "capture"
                  ? t("page.caseDetail.snapshots.capturing")
                  : t("page.caseDetail.snapshots.capture")
              }}
            </UiButton>
          </form>

          <p v-if="connectorsErrorKey" class="case-detail__hint">
            {{ t(connectorsErrorKey) }}
          </p>
          <p v-else-if="connectors.length === 0" class="case-detail__hint">
            {{ t("page.caseDetail.snapshots.noConnectors") }}
          </p>
        </template>

        <p v-if="snapshotsErrorKey" class="page-alert" role="alert">
          {{ t(snapshotsErrorKey) }}
        </p>

        <UiTable
          :columns="snapshotColumns"
          :rows="snapshotRows"
          :empty-text="
            snapshotsLoading
              ? t('page.caseDetail.snapshots.loading')
              : t('page.caseDetail.snapshots.empty')
          "
        >
          <template #cell-actions="{ row }">
            <UiButton variant="ghost" @click="toggleSnapshot(String(row.id))">
              {{
                expandedSnapshotId === row.id
                  ? t("page.caseDetail.snapshots.actions.hideDiff")
                  : t("page.caseDetail.snapshots.actions.viewDiff")
              }}
            </UiButton>
          </template>
        </UiTable>

        <div v-if="expandedSnapshot" class="snapshot-diff">
          <header class="snapshot-diff__header">
            <h3>
              {{
                t("page.caseDetail.snapshots.diffFor", {
                  time: formatDate(expandedSnapshot.createdAt),
                })
              }}
            </h3>
            <UiButton variant="ghost" @click="expandedSnapshotId = null">
              {{ t("page.caseDetail.snapshots.actions.hideDiff") }}
            </UiButton>
          </header>
          <UiDiff
            :summary="expandedSnapshot.diffSummary"
            :labels="diffLabels"
          />
          <p v-if="expandedSnapshot.truncated" class="case-detail__hint">
            {{ t("page.caseDetail.snapshots.rawTruncated") }}
          </p>
        </div>
      </UiCard>
    </template>

    <Teleport to="body">
      <div v-if="rejectOpen" class="modal-backdrop" @click.self="closeReject">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('page.caseDetail.attribution.rejectTitle')"
        >
          <header class="modal__header">
            <h2>{{ t("page.caseDetail.attribution.rejectTitle") }}</h2>
            <UiButton variant="ghost" @click="closeReject">
              {{ t("page.caseDetail.attribution.close") }}
            </UiButton>
          </header>
          <p class="modal__subtitle">
            {{ t("page.caseDetail.attribution.rejectSubtitle") }}
          </p>
          <form class="reject-form" @submit.prevent="submitReject">
            <div class="field">
              <label for="attribution-reject-reason">
                {{ t("page.caseDetail.attribution.rejectReason") }}
              </label>
              <textarea
                id="attribution-reject-reason"
                v-model="rejectReason"
                class="ui-textarea"
                rows="3"
                :placeholder="
                  t('page.caseDetail.attribution.rejectReasonPlaceholder')
                "
                :disabled="rejectSubmitting"
              />
            </div>
            <p v-if="rejectErrorKey" class="page-alert" role="alert">
              {{ t(rejectErrorKey) }}
            </p>
            <footer class="modal__footer">
              <UiButton
                variant="secondary"
                :disabled="rejectSubmitting"
                @click="closeReject"
              >
                {{ t("page.caseDetail.attribution.cancel") }}
              </UiButton>
              <UiButton
                type="submit"
                variant="danger"
                :disabled="rejectSubmitting || rejectReason.trim() === ''"
              >
                {{
                  rejectSubmitting
                    ? t("page.caseDetail.attribution.rejecting")
                    : t("page.caseDetail.attribution.rejectSubmit")
                }}
              </UiButton>
            </footer>
          </form>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.case-detail {
  display: grid;
  gap: 1rem;
}

.case-detail__back {
  margin: 0;
  font-size: 0.9rem;
}

.case-detail__back a {
  color: var(--fg-muted);
  text-decoration: none;
}

.case-detail__back a:hover {
  color: var(--fg);
  text-decoration: underline;
}

.case-detail__hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
  line-height: 1.5;
}

.page-alert {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  color: var(--danger);
  font-size: 0.85rem;
  line-height: 1.4;
}

.page-notice {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  color: var(--fg);
  font-size: 0.85rem;
  line-height: 1.4;
}

.page-notice--warning {
  border-color: var(--warning);
  color: var(--warning);
}

.case-detail__headline {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.case-detail__query {
  margin: 0;
  font-size: 1.3rem;
  line-height: 1.3;
}

.case-detail__title {
  margin: 0.35rem 0 0;
  font-weight: 600;
}

.case-detail__description {
  margin: 0.35rem 0 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
  white-space: pre-wrap;
}

.case-detail__badges {
  display: flex;
  gap: 0.4rem;
}

.case-detail__meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 0.75rem;
  margin: 1rem 0 0;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
}

.case-detail__meta dt {
  color: var(--fg-muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.case-detail__meta dd {
  margin: 0.2rem 0 0;
  font-size: 0.9rem;
  overflow-wrap: anywhere;
}

.case-detail__transitions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.attribution-block {
  padding-bottom: 1rem;
  border-bottom: 1px solid var(--border);
  margin-bottom: 1rem;
}

.attribution-block:last-child {
  padding-bottom: 0;
  border-bottom: none;
  margin-bottom: 0;
}

.attribution-block h3,
.snapshot-diff__header h3 {
  margin: 0 0 0.6rem;
  font-size: 0.95rem;
}

.attribution-block__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin: 0;
}

.attribution-block__hypothesis,
.attribution-list__hypothesis {
  margin: 0.45rem 0 0;
  font-size: 0.9rem;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.attribution-list {
  display: grid;
  gap: 0.6rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.attribution-list__item {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.7rem 0.8rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
}

.attribution-list__main {
  flex: 1;
  min-width: 200px;
}

.attribution-list__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.attribution-confidence {
  font-size: 0.85rem;
  font-weight: 600;
}

.attribution-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 0.75rem;
}

.attribution-run-error {
  margin-bottom: 1rem;
}

.regression-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.regression-summary {
  margin: 0.6rem 0 0;
  font-size: 0.9rem;
  line-height: 1.55;
}

.regression-verdict {
  margin-top: 0.85rem;
}

.regression-verdict h3,
.regression-qj h3 {
  margin: 0 0 0.45rem;
  font-size: 0.9rem;
}

.regression-hit-list {
  display: grid;
  gap: 0.4rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.regression-hit-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.45rem;
}

.regression-reasoning {
  margin: 0.55rem 0 0;
  font-size: 0.88rem;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.regression-qj {
  margin-top: 1rem;
  padding-top: 0.85rem;
  border-top: 1px solid var(--border);
}

.regression-qj__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.regression-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 0.65rem;
  margin: 0.65rem 0 0;
}

.regression-metrics dt {
  color: var(--fg-muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.regression-metrics dd {
  margin: 0.15rem 0 0;
  font-size: 0.95rem;
  font-variant-numeric: tabular-nums;
}

.attribution-evidence {
  margin-top: 0.6rem;
  font-size: 0.85rem;
}

.attribution-evidence summary {
  cursor: pointer;
  color: var(--fg-muted);
}

.attribution-evidence__refs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.5rem;
}

.attribution-evidence__steps {
  display: grid;
  gap: 0.5rem;
  margin: 0.5rem 0 0;
  padding-left: 1.2rem;
}

.attribution-evidence__steps pre,
.attribution-evidence > pre {
  max-height: 240px;
  margin: 0.3rem 0 0;
  padding: 0.55rem 0.65rem;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg-muted);
  font-size: 0.78rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.attribution-list__reason {
  margin: 0.35rem 0 0;
  color: var(--danger);
  font-size: 0.82rem;
  line-height: 1.5;
}

.attribution-history {
  margin-top: 0.5rem;
}

.attribution-history__summary {
  cursor: pointer;
  color: var(--fg-muted);
  font-size: 0.9rem;
  font-weight: 600;
}

.attribution-history[open] .attribution-history__summary {
  margin-bottom: 0.75rem;
}

.attribution-history__count {
  margin-left: 0.35rem;
  color: var(--fg-muted);
  font-size: 0.78rem;
  font-weight: 400;
}

.attribution-history .attribution-list {
  margin-top: 0.75rem;
}

.attribution-form,
.snapshot-capture {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.75rem;
}

.attribution-form .field {
  flex: 1;
  min-width: 180px;
}

.attribution-form .field:nth-child(2) {
  flex-basis: 100%;
}

.attribution-form > div:last-child {
  flex-basis: 100%;
}

.snapshot-capture {
  margin-bottom: 1rem;
}

.snapshot-capture .field {
  flex: 1;
  min-width: 180px;
}

.field {
  display: grid;
  gap: 0.35rem;
}

.field label {
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.ui-select,
.ui-textarea {
  width: 100%;
  min-height: 2.25rem;
  padding: 0 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg);
  font: inherit;
}

.ui-textarea {
  padding: 0.55rem 0.7rem;
  resize: vertical;
}

.ui-select:focus-visible,
.ui-textarea:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  border-color: var(--accent);
}

.ui-select:disabled,
.ui-textarea:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.snapshot-diff {
  margin-top: 1rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
}

.snapshot-diff__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.snapshot-diff__header h3 {
  margin: 0;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: rgb(0 0 0 / 60%);
}

.modal {
  width: min(440px, 100%);
  padding: 1.25rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  box-shadow: 0 18px 50px rgb(0 0 0 / 45%);
}

.modal__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.modal__header h2 {
  margin: 0;
  font-size: 1.1rem;
}

.modal__subtitle {
  margin: 0.5rem 0 1rem;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

.modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
}

.reject-form {
  display: grid;
  gap: 0.9rem;
}
</style>
