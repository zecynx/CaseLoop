<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRoute, useRouter } from "vue-router";
import { apiAction } from "../api/actions";
import { ApiError } from "../api/client";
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
type AttributionCategory =
  | "分词"
  | "同义词"
  | "召回"
  | "排序"
  | "数据"
  | "前端"
  | "其他";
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

// Mirrors the worker: new/triaged/reopened accept a new proposal.
const SUBMITTABLE_STATUSES: readonly CaseStatus[] = [
  "new",
  "triaged",
  "reopened",
];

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

interface Attribution {
  id: string;
  caseId: string;
  category: AttributionCategory;
  hypothesis: string;
  confidence: number | null;
  evidence: unknown;
  status: "proposed" | "confirmed" | "rejected";
  proposedBy: "human" | "agent";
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
  currentAttribution?: Attribution;
}

interface Proposal {
  id: string;
  category: string;
  hypothesis: string;
  status: "proposed" | "confirmed" | "rejected";
  createdAt: string;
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

const caseId = computed(() => String(route.params.id ?? ""));

const loading = ref(false);
const errorKey = ref<string | null>(null);
const actionErrorKey = ref<string | null>(null);
const noticeKey = ref<string | null>(null);
const busy = ref<string | null>(null);
const caseData = ref<CaseDetail | null>(null);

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
  "invalid_transition",
  "invalid_state",
  "encryption_not_configured",
  "fetch_failed",
  "http_error",
  "invalid_json",
  "mapping_error",
  "invalid_config",
  "invalid_connector_config",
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

const canSubmitAttribution = computed(
  () =>
    caseData.value !== null &&
    SUBMITTABLE_STATUSES.includes(caseData.value.status),
);

// confirm_attribution is only legal from triaged (new/reopened must be triaged
// first). The worker still validates; this only guides the UI.
const canConfirmAttribution = computed(
  () => caseData.value?.status === "triaged",
);

/**
 * case.get does not return the full attribution list. The timeline's
 * attribution events carry every proposal (attributionId/category/hypothesis)
 * plus confirm/reject markers, so we fold them back into proposals here.
 */
const proposals = computed<Proposal[]>(() => {
  const byId = new Map<string, Proposal>();
  for (const event of caseData.value?.events ?? []) {
    if (event.kind !== "attribution") continue;
    const payload = asRecord(event.payload);
    if (typeof payload.attributionId !== "string") continue;

    const existing = byId.get(payload.attributionId);
    const category =
      typeof payload.category === "string"
        ? payload.category
        : (existing?.category ?? "");
    const hypothesis =
      typeof payload.hypothesis === "string"
        ? payload.hypothesis
        : (existing?.hypothesis ?? "");
    const status: Proposal["status"] =
      payload.action === "confirmed"
        ? "confirmed"
        : payload.action === "rejected"
          ? "rejected"
          : "proposed";

    byId.set(payload.attributionId, {
      id: payload.attributionId,
      category,
      hypothesis,
      status,
      createdAt: existing?.createdAt ?? event.createdAt,
    });
  }
  return Array.from(byId.values()).reverse();
});

const proposedAttributions = computed(() =>
  proposals.value.filter((proposal) => proposal.status === "proposed"),
);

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
      const action =
        typeof payload.action === "string" ? payload.action : "submitted";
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

async function runAction(
  key: string,
  action: string,
  input: Record<string, unknown>,
  notice: string,
  reloadSnapshots = false,
): Promise<void> {
  if (busy.value !== null) return;

  busy.value = key;
  actionErrorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction(action, input);
    await loadDetail(false);
    if (reloadSnapshots) await loadSnapshots();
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
  );
  if (actionErrorKey.value === null) {
    attributionForm.hypothesis = "";
    attributionForm.confidence = "";
  }
}

function confirmProposal(proposal: Proposal) {
  if (caseData.value === null) return;
  void runAction(
    `confirm:${proposal.id}`,
    "case.confirmAttribution",
    { caseId: caseData.value.id, attributionId: proposal.id },
    "page.caseDetail.notices.attributionConfirmed",
  );
}

