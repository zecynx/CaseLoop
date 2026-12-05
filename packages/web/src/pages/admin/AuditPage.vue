<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ApiError, api } from "../../api/client";
import UiButton from "../../ui/UiButton.vue";
import UiCard from "../../ui/UiCard.vue";
import UiInput from "../../ui/UiInput.vue";
import UiTable from "../../ui/UiTable.vue";

interface AuditRow {
  id: string;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  detail: unknown;
  createdAt: string;
}

interface AuditPage {
  rows: AuditRow[];
  nextCursor?: string;
}

const { t, locale } = useI18n();

const actionFilter = ref("");
const entityFilter = ref("");
const rows = ref<AuditRow[]>([]);
const nextCursor = ref<string | null>(null);
const loading = ref(false);
const errorKey = ref<string | null>(null);

const columns = computed(() => [
  { key: "createdAt", label: t("page.audit.columns.createdAt") },
  { key: "action", label: t("page.audit.columns.action") },
  { key: "entity", label: t("page.audit.columns.entity") },
  { key: "entityId", label: t("page.audit.columns.entityId") },
  { key: "userId", label: t("page.audit.columns.userId") },
  { key: "detail", label: t("page.audit.columns.detail") },
]);

function errorKeyFor(error: unknown): string {
  if (
    error instanceof ApiError &&
    (error.code === "forbidden" || error.code === "invalid_params")
  ) {
    return `page.audit.errors.${error.code}`;
  }
  return "page.audit.errors.generic";
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

function formatDetail(detail: unknown): string {
  if (detail === null || detail === undefined) return "";
  if (typeof detail === "string") return detail;
  return JSON.stringify(detail) ?? "";
}

function queryString(cursor: string | null): string {
  const params = new URLSearchParams();
  const action = actionFilter.value.trim();
  const entity = entityFilter.value.trim();
  if (action !== "") params.set("action", action);
  if (entity !== "") params.set("entity", entity);
  if (cursor !== null) params.set("cursor", cursor);
  const value = params.toString();
  return value === "" ? "" : `?${value}`;
}

async function load(reset: boolean) {
  if (loading.value) return;

  loading.value = true;
  errorKey.value = null;
  try {
    const page = await api<AuditPage>(
      `/api/audit-logs${queryString(reset ? null : nextCursor.value)}`,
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
  nextCursor.value = null;
  void load(true);
}

function resetFilters() {
  actionFilter.value = "";
  entityFilter.value = "";
  applyFilters();
}

function loadMore() {
  if (nextCursor.value !== null) {
    void load(false);
  }
}

onMounted(() => {
  void load(true);
});
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.audit.title") }}</h1>
        <p class="admin-page__subtitle">{{ t("page.audit.subtitle") }}</p>
      </div>
    </header>

    <UiCard>
      <form class="filters" @submit.prevent="applyFilters">
        <div class="field">
          <label for="audit-action">{{ t("page.audit.filters.action") }}</label>
          <UiInput
            id="audit-action"
            v-model="actionFilter"
            :placeholder="t('page.audit.filters.actionPlaceholder')"
            :disabled="loading"
          />
        </div>
        <div class="field">
          <label for="audit-entity">{{ t("page.audit.filters.entity") }}</label>
          <UiInput
            id="audit-entity"
            v-model="entityFilter"
            :placeholder="t('page.audit.filters.entityPlaceholder')"
            :disabled="loading"
          />
        </div>
        <div class="filters__actions">
          <UiButton
            variant="secondary"
            :disabled="loading"
            @click="resetFilters"
          >
            {{ t("page.audit.filters.reset") }}
          </UiButton>
          <UiButton type="submit" :disabled="loading">
            {{ t("page.audit.filters.apply") }}
          </UiButton>
        </div>
      </form>
    </UiCard>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <UiTable
      :columns="columns"
      :rows="rows"
      :empty-text="loading ? t('page.audit.loading') : t('page.audit.empty')"
    >
      <template #cell-createdAt="{ value }">
        {{ formatDate(String(value)) }}
      </template>
      <template #cell-action="{ value }">
        <code>{{ value }}</code>
      </template>
      <template #cell-userId="{ value }">
        {{ value === null || value === "" ? t("page.audit.noActor") : value }}
      </template>
      <template #cell-detail="{ row }">
        <code class="detail">{{ formatDetail(row.detail) }}</code>
      </template>
    </UiTable>

    <div v-if="nextCursor" class="load-more">
      <UiButton variant="secondary" :disabled="loading" @click="loadMore">
        {{
          loading ? t("page.audit.loading") : t("page.audit.loadMore")
        }}
      </UiButton>
    </div>
  </section>
</template>

<style scoped>
.admin-page {
  display: grid;
  gap: 1rem;
}

.admin-page__title {
  margin: 0;
  font-size: 1.25rem;
}

.admin-page__subtitle {
  margin: 0.35rem 0 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
}

.admin-alert {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  color: var(--danger);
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

.filters__actions {
  display: flex;
  gap: 0.5rem;
}

.detail {
  display: inline-block;
  max-width: 36ch;
  color: var(--fg-muted);
  font-size: 0.8rem;
  overflow-wrap: anywhere;
}

.load-more {
  display: flex;
  justify-content: center;
}
</style>
