<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRouter } from "vue-router";
import { apiAction } from "../api/actions";
import { ApiError } from "../api/client";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";
import UiTable from "../ui/UiTable.vue";

const CASE_STATUSES = [
  "new",
  "triaged",
  "attributed",
  "fixing",
  "pending_regression",
  "closed",
  "reopened",
] as const;
const CASE_SOURCES = ["manual", "webhook", "patrol"] as const;
const CASE_SEVERITIES = ["low", "medium", "high", "critical"] as const;

type CaseStatus = (typeof CASE_STATUSES)[number];
type CaseSource = (typeof CASE_SOURCES)[number];
type CaseSeverity = (typeof CASE_SEVERITIES)[number];

interface CaseRow {
  id: string;
  query: string;
  title: string | null;
  description: string | null;
  source: CaseSource;
  status: CaseStatus;
  severity: CaseSeverity;
  createdAt: string;
  updatedAt: string;
  deduped?: boolean;
}

interface CaseListOutput {
  rows: CaseRow[];
  nextCursor?: string;
}

const { t, locale } = useI18n();
const router = useRouter();

const statusFilter = ref<CaseStatus | "">("");
const sourceFilter = ref<CaseSource | "">("");
const severityFilter = ref<CaseSeverity | "">("");
const rows = ref<CaseRow[]>([]);
const nextCursor = ref<string | null>(null);
const loading = ref(false);
const exporting = ref(false);
const errorKey = ref<string | null>(null);
const noticeKey = ref<string | null>(null);

const createOpen = ref(false);
const createSubmitting = ref(false);
const createErrorKey = ref<string | null>(null);
const createForm = reactive({
  query: "",
  title: "",
  description: "",
  severity: "medium" as CaseSeverity,
});
const dedupedCase = ref<{ id: string; query: string } | null>(null);

const KNOWN_ERRORS = new Set(["forbidden", "invalid_params", "not_found"]);

const columns = computed(() => [
  { key: "query", label: t("page.cases.columns.query") },
  { key: "status", label: t("page.cases.columns.status") },
  { key: "severity", label: t("page.cases.columns.severity") },
  { key: "source", label: t("page.cases.columns.source") },
  { key: "createdAt", label: t("page.cases.columns.createdAt") },
]);