function rejectProposal(proposal: Proposal) {
  if (caseData.value === null) return;
  void runAction(
    `reject:${proposal.id}`,
    "case.rejectAttribution",
    { caseId: caseData.value.id, attributionId: proposal.id },
    "page.caseDetail.notices.attributionRejected",
  );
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
  busy.value = null;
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
});

watch(caseId, () => {
  resetForRoute();
  void loadDetail();
  void loadSnapshots();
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
      <p v-if="noticeKey" class="page-notice" role="status">
        {{ t(noticeKey) }}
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
      </UiCard>

      <UiCard :title="t('page.caseDetail.sections.attribution')">
        <section class="attribution-block">
          <h3>{{ t("page.caseDetail.attribution.current") }}</h3>
          <template v-if="caseData.currentAttribution">
            <p class="attribution-block__head">
              <UiBadge tone="success">
                {{ categoryLabel(caseData.currentAttribution.category) }}
              </UiBadge>
              <span
                v-if="caseData.currentAttribution.confidence !== null"
                class="case-detail__hint"
              >
                {{
                  t("page.caseDetail.attribution.confidence", {
                    value: caseData.currentAttribution.confidence,
                  })
                }}
              </span>
            </p>
            <p class="attribution-block__hypothesis">
              {{ caseData.currentAttribution.hypothesis }}
            </p>
          </template>
          <p v-else class="case-detail__hint">
            {{ t("page.caseDetail.attribution.noCurrent") }}
          </p>
        </section>

        <section class="attribution-block">
          <h3>{{ t("page.caseDetail.attribution.proposals") }}</h3>
          <ul
            v-if="proposedAttributions.length > 0"
            class="attribution-list"
          >
            <li
              v-for="proposal in proposedAttributions"
              :key="proposal.id"
              class="attribution-list__item"
            >
              <div class="attribution-list__main">
                <div class="attribution-list__head">
                  <UiBadge>{{ categoryLabel(proposal.category) }}</UiBadge>
                  <span class="case-detail__hint">
                    {{ formatDate(proposal.createdAt) }}
                  </span>
                </div>
                <p class="attribution-list__hypothesis">
                  {{ proposal.hypothesis }}
                </p>
              </div>
              <div class="attribution-list__actions">
                <UiButton
                  variant="secondary"
                  :disabled="busy !== null || !canConfirmAttribution"
                  @click="confirmProposal(proposal)"
                >
                  {{
                    busy === `confirm:${proposal.id}`
                      ? t("page.caseDetail.attribution.confirming")
                      : t("page.caseDetail.attribution.confirm")
                  }}
                </UiButton>
                <UiButton
                  variant="danger"
                  :disabled="busy !== null"
                  @click="rejectProposal(proposal)"
                >
                  {{
                    busy === `reject:${proposal.id}`
                      ? t("page.caseDetail.attribution.rejecting")
                      : t("page.caseDetail.attribution.reject")
                  }}
                </UiButton>
              </div>
            </li>
          </ul>
          <p v-else class="case-detail__hint">
            {{ t("page.caseDetail.attribution.noProposals") }}
          </p>
          <p
            v-if="proposedAttributions.length > 0 && !canConfirmAttribution"
            class="case-detail__hint"
          >
            {{ t("page.caseDetail.attribution.confirmNeedsTriaged") }}
          </p>
        </section>

        <section v-if="canSubmitAttribution" class="attribution-block">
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
        <p v-else class="case-detail__hint">
          {{ t("page.caseDetail.attribution.notSubmittable") }}
        </p>
      </UiCard>

      <UiCard :title="t('page.caseDetail.sections.snapshots')">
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
        <p
          v-else-if="connectors.length === 0"
          class="case-detail__hint"
        >
          {{ t("page.caseDetail.snapshots.noConnectors") }}
        </p>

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

.attribution-list__actions {
  display: flex;
  gap: 0.5rem;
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
</style>
