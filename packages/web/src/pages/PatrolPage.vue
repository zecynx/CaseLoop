<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink } from "vue-router";
import { apiAction } from "../api/actions";
import { ApiError } from "../api/client";
import { useAuthStore } from "../stores/auth";
import { useDemoStore } from "../stores/demo";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";
import UiTable from "../ui/UiTable.vue";

interface PatrolQuery {
  id: string;
  query: string;
  layer: string;
  createdAt: string;
}

interface RuleConfig {
  zeroResults?: boolean;
  resultCountDropPct?: number;
  categoryConcentrationPct?: number;
}

interface PatrolTask {
  id: string;
  name: string;
  connectorId: string;
  layers: string[];
  intervalMinutes: number;
  enabled: boolean;
  ruleConfig: RuleConfig | null;
  llmJudge: boolean;
  sampleSize: number;
  llmThreshold: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

interface PatrolHit {
  id: string;
  taskId: string;
  query: string;
  rule: string;
  detail: unknown;
  caseId: string | null;
  createdAt: string;
}

interface PatrolRun {
  id: string;
  taskId: string;
  taskName: string | null;
  status: "running" | "completed" | "failed";
  stats: unknown;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

interface PatrolRunListOutput {
  rows: PatrolRun[];
  nextCursor?: string;
}

interface ConnectorOption {
  id: string;
  name: string;
  type: string;
}

interface PatrolTaskRunOutput {
  ok: true;
  enqueued: boolean;
}

const HIT_LIST_LIMIT = 50;

const RULE_LABEL_KEYS: Record<string, string> = {
  zero_results: "page.patrol.rules.zero_results",
  result_count_drop: "page.patrol.rules.result_count_drop",
  category_concentration: "page.patrol.rules.category_concentration",
  llm_low_relevance: "page.patrol.rules.llm_low_relevance",
};

const KNOWN_ERRORS = new Set([
  "forbidden",
  "not_found",
  "invalid_params",
  "trust_requires_human",
  "token_scope_denied",
]);

const { t, locale } = useI18n();
const demo = useDemoStore();
const auth = useAuthStore();

const canMutate = computed(
  () => auth.role === "tenant_admin" || auth.role === "member",
);

const loading = ref(false);
const errorKey = ref<string | null>(null);
const noticeKey = ref<string | null>(null);
const noticeTone = ref<"success" | "warning">("success");

const queries = ref<PatrolQuery[]>([]);
const tasks = ref<PatrolTask[]>([]);
const connectors = ref<ConnectorOption[]>([]);
const hits = ref<PatrolHit[]>([]);
const layerFilter = ref<string | null>(null);

const runs = ref<PatrolRun[]>([]);
const runsNextCursor = ref<string | null>(null);
const runsLoading = ref(false);
const runTaskFilter = ref("");
const runStatusFilter = ref("");
const RUN_PAGE_SIZE = 20;

const queryDraft = reactive({ query: "", layer: "" });
const querySubmitting = ref(false);
const queryFormErrorKey = ref<string | null>(null);
const deletingQueryId = ref<string | null>(null);

const togglingId = ref<string | null>(null);
const runningId = ref<string | null>(null);
const deletingTaskId = ref<string | null>(null);

const formOpen = ref(false);
const editingId = ref<string | null>(null);
const submitting = ref(false);
const formErrorKey = ref<string | null>(null);
const form = reactive({
  name: "",
  connectorId: "",
  layersInput: "",
  intervalMinutes: "60",
  zeroResults: true,
  resultCountDropPct: "",
  categoryConcentrationPct: "",
  llmJudge: false,
  sampleSize: "10",
  llmThreshold: "2",
});

const queryColumns = computed(() => [
  { key: "query", label: t("page.patrol.queries.columns.query") },
  { key: "layer", label: t("page.patrol.queries.columns.layer") },
  { key: "createdAt", label: t("page.patrol.queries.columns.createdAt") },
  { key: "actions", label: t("page.patrol.queries.columns.actions") },
]);

const taskColumns = computed(() => [
  { key: "name", label: t("page.patrol.tasks.columns.name") },
  { key: "connector", label: t("page.patrol.tasks.columns.connector") },
  { key: "layers", label: t("page.patrol.tasks.columns.layers") },
  { key: "interval", label: t("page.patrol.tasks.columns.interval") },
  { key: "enabled", label: t("page.patrol.tasks.columns.enabled") },
  { key: "lastRunAt", label: t("page.patrol.tasks.columns.lastRunAt") },
  { key: "nextRunAt", label: t("page.patrol.tasks.columns.nextRunAt") },
  { key: "actions", label: t("page.patrol.tasks.columns.actions") },
]);

const hitColumns = computed(() => [
  { key: "createdAt", label: t("page.patrol.hits.columns.createdAt") },
  { key: "rule", label: t("page.patrol.hits.columns.rule") },
  { key: "query", label: t("page.patrol.hits.columns.query") },
  { key: "detail", label: t("page.patrol.hits.columns.detail") },
  { key: "case", label: t("page.patrol.hits.columns.case") },
]);

const runColumns = computed(() => [
  { key: "taskName", label: t("page.patrol.runs.columns.task") },
  { key: "status", label: t("page.patrol.runs.columns.status") },
  { key: "startedAt", label: t("page.patrol.runs.columns.startedAt") },
  { key: "finishedAt", label: t("page.patrol.runs.columns.finishedAt") },
  { key: "stats", label: t("page.patrol.runs.columns.stats") },
]);

const layerOptions = computed(() => {
  const layers = new Set(queries.value.map((entry) => entry.layer));
  return [...layers].sort((left, right) => left.localeCompare(right));
});

const knownLayers = computed(() => {
  const layers = new Set(layerOptions.value);
  for (const task of tasks.value) {
    for (const layer of task.layers) layers.add(layer);
  }
  return [...layers].sort((left, right) => left.localeCompare(right));
});

const visibleQueries = computed(() => {
  if (layerFilter.value === null) return queries.value;
  return queries.value.filter((entry) => entry.layer === layerFilter.value);
});

const layersHint = computed(() =>
  knownLayers.value.length === 0
    ? t("page.patrol.tasks.form.layersHintEmpty")
    : t("page.patrol.tasks.form.layersHint", {
        layers: knownLayers.value.join("、"),
      }),
);

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.patrol.errors.${error.code}`;
  }
  return "page.patrol.errors.generic";
}

function setNotice(key: string, tone: "success" | "warning" = "success") {
  noticeTone.value = tone;
  noticeKey.value = key;
}

function formatDate(value: string | null): string {
  if (value === null || value === "") return t("page.patrol.never");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formatDetail(detail: unknown): string {
  if (detail === null || detail === undefined) return "";
  if (typeof detail === "string") return detail;
  return JSON.stringify(detail) ?? String(detail);
}

function ruleLabel(rule: string): string {
  const key = RULE_LABEL_KEYS[rule];
  return key === undefined ? rule : t(key);
}

function connectorName(connectorId: string): string {
  return (
    connectors.value.find((connector) => connector.id === connectorId)?.name ??
    connectorId
  );
}

function countForLayer(layer: string): number {
  return queries.value.filter((entry) => entry.layer === layer).length;
}

function parseLayersInput(value: string): string[] {
  const seen = new Set<string>();
  const layers: string[] = [];
  for (const raw of value.split(/[,，;；]/)) {
    const layer = raw.trim();
    if (layer === "" || seen.has(layer)) continue;
    seen.add(layer);
    layers.push(layer);
  }
  return layers;
}

/** Returns null when the text is not a whole number. */
function toInteger(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function loadQueries() {
  queries.value = await apiAction<PatrolQuery[]>("patrolQuery.list", {});
  if (
    layerFilter.value !== null &&
    !layerOptions.value.includes(layerFilter.value)
  ) {
    layerFilter.value = null;
  }
}

async function loadTasks() {
  tasks.value = await apiAction<PatrolTask[]>("patrolTask.list", {});
}

async function loadConnectors() {
  connectors.value = await apiAction<ConnectorOption[]>("connector.list", {});
}

async function loadHits() {
  hits.value = await apiAction<PatrolHit[]>("patrolHit.list", {
    limit: HIT_LIST_LIMIT,
  });
}

function runStats(run: PatrolRun): Record<string, unknown> {
  return run.stats !== null &&
    typeof run.stats === "object" &&
    !Array.isArray(run.stats)
    ? (run.stats as Record<string, unknown>)
    : {};
}

function runStatsText(run: PatrolRun): string {
  const stats = runStats(run);
  const parts = [
    `${t("page.patrol.runs.stats.queries")} ${String(stats.queries ?? 0)}`,
    `${t("page.patrol.runs.stats.hits")} ${String(stats.hits ?? 0)}`,
    `${t("page.patrol.runs.stats.cases")} ${String(stats.casesCreated ?? 0)}`,
    `${t("page.patrol.runs.stats.errors")} ${String(stats.errors ?? 0)}`,
  ];
  if (stats.llmError) {
    parts.push(`${t("page.patrol.runs.stats.llmError")} ${String(stats.llmError)}`);
  }
  if (stats.truncated) {
    parts.push(
      `${t("page.patrol.runs.stats.truncated")} ${String(stats.truncated)}`,
    );
  }
  return parts.join(" · ");
}

function runStatusTone(
  status: PatrolRun["status"],
): "accent" | "success" | "danger" {
  if (status === "completed") return "success";
  if (status === "failed") return "danger";
  return "accent";
}

async function loadRuns(reset: boolean) {
  if (runsLoading.value) return;
  runsLoading.value = true;
  errorKey.value = null;
  try {
    const input: Record<string, unknown> = { limit: RUN_PAGE_SIZE };
    if (runTaskFilter.value !== "") input.taskId = runTaskFilter.value;
    if (runStatusFilter.value !== "") input.status = runStatusFilter.value;
    if (!reset && runsNextCursor.value !== null) {
      input.cursor = runsNextCursor.value;
    }
    const page = await apiAction<PatrolRunListOutput>("patrolRun.list", input);
    runs.value = reset ? page.rows : [...runs.value, ...page.rows];
    runsNextCursor.value = page.nextCursor ?? null;
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    runsLoading.value = false;
  }
}

function applyRunFilters() {
  void loadRuns(true);
}

async function loadAll() {
  loading.value = true;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await Promise.all([
      loadQueries(),
      loadTasks(),
      loadConnectors(),
      loadHits(),
      loadRuns(true),
    ]);
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

async function addQuery() {
  if (!canMutate.value || querySubmitting.value) return;

  const query = queryDraft.query.trim();
  const layer = queryDraft.layer.trim();
  queryFormErrorKey.value = null;
  noticeKey.value = null;
  if (query === "" || layer === "") {
    queryFormErrorKey.value = "page.patrol.queries.formRequired";
    return;
  }

  querySubmitting.value = true;
  try {
    await apiAction("patrolQuery.create", { query, layer });
    queryDraft.query = "";
    queryFormErrorKey.value = null;
    setNotice("page.patrol.notices.queryAdded");
    await loadQueries();
  } catch (error) {
    queryFormErrorKey.value = errorKeyFor(error);
  } finally {
    querySubmitting.value = false;
  }
}

async function deleteQuery(entry: PatrolQuery) {
  if (!canMutate.value || deletingQueryId.value !== null) return;
  if (
    !window.confirm(
      t("page.patrol.queries.confirmDelete", { query: entry.query }),
    )
  ) {
    return;
  }

  deletingQueryId.value = entry.id;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction("patrolQuery.delete", { id: entry.id });
    setNotice("page.patrol.notices.queryDeleted");
    await loadQueries();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    deletingQueryId.value = null;
  }
}

async function toggleEnabled(task: PatrolTask, event: Event) {
  const input = event.target as HTMLInputElement;
  if (!canMutate.value || togglingId.value !== null) return;

  togglingId.value = task.id;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction("patrolTask.update", {
      id: task.id,
      enabled: input.checked,
    });
    await loadTasks();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
    input.checked = task.enabled;
  } finally {
    togglingId.value = null;
  }
}

async function runTask(task: PatrolTask) {
  if (!canMutate.value || runningId.value !== null) return;

  runningId.value = task.id;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    const result = await apiAction<PatrolTaskRunOutput>("patrolTask.run", {
      id: task.id,
    });
    setNotice(
      result.enqueued
        ? "page.patrol.notices.runEnqueued"
        : "page.patrol.notices.runNotEnqueued",
      result.enqueued ? "success" : "warning",
    );
    void loadRuns(true);
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    runningId.value = null;
  }
}

async function deleteTask(task: PatrolTask) {
  if (!canMutate.value || deletingTaskId.value !== null) return;
  if (
    !window.confirm(t("page.patrol.tasks.confirmDelete", { name: task.name }))
  ) {
    return;
  }

  deletingTaskId.value = task.id;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction("patrolTask.delete", { id: task.id });
    setNotice("page.patrol.notices.taskDeleted");
    await loadTasks();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    deletingTaskId.value = null;
  }
}

function openCreate() {
  editingId.value = null;
  form.name = "";
  form.connectorId = connectors.value[0]?.id ?? "";
  form.layersInput = "";
  form.intervalMinutes = "60";
  form.zeroResults = true;
  form.resultCountDropPct = "";
  form.categoryConcentrationPct = "";
  form.llmJudge = false;
  form.sampleSize = "10";
  form.llmThreshold = "2";
  formErrorKey.value = null;
  formOpen.value = true;
}

function openEdit(task: PatrolTask) {
  editingId.value = task.id;
  form.name = task.name;
  form.connectorId = task.connectorId;
  form.layersInput = task.layers.join(", ");
  form.intervalMinutes = String(task.intervalMinutes);
  form.zeroResults = task.ruleConfig?.zeroResults !== false;
  form.resultCountDropPct =
    task.ruleConfig?.resultCountDropPct === undefined
      ? ""
      : String(task.ruleConfig.resultCountDropPct);
  form.categoryConcentrationPct =
    task.ruleConfig?.categoryConcentrationPct === undefined
      ? ""
      : String(task.ruleConfig.categoryConcentrationPct);
  form.llmJudge = task.llmJudge;
  form.sampleSize = String(task.sampleSize);
  form.llmThreshold = String(task.llmThreshold);
  formErrorKey.value = null;
  formOpen.value = true;
}

function closeForm() {
  formOpen.value = false;
}

async function submitForm() {
  if (submitting.value) return;

  formErrorKey.value = null;
  const name = form.name.trim();
  if (name === "") {
    formErrorKey.value = "page.patrol.tasks.form.nameRequired";
    return;
  }
  if (form.connectorId === "") {
    formErrorKey.value = "page.patrol.tasks.form.connectorRequired";
    return;
  }
  const layers = parseLayersInput(form.layersInput);
  if (layers.length === 0) {
    formErrorKey.value = "page.patrol.tasks.form.layersRequired";
    return;
  }
  const intervalMinutes = toInteger(form.intervalMinutes);
  if (intervalMinutes === null || intervalMinutes < 5) {
    formErrorKey.value = "page.patrol.tasks.form.intervalInvalid";
    return;
  }
  const sampleSize = toInteger(form.sampleSize);
  if (sampleSize === null || sampleSize < 1 || sampleSize > 20) {
    formErrorKey.value = "page.patrol.tasks.form.sampleSizeInvalid";
    return;
  }
  let llmThreshold = 2;
  if (form.llmJudge) {
    const parsedThreshold = toInteger(form.llmThreshold);
    if (
      parsedThreshold === null ||
      parsedThreshold < 1 ||
      parsedThreshold > 3
    ) {
      formErrorKey.value = "page.patrol.tasks.form.llmThresholdInvalid";
      return;
    }
    llmThreshold = parsedThreshold;
  }

  const ruleConfig: RuleConfig = { zeroResults: form.zeroResults };
  if (form.resultCountDropPct.trim() !== "") {
    const dropPct = toInteger(form.resultCountDropPct);
    if (dropPct === null || dropPct < 1 || dropPct > 100) {
      formErrorKey.value = "page.patrol.tasks.form.percentageInvalid";
      return;
    }
    ruleConfig.resultCountDropPct = dropPct;
  }
  if (form.categoryConcentrationPct.trim() !== "") {
    const concentrationPct = toInteger(form.categoryConcentrationPct);
    if (concentrationPct === null || concentrationPct < 1 || concentrationPct > 100) {
      formErrorKey.value = "page.patrol.tasks.form.percentageInvalid";
      return;
    }
    ruleConfig.categoryConcentrationPct = concentrationPct;
  }

  submitting.value = true;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    const input: Record<string, unknown> = {
      name,
      connectorId: form.connectorId,
      layers,
      intervalMinutes,
      ruleConfig,
      llmJudge: form.llmJudge,
      sampleSize,
      llmThreshold,
    };

    if (editingId.value === null) {
      await apiAction("patrolTask.create", input);
      setNotice("page.patrol.notices.taskCreated");
    } else {
      await apiAction("patrolTask.update", { ...input, id: editingId.value });
      setNotice("page.patrol.notices.taskUpdated");
    }

    formOpen.value = false;
    await loadTasks();
  } catch (error) {
    formErrorKey.value = errorKeyFor(error);
  } finally {
    submitting.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <section class="patrol-page">
    <header class="patrol-page__header">
      <div>
        <h1 class="patrol-page__title">{{ t("page.patrol.title") }}</h1>
        <p class="patrol-page__subtitle">{{ t("page.patrol.subtitle") }}</p>
      </div>
      <div class="patrol-page__actions">
        <UiButton variant="secondary" :disabled="loading" @click="loadAll">
          {{ t("page.patrol.reload") }}
        </UiButton>
        <UiButton v-if="canMutate && !demo.demo" @click="openCreate">
          {{ t("page.patrol.createTask") }}
        </UiButton>
      </div>
    </header>

    <p v-if="!canMutate" class="patrol-hint">
      {{ t("page.patrol.readOnlyHint") }}
    </p>
    <p v-if="errorKey" class="patrol-alert" role="alert">
      {{ t(errorKey) }}
    </p>
    <p
      v-if="noticeKey"
      class="patrol-notice"
      :class="`patrol-notice--${noticeTone}`"
      role="status"
    >
      {{ t(noticeKey) }}
    </p>

    <UiCard :title="t('page.patrol.queries.title')">
      <p class="section-hint">{{ t("page.patrol.queries.subtitle") }}</p>

      <div
        v-if="layerOptions.length > 0"
        class="layer-chips"
        role="group"
        :aria-label="t('page.patrol.queries.layerFilter')"
      >
        <button
          type="button"
          class="layer-chip"
          :class="{ 'layer-chip--active': layerFilter === null }"
          @click="layerFilter = null"
        >
          {{ t("page.patrol.queries.allLayers") }}
          <span class="layer-chip__count">{{ queries.length }}</span>
        </button>
        <button
          v-for="layer in layerOptions"
          :key="layer"
          type="button"
          class="layer-chip"
          :class="{ 'layer-chip--active': layerFilter === layer }"
          @click="layerFilter = layer"
        >
          {{ layer }}
          <span class="layer-chip__count">{{ countForLayer(layer) }}</span>
        </button>
      </div>

      <form
        v-if="canMutate && !demo.demo"
        class="query-form"
        @submit.prevent="addQuery"
      >
        <div class="field">
          <label for="patrol-query-input">
            {{ t("page.patrol.queries.query") }}
          </label>
          <UiInput
            id="patrol-query-input"
            v-model="queryDraft.query"
            :placeholder="t('page.patrol.queries.queryPlaceholder')"
            :disabled="querySubmitting"
          />
        </div>
        <div class="field">
          <label for="patrol-layer-input">
            {{ t("page.patrol.queries.layer") }}
          </label>
          <input
            id="patrol-layer-input"
            v-model="queryDraft.layer"
            class="ui-input"
            list="patrol-layer-options"
            :placeholder="t('page.patrol.queries.layerPlaceholder')"
            :disabled="querySubmitting"
          />
          <datalist id="patrol-layer-options">
            <option v-for="layer in layerOptions" :key="layer" :value="layer" />
          </datalist>
        </div>
        <UiButton
          type="submit"
          :disabled="
            querySubmitting ||
            queryDraft.query.trim() === '' ||
            queryDraft.layer.trim() === ''
          "
        >
          {{
            querySubmitting
              ? t("page.patrol.queries.adding")
              : t("page.patrol.queries.add")
          }}
        </UiButton>
      </form>
      <p v-if="queryFormErrorKey" class="patrol-alert" role="alert">
        {{ t(queryFormErrorKey) }}
      </p>

      <UiTable
        :columns="queryColumns"
        :rows="visibleQueries"
        :empty-text="
          loading ? t('page.patrol.queries.loading') : t('page.patrol.queries.empty')
        "
      >
        <template #cell-query="{ value }">
          <code>{{ value }}</code>
        </template>
        <template #cell-layer="{ value }">
          <UiBadge>{{ value }}</UiBadge>
        </template>
        <template #cell-createdAt="{ value }">
          {{ formatDate(String(value)) }}
        </template>
        <template #cell-actions="{ row }">
          <UiButton
            v-if="canMutate && !demo.demo"
            variant="danger"
            :disabled="deletingQueryId !== null"
            @click="deleteQuery(row as unknown as PatrolQuery)"
          >
            {{
              deletingQueryId === row.id
                ? t("page.patrol.queries.deleting")
                : t("page.patrol.queries.delete")
            }}
          </UiButton>
        </template>
      </UiTable>
    </UiCard>

    <UiCard :title="t('page.patrol.tasks.title')">
      <p class="section-hint">{{ t("page.patrol.tasks.subtitle") }}</p>

      <UiTable
        :columns="taskColumns"
        :rows="tasks"
        :empty-text="
          loading ? t('page.patrol.tasks.loading') : t('page.patrol.tasks.empty')
        "
      >
        <template #cell-name="{ row }">
          <strong>{{ row.name }}</strong>
        </template>
        <template #cell-connector="{ row }">
          {{ connectorName(String(row.connectorId)) }}
        </template>
        <template #cell-layers="{ row }">
          <span class="layer-tags">
            <UiBadge
              v-for="layer in (row.layers as string[])"
              :key="layer"
            >
              {{ layer }}
            </UiBadge>
          </span>
        </template>
        <template #cell-interval="{ row }">
          {{ t("page.patrol.tasks.minutes", { count: row.intervalMinutes }) }}
        </template>
        <template #cell-enabled="{ row }">
          <label class="toggle">
            <input
              type="checkbox"
              :checked="row.enabled as boolean"
              :disabled="!canMutate || togglingId !== null || loading"
              :aria-label="
                t('page.patrol.tasks.toggleLabel', { name: row.name })
              "
              @change="toggleEnabled(row as unknown as PatrolTask, $event)"
            />
            <span>
              {{
                row.enabled
                  ? t("page.patrol.tasks.enabled")
                  : t("page.patrol.tasks.disabled")
              }}
            </span>
          </label>
        </template>
        <template #cell-lastRunAt="{ value }">
          {{ formatDate(value as string | null) }}
        </template>
        <template #cell-nextRunAt="{ value }">
          {{ formatDate(value as string | null) }}
        </template>
        <template #cell-actions="{ row }">
          <div v-if="canMutate" class="row-actions">
            <UiButton
              variant="secondary"
              :disabled="runningId !== null"
              @click="runTask(row as unknown as PatrolTask)"
            >
              {{
                runningId === row.id
                  ? t("page.patrol.tasks.running")
                  : t("page.patrol.tasks.run")
              }}
            </UiButton>
            <UiButton
              v-if="!demo.demo"
              variant="secondary"
              @click="openEdit(row as unknown as PatrolTask)"
            >
              {{ t("page.patrol.tasks.edit") }}
            </UiButton>
            <UiButton
              v-if="!demo.demo"
              variant="danger"
              :disabled="deletingTaskId !== null"
              @click="deleteTask(row as unknown as PatrolTask)"
            >
              {{
                deletingTaskId === row.id
                  ? t("page.patrol.tasks.deleting")
                  : t("page.patrol.tasks.delete")
              }}
            </UiButton>
          </div>
        </template>
      </UiTable>
    </UiCard>

    <UiCard :title="t('page.patrol.hits.title')">
      <p class="section-hint">{{ t("page.patrol.hits.subtitle") }}</p>

      <UiTable
        :columns="hitColumns"
        :rows="hits"
        :empty-text="
          loading ? t('page.patrol.hits.loading') : t('page.patrol.hits.empty')
        "
      >
        <template #cell-createdAt="{ value }">
          {{ formatDate(String(value)) }}
        </template>
        <template #cell-rule="{ value }">
          <UiBadge
            :tone="value === 'llm_low_relevance' ? 'danger' : 'warning'"
          >
            {{ ruleLabel(String(value)) }}
          </UiBadge>
        </template>
        <template #cell-query="{ value }">
          <code>{{ value }}</code>
        </template>
        <template #cell-detail="{ value }">
          {{ formatDetail(value) }}
        </template>
        <template #cell-case="{ row }">
          <RouterLink
            v-if="row.caseId"
            class="case-link"
            :to="{
              name: 'case-detail',
              params: { id: row.caseId as string },
            }"
          >
            {{ t("page.patrol.hits.viewCase") }}
          </RouterLink>
          <UiBadge v-else tone="warning">
            {{ t("page.patrol.hits.pending") }}
          </UiBadge>
        </template>
      </UiTable>
    </UiCard>

    <UiCard :title="t('page.patrol.runs.title')">
      <p class="section-hint">{{ t("page.patrol.runs.subtitle") }}</p>

      <div class="run-filters">
        <label class="run-filter">
          <span>{{ t("page.patrol.runs.filters.task") }}</span>
          <select
            v-model="runTaskFilter"
            class="ui-select"
            :disabled="runsLoading"
            @change="applyRunFilters"
          >
            <option value="">{{ t("page.patrol.runs.filters.allTasks") }}</option>
            <option v-for="task in tasks" :key="task.id" :value="task.id">
              {{ task.name }}
            </option>
          </select>
        </label>
        <label class="run-filter">
          <span>{{ t("page.patrol.runs.filters.status") }}</span>
          <select
            v-model="runStatusFilter"
            class="ui-select"
            :disabled="runsLoading"
            @change="applyRunFilters"
          >
            <option value="">{{ t("page.patrol.runs.filters.allStatuses") }}</option>
            <option value="running">{{ t("page.patrol.runs.status.running") }}</option>
            <option value="completed">{{ t("page.patrol.runs.status.completed") }}</option>
            <option value="failed">{{ t("page.patrol.runs.status.failed") }}</option>
          </select>
        </label>
      </div>

      <UiTable
        :columns="runColumns"
        :rows="runs"
        :empty-text="
          runsLoading
            ? t('page.patrol.runs.loading')
            : t('page.patrol.runs.empty')
        "
      >
        <template #cell-taskName="{ row }">
          {{ row.taskName ?? row.taskId }}
        </template>
        <template #cell-status="{ value }">
          <UiBadge
            :tone="runStatusTone(value as PatrolRun['status'])"
          >
            {{ t(`page.patrol.runs.status.${value}`) }}
          </UiBadge>
        </template>
        <template #cell-startedAt="{ value }">
          {{ formatDate(String(value)) }}
        </template>
        <template #cell-finishedAt="{ value }">
          {{ value === null ? "—" : formatDate(String(value)) }}
        </template>
        <template #cell-stats="{ row }">
          <span class="run-stats">
            {{ runStatsText(row as unknown as PatrolRun) }}
          </span>
        </template>
      </UiTable>

      <div v-if="runsNextCursor !== null" class="run-more">
        <UiButton
          variant="secondary"
          :disabled="runsLoading"
          @click="loadRuns(false)"
        >
          {{ t("page.patrol.runs.loadMore") }}
        </UiButton>
      </div>
    </UiCard>

    <Teleport to="body">
      <div v-if="formOpen" class="modal-backdrop" @click.self="closeForm">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="
            editingId === null
              ? t('page.patrol.tasks.createTitle')
              : t('page.patrol.tasks.editTitle')
          "
        >
          <header class="modal__header">
            <h2>
              {{
                editingId === null
                  ? t("page.patrol.tasks.createTitle")
                  : t("page.patrol.tasks.editTitle")
              }}
            </h2>
            <UiButton variant="ghost" @click="closeForm">
              {{ t("page.patrol.tasks.close") }}
            </UiButton>
          </header>

          <form class="task-form" @submit.prevent="submitForm">
            <div class="field">
              <label for="patrol-task-name">
                {{ t("page.patrol.tasks.form.name") }}
              </label>
              <UiInput
                id="patrol-task-name"
                v-model="form.name"
                :placeholder="t('page.patrol.tasks.form.namePlaceholder')"
                :disabled="submitting"
              />
            </div>

            <div class="field">
              <label for="patrol-task-connector">
                {{ t("page.patrol.tasks.form.connector") }}
              </label>
              <select
                id="patrol-task-connector"
                v-model="form.connectorId"
                class="ui-select"
                :disabled="submitting"
              >
                <option value="">
                  {{ t("page.patrol.tasks.form.connectorPlaceholder") }}
                </option>
                <option
                  v-for="connector in connectors"
                  :key="connector.id"
                  :value="connector.id"
                >
                  {{ connector.name }}
                </option>
              </select>
              <p v-if="connectors.length === 0" class="field__hint">
                {{ t("page.patrol.tasks.form.noConnectors") }}
              </p>
            </div>

            <div class="field field--wide">
              <label for="patrol-task-layers">
                {{ t("page.patrol.tasks.form.layers") }}
              </label>
              <input
                id="patrol-task-layers"
                v-model="form.layersInput"
                class="ui-input"
                :placeholder="t('page.patrol.tasks.form.layersPlaceholder')"
                :disabled="submitting"
              />
              <p class="field__hint">{{ layersHint }}</p>
            </div>

            <div class="field">
              <label for="patrol-task-interval">
                {{ t("page.patrol.tasks.form.interval") }}
              </label>
              <input
                id="patrol-task-interval"
                v-model="form.intervalMinutes"
                class="ui-input"
                type="number"
                min="5"
                step="1"
                :disabled="submitting"
              />
              <p class="field__hint">
                {{ t("page.patrol.tasks.form.intervalHint") }}
              </p>
            </div>

            <div class="field">
              <label for="patrol-task-sample">
                {{ t("page.patrol.tasks.form.sampleSize") }}
              </label>
              <input
                id="patrol-task-sample"
                v-model="form.sampleSize"
                class="ui-input"
                type="number"
                min="1"
                max="20"
                step="1"
                :disabled="submitting"
              />
              <p class="field__hint">
                {{ t("page.patrol.tasks.form.sampleSizeHint") }}
              </p>
            </div>

            <fieldset class="rules-fieldset field--wide">
              <legend>{{ t("page.patrol.tasks.form.rules") }}</legend>

              <label class="toggle">
                <input
                  type="checkbox"
                  v-model="form.zeroResults"
                  :disabled="submitting"
                />
                <span>{{ t("page.patrol.tasks.form.zeroResults") }}</span>
              </label>

              <div class="rules-grid">
                <div class="field">
                  <label for="patrol-task-drop">
                    {{ t("page.patrol.tasks.form.resultCountDropPct") }}
                  </label>
                  <input
                    id="patrol-task-drop"
                    v-model="form.resultCountDropPct"
                    class="ui-input"
                    type="number"
                    min="1"
                    max="100"
                    step="1"
                    :placeholder="
                      t('page.patrol.tasks.form.optionalPlaceholder')
                    "
                    :disabled="submitting"
                  />
                </div>

                <div class="field">
                  <label for="patrol-task-concentration">
                    {{
                      t("page.patrol.tasks.form.categoryConcentrationPct")
                    }}
                  </label>
                  <input
                    id="patrol-task-concentration"
                    v-model="form.categoryConcentrationPct"
                    class="ui-input"
                    type="number"
                    min="1"
                    max="100"
                    step="1"
                    :placeholder="
                      t('page.patrol.tasks.form.optionalPlaceholder')
                    "
                    :disabled="submitting"
                  />
                </div>
              </div>
            </fieldset>

            <div class="field field--wide">
              <label class="toggle">
                <input
                  type="checkbox"
                  v-model="form.llmJudge"
                  :disabled="submitting"
                />
                <span>{{ t("page.patrol.tasks.form.llmJudge") }}</span>
              </label>
            </div>

            <div v-if="form.llmJudge" class="field">
              <label for="patrol-task-threshold">
                {{ t("page.patrol.tasks.form.llmThreshold") }}
              </label>
              <input
                id="patrol-task-threshold"
                v-model="form.llmThreshold"
                class="ui-input"
                type="number"
                min="1"
                max="3"
                step="1"
                :disabled="submitting"
              />
              <p class="field__hint">
                {{ t("page.patrol.tasks.form.llmThresholdHint") }}
              </p>
            </div>

            <p
              v-if="formErrorKey"
              class="patrol-alert field--wide"
              role="alert"
            >
              {{ t(formErrorKey) }}
            </p>

            <footer class="modal__footer field--wide">
              <UiButton
                variant="secondary"
                :disabled="submitting"
                @click="closeForm"
              >
                {{ t("page.patrol.tasks.cancel") }}
              </UiButton>
              <UiButton
                type="submit"
                :disabled="
                  submitting ||
                  form.name.trim() === '' ||
                  form.connectorId === '' ||
                  form.layersInput.trim() === ''
                "
              >
                {{
                  submitting
                    ? t("page.patrol.tasks.form.submitting")
                    : editingId === null
                      ? t("page.patrol.tasks.form.submitCreate")
                      : t("page.patrol.tasks.form.submitUpdate")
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
.patrol-page {
  display: grid;
  gap: 1rem;
}

.patrol-page__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.patrol-page__title {
  margin: 0;
  font-size: 1.25rem;
}

.patrol-page__subtitle {
  margin: 0.35rem 0 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

.patrol-page__actions {
  display: flex;
  gap: 0.5rem;
}

.patrol-hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.patrol-alert {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  color: var(--danger);
  font-size: 0.85rem;
  line-height: 1.4;
}

.patrol-notice {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--success);
  border-radius: var(--radius-sm);
  color: var(--success);
  font-size: 0.85rem;
  line-height: 1.4;
}

.patrol-notice--warning {
  border-color: var(--warning);
  color: var(--warning);
}

.section-hint {
  margin: 0 0 0.75rem;
  color: var(--fg-muted);
  font-size: 0.85rem;
  line-height: 1.5;
}

.layer-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-bottom: 0.9rem;
}

.layer-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.25rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-hover);
  color: var(--fg-muted);
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
}

.layer-chip:hover {
  color: var(--fg);
}

.layer-chip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.layer-chip--active {
  border-color: transparent;
  background: var(--accent-fill);
  color: var(--on-accent);
}

.layer-chip__count {
  font-size: 0.7rem;
  opacity: 0.75;
}

.query-form {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) auto;
  align-items: end;
  gap: 0.6rem;
  margin-bottom: 0.9rem;
}

.field {
  display: grid;
  gap: 0.35rem;
}

.field label,
.field__label {
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.field__hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.8rem;
  line-height: 1.4;
}

.field--wide {
  grid-column: 1 / -1;
}

.ui-select {
  width: 100%;
  min-height: 2.25rem;
  padding: 0 0.7rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg);
  font: inherit;
}

.ui-select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  border-color: var(--accent);
}

.ui-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.layer-tags {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  color: var(--fg);
  font-size: 0.85rem;
  cursor: pointer;
}

.toggle input {
  width: 1rem;
  height: 1rem;
  accent-color: var(--accent);
}

.toggle input:disabled {
  cursor: not-allowed;
}

.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.case-link {
  color: var(--accent);
  font-size: 0.85rem;
}

.case-link:hover {
  color: var(--accent-hover);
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
  width: min(720px, 100%);
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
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

.modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
}

.task-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.9rem;
  margin-top: 1rem;
}

.rules-fieldset {
  display: grid;
  gap: 0.75rem;
  margin: 0;
  padding: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.rules-fieldset legend {
  padding: 0 0.35rem;
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.rules-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.9rem;
}

.run-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin: 0.75rem 0;
}

.run-filter {
  display: grid;
  gap: 0.3rem;
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.run-stats {
  color: var(--fg-muted);
  font-family: var(--font-mono);
  font-size: 0.8rem;
}

.run-more {
  margin-top: 0.75rem;
}

@media (max-width: 720px) {
  .query-form,
  .task-form,
  .rules-grid {
    grid-template-columns: 1fr;
  }
}
</style>