const statusTone: Record<CaseStatus, "accent" | "success" | "warning" | "danger" | "neutral"> = {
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

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.cases.errors.${error.code}`;
  }
  return "page.cases.errors.generic";
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function listInput(cursor: string | null): Record<string, string> {
  const input: Record<string, string> = {};
  if (statusFilter.value !== "") input.status = statusFilter.value;
  if (sourceFilter.value !== "") input.source = sourceFilter.value;
  if (severityFilter.value !== "") input.severity = severityFilter.value;
  if (cursor !== null) input.cursor = cursor;
  return input;
}

async function load(reset: boolean) {
  if (loading.value) return;

  loading.value = true;
  errorKey.value = null;
  try {
    const page = await apiAction<CaseListOutput>(
      "case.list",
      listInput(reset ? null : nextCursor.value),
    );
    rows.value = reset ? page.rows : [...rows.value, ...page.rows];
    nextCursor.value = page.nextCursor ?? null;
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

function applyFilters() {
  noticeKey.value = null;
  void load(true);
}

function resetFilters() {
  statusFilter.value = "";
  sourceFilter.value = "";
  severityFilter.value = "";
  applyFilters();
}

/** Awaiting attribution is exactly status=triaged: triaged ⟺ no confirmed attribution. */
function filterAwaitingAttribution() {
  statusFilter.value = "triaged";
  applyFilters();
}

function loadMore() {
  if (nextCursor.value !== null) {
    void load(false);
  }
}

function openCreate() {
  createForm.query = "";
  createForm.title = "";
  createForm.description = "";
  createForm.severity = "medium";
  createErrorKey.value = null;
  dedupedCase.value = null;
  createOpen.value = true;
}

function closeCreate() {
  if (createSubmitting.value) return;
  createOpen.value = false;
}

function openCase(id: string) {
  createOpen.value = false;
  void router.push({ name: "case-detail", params: { id } });
}

function onTableClick(event: MouseEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("a, button, input, select, textarea")) return;

  const tableRow = target.closest("tbody tr");
  if (tableRow === null || tableRow.classList.contains("ui-table__empty")) {
    return;
  }
  const body = tableRow.parentElement;
  if (body === null) return;
  const index = Array.from(body.rows).indexOf(tableRow as HTMLTableRowElement);
  const row = rows.value[index];
  if (row !== undefined) openCase(row.id);
}

async function exportCases() {
  if (exporting.value) return;
  exporting.value = true;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    const filters: Record<string, string> = {};
    if (statusFilter.value !== "") filters.status = statusFilter.value;
    if (sourceFilter.value !== "") filters.source = sourceFilter.value;
    if (severityFilter.value !== "") filters.severity = severityFilter.value;
    const result = await apiAction<{
      filename: string;
      contentType: string;
      content: string;
      rowCount: number;
      truncated: boolean;
    }>("case.export", filters);

    const blob = new Blob([result.content], { type: result.contentType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = result.filename;
    anchor.click();
    URL.revokeObjectURL(url);
    noticeKey.value = result.truncated
      ? "page.cases.notices.exportedTruncated"
      : "page.cases.notices.exported";
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    exporting.value = false;
  }
}

async function submitCreate() {
  if (createSubmitting.value) return;
  const query = createForm.query.trim();
  if (query === "") return;

  createSubmitting.value = true;
  createErrorKey.value = null;
  dedupedCase.value = null;
  try {
    const input: Record<string, string> = {
      query,
      severity: createForm.severity,
    };
    const title = createForm.title.trim();
    const description = createForm.description.trim();
    if (title !== "") input.title = title;
    if (description !== "") input.description = description;

    const result = await apiAction<CaseRow>("case.create", input);
    if (result.deduped === true) {
      dedupedCase.value = { id: result.id, query: result.query };
      return;
    }

    createOpen.value = false;
    noticeKey.value = "page.cases.notices.created";
    await load(true);
  } catch (error) {
    createErrorKey.value = errorKeyFor(error);
  } finally {
    createSubmitting.value = false;
  }
}

onMounted(() => {
  void load(true);
});
</script>

<template>
  <section class="cases-page">
    <header class="cases-page__header">
      <div>
        <h1 class="cases-page__title">{{ t("page.cases.title") }}</h1>
        <p class="cases-page__subtitle">{{ t("page.cases.subtitle") }}</p>
      </div>
      <div class="cases-page__actions">
        <UiButton variant="secondary" :disabled="loading" @click="load(true)">
          {{ t("page.cases.reload") }}
        </UiButton>
        <UiButton
          variant="secondary"
          :disabled="loading || exporting"
          @click="exportCases"
        >
          {{
            exporting
              ? t("page.cases.exporting")
              : t("page.cases.export")
          }}
        </UiButton>
        <UiButton @click="openCreate">{{ t("page.cases.create") }}</UiButton>
      </div>
    </header>

    <UiCard>
      <form class="filters" @submit.prevent="applyFilters">
        <div class="field">
          <label for="cases-status">{{ t("page.cases.filters.status") }}</label>
          <select
            id="cases-status"
            v-model="statusFilter"
            class="ui-select"
            :disabled="loading"
          >
            <option value="">{{ t("page.cases.filters.all") }}</option>
            <option v-for="status in CASE_STATUSES" :key="status" :value="status">
              {{ t(`case.status.${status}`) }}
            </option>
          </select>
        </div>
        <div class="field">
          <label for="cases-source">{{ t("page.cases.filters.source") }}</label>
          <select
            id="cases-source"
            v-model="sourceFilter"
            class="ui-select"
            :disabled="loading"
          >
            <option value="">{{ t("page.cases.filters.all") }}</option>
            <option v-for="source in CASE_SOURCES" :key="source" :value="source">
              {{ t(`case.source.${source}`) }}
            </option>
          </select>
        </div>
        <div class="field">
          <label for="cases-severity">
            {{ t("page.cases.filters.severity") }}
          </label>
          <select
            id="cases-severity"
            v-model="severityFilter"
            class="ui-select"
            :disabled="loading"
          >
            <option value="">{{ t("page.cases.filters.all") }}</option>
            <option
              v-for="severity in CASE_SEVERITIES"
              :key="severity"
              :value="severity"
            >
              {{ t(`case.severity.${severity}`) }}
            </option>
          </select>
        </div>
        <div class="filters__preset">
          <button
            type="button"
            class="preset-chip"
            :class="{ 'preset-chip--active': statusFilter === 'triaged' }"
            :aria-pressed="statusFilter === 'triaged'"
            :disabled="loading"
            @click="filterAwaitingAttribution"
          >
            {{ t("page.cases.filters.awaitingAttribution") }}
          </button>
        </div>
        <div class="filters__actions">
          <UiButton
            variant="secondary"
            :disabled="loading"
            @click="resetFilters"
          >
            {{ t("page.cases.filters.reset") }}
          </UiButton>
          <UiButton type="submit" :disabled="loading">
            {{ t("page.cases.filters.apply") }}
          </UiButton>
        </div>
      </form>
    </UiCard>

    <p v-if="errorKey" class="page-alert" role="alert">
      {{ t(errorKey) }}
    </p>
    <p v-if="noticeKey" class="page-notice" role="status">
      {{ t(noticeKey) }}
    </p>

    <div class="cases-table" @click="onTableClick">
      <UiTable
        :columns="columns"
        :rows="rows"
        :empty-text="loading ? t('page.cases.loading') : t('page.cases.empty')"
      >
        <template #cell-query="{ row }">
          <RouterLink
            class="case-link"
            :to="{ name: 'case-detail', params: { id: row.id } }"
          >
            {{ row.query }}
          </RouterLink>
        </template>
        <template #cell-status="{ row }">
          <UiBadge :tone="statusTone[row.status]">
            {{ t(`case.status.${row.status}`) }}
          </UiBadge>
        </template>
        <template #cell-severity="{ row }">
          <UiBadge :tone="severityTone[row.severity]">
            {{ t(`case.severity.${row.severity}`) }}
          </UiBadge>
        </template>
        <template #cell-source="{ row }">
          {{ t(`case.source.${row.source}`) }}
        </template>
        <template #cell-createdAt="{ value }">
          {{ formatDate(String(value)) }}
        </template>
      </UiTable>
    </div>

    <div v-if="nextCursor" class="load-more">
      <UiButton variant="secondary" :disabled="loading" @click="loadMore">
        {{ loading ? t("page.cases.loading") : t("page.cases.loadMore") }}
      </UiButton>
    </div>

    <Teleport to="body">
      <div v-if="createOpen" class="modal-backdrop" @click.self="closeCreate">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('page.cases.createTitle')"
        >
          <header class="modal__header">
            <h2>{{ t("page.cases.createTitle") }}</h2>
            <UiButton variant="ghost" @click="closeCreate">
              {{ t("page.cases.close") }}
            </UiButton>
          </header>

          <template v-if="dedupedCase">
            <p class="modal__subtitle">{{ t("page.cases.createSubtitle") }}</p>
            <p class="page-notice" role="status">
              {{ t("page.cases.deduped", { query: dedupedCase.query }) }}
            </p>
            <footer class="modal__footer">
              <UiButton variant="secondary" @click="closeCreate">
                {{ t("page.cases.stay") }}
              </UiButton>
              <UiButton @click="openCase(dedupedCase.id)">
                {{ t("page.cases.viewExisting") }}
              </UiButton>
            </footer>
          </template>

          <template v-else>
            <p class="modal__subtitle">{{ t("page.cases.createSubtitle") }}</p>

            <form class="create-form" @submit.prevent="submitCreate">
              <div class="field">
                <label for="case-query">{{ t("page.cases.form.query") }}</label>
                <UiInput
                  id="case-query"
                  v-model="createForm.query"
                  :placeholder="t('page.cases.form.queryPlaceholder')"
                  :disabled="createSubmitting"
                />
              </div>
              <div class="field">
                <label for="case-title">{{ t("page.cases.form.title") }}</label>
                <UiInput
                  id="case-title"
                  v-model="createForm.title"
                  :placeholder="t('page.cases.form.titlePlaceholder')"
                  :disabled="createSubmitting"
                />
              </div>
              <div class="field">
                <label for="case-description">
                  {{ t("page.cases.form.description") }}
                </label>
                <textarea
                  id="case-description"
                  v-model="createForm.description"
                  class="ui-textarea"
                  :placeholder="t('page.cases.form.descriptionPlaceholder')"
                  :disabled="createSubmitting"
                  rows="3"
                />
              </div>
              <div class="field">
                <label for="case-severity">
                  {{ t("page.cases.form.severity") }}
                </label>
                <select
                  id="case-severity"
                  v-model="createForm.severity"
                  class="ui-select"
                  :disabled="createSubmitting"
                >
                  <option
                    v-for="severity in CASE_SEVERITIES"
                    :key="severity"
                    :value="severity"
                  >
                    {{ t(`case.severity.${severity}`) }}
                  </option>
                </select>
              </div>

              <p v-if="createErrorKey" class="page-alert" role="alert">
                {{ t(createErrorKey) }}
              </p>

              <footer class="modal__footer">
                <UiButton
                  variant="secondary"
                  :disabled="createSubmitting"
                  @click="closeCreate"
                >
                  {{ t("page.cases.cancel") }}
                </UiButton>
                <UiButton
                  type="submit"
                  :disabled="createSubmitting || createForm.query.trim() === ''"
                >
                  {{
                    createSubmitting
                      ? t("page.cases.creating")
                      : t("page.cases.submitCreate")
                  }}
                </UiButton>
              </footer>
            </form>
          </template>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.cases-page {
  display: grid;
  gap: 1rem;
}

.cases-page__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.cases-page__title {
  margin: 0;
  font-size: 1.25rem;
}

.cases-page__subtitle {
  margin: 0.35rem 0 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
}

.cases-page__actions {
  display: flex;
  gap: 0.5rem;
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

.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.75rem;
}

.filters .field {
  flex: 1;
  min-width: 160px;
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

.filters__actions {
  display: flex;
  gap: 0.5rem;
}

.filters__preset {
  display: flex;
  align-items: flex-end;
}

.preset-chip {
  min-height: 2.25rem;
  padding: 0 0.85rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-hover);
  color: var(--fg-muted);
  font: inherit;
  font-size: 0.82rem;
  cursor: pointer;
}

.preset-chip:hover:not(:disabled) {
  color: var(--fg);
}

.preset-chip:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.preset-chip--active {
  border-color: transparent;
  background: var(--accent-fill);
  color: var(--on-accent);
}

.preset-chip:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cases-table :deep(.ui-table tbody tr) {
  cursor: pointer;
}

.case-link {
  color: var(--fg);
  font-weight: 600;
  text-decoration: none;
}

.case-link:hover {
  color: var(--accent);
  text-decoration: underline;
}

.load-more {
  display: flex;
  justify-content: center;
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

.create-form {
  display: grid;
  gap: 0.9rem;
}
</style>
