<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink } from "vue-router";
import { apiAction } from "../api/actions";
import { ApiError } from "../api/client";
import UiBadge from "../ui/UiBadge.vue";
import UiCard from "../ui/UiCard.vue";
import {
  summaryTiles,
  type CaseSeverity,
  type CaseStatus,
  type CaseSummary,
} from "../utils/dashboard";

interface CaseRow {
  id: string;
  query: string;
  status: CaseStatus;
  severity: CaseSeverity;
  createdAt: string;
}

interface PatrolHit {
  id: string;
  query: string;
  rule: string;
  createdAt: string;
  caseId: string | null;
}

const { t, locale } = useI18n();

const summary = ref<CaseSummary | null>(null);
const recentCases = ref<CaseRow[]>([]);
const recentHits = ref<PatrolHit[]>([]);
const loading = ref(false);
const errorKey = ref<string | null>(null);

const STATUS_ORDER: CaseStatus[] = [
  "new",
  "triaged",
  "attributed",
  "fixing",
  "pending_regression",
  "closed",
  "reopened",
];

const SEVERITY_ORDER: CaseSeverity[] = ["low", "medium", "high", "critical"];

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

const tiles = computed(() => (summary.value ? summaryTiles(summary.value) : []));
const statusRows = computed(() =>
  STATUS_ORDER.map((status) => ({
    key: status,
    count: summary.value?.byStatus[status] ?? 0,
  })).filter((row) => row.count > 0),
);
const severityRows = computed(() =>
  SEVERITY_ORDER.map((severity) => ({
    key: severity,
    count: summary.value?.bySeverity[severity] ?? 0,
  })).filter((row) => row.count > 0),
);

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

async function load() {
  loading.value = true;
  errorKey.value = null;
  try {
    const [summaryResult, caseResult, hitResult] = await Promise.all([
      apiAction<CaseSummary>("case.summary"),
      apiAction<{ rows: CaseRow[] }>("case.list"),
      apiAction<PatrolHit[]>("patrolHit.list", { limit: 5 }),
    ]);
    summary.value = summaryResult;
    recentCases.value = caseResult.rows.slice(0, 5);
    recentHits.value = hitResult.slice(0, 5);
  } catch (error) {
    errorKey.value =
      error instanceof ApiError && error.code === "forbidden"
        ? "page.dashboard.errors.forbidden"
        : "page.dashboard.errors.generic";
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <section class="dashboard">
    <header class="dashboard__header">
      <div>
        <h1 class="dashboard__title">{{ t("page.dashboard.title") }}</h1>
        <p class="dashboard__subtitle">{{ t("page.dashboard.subtitle") }}</p>
      </div>
      <RouterLink class="dashboard__link" :to="{ name: 'cases' }">
        {{ t("page.dashboard.openCases") }}
      </RouterLink>
    </header>

    <p v-if="loading && summary === null" class="dashboard__hint">
      {{ t("page.dashboard.loading") }}
    </p>
    <p v-if="errorKey" class="dashboard__alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <template v-if="summary">
      <div class="kpi-grid">
        <UiCard
          v-for="tile in tiles"
          :key="tile.key"
          class="kpi"
          :title="t(tile.labelKey)"
        >
          <p class="kpi__value">{{ tile.value }}</p>
        </UiCard>
      </div>

      <div class="dashboard__grid">
        <UiCard :title="t('page.dashboard.distribution.status')">
          <ul class="distribution">
            <li v-for="row in statusRows" :key="row.key">
              <UiBadge :tone="statusTone[row.key]">
                {{ t(`case.status.${row.key}`) }}
              </UiBadge>
              <span class="distribution__count">{{ row.count }}</span>
            </li>
          </ul>
          <p v-if="statusRows.length === 0" class="dashboard__hint">
            {{ t("page.dashboard.empty") }}
          </p>
        </UiCard>

        <UiCard :title="t('page.dashboard.distribution.severity')">
          <ul class="distribution">
            <li v-for="row in severityRows" :key="row.key">
              <UiBadge :tone="severityTone[row.key]">
                {{ t(`case.severity.${row.key}`) }}
              </UiBadge>
              <span class="distribution__count">{{ row.count }}</span>
            </li>
          </ul>
          <p v-if="severityRows.length === 0" class="dashboard__hint">
            {{ t("page.dashboard.empty") }}
          </p>
        </UiCard>
      </div>

      <UiCard :title="t('page.dashboard.recentCases')">
        <ul v-if="recentCases.length > 0" class="recent-list">
          <li v-for="row in recentCases" :key="row.id">
            <RouterLink
              class="recent-list__main"
              :to="{ name: 'case-detail', params: { id: row.id } }"
            >
              {{ row.query }}
            </RouterLink>
            <UiBadge :tone="statusTone[row.status]">
              {{ t(`case.status.${row.status}`) }}
            </UiBadge>
            <UiBadge :tone="severityTone[row.severity]">
              {{ t(`case.severity.${row.severity}`) }}
            </UiBadge>
            <span class="recent-list__meta">{{ formatDate(row.createdAt) }}</span>
          </li>
        </ul>
        <p v-else class="dashboard__hint">{{ t("page.dashboard.empty") }}</p>
      </UiCard>

      <UiCard :title="t('page.dashboard.recentHits')">
        <ul v-if="recentHits.length > 0" class="recent-list">
          <li v-for="hit in recentHits" :key="hit.id">
            <span class="recent-list__main">{{ hit.query }}</span>
            <span class="recent-list__meta">{{ hit.rule }}</span>
            <RouterLink
              v-if="hit.caseId"
              class="dashboard__link"
              :to="{ name: 'case-detail', params: { id: hit.caseId } }"
            >
              {{ t("page.dashboard.openCase") }}
            </RouterLink>
          </li>
        </ul>
        <p v-else class="dashboard__hint">{{ t("page.dashboard.empty") }}</p>
      </UiCard>

      <UiCard :title="t('page.dashboard.quickLinks')">
        <div class="quick-links">
          <RouterLink class="dashboard__link" :to="{ name: 'report' }">
            {{ t("page.dashboard.links.report") }}
          </RouterLink>
          <RouterLink class="dashboard__link" :to="{ name: 'patrol' }">
            {{ t("page.dashboard.links.patrol") }}
          </RouterLink>
          <RouterLink class="dashboard__link" :to="{ name: 'admin-connectors' }">
            {{ t("page.dashboard.links.connectors") }}
          </RouterLink>
          <RouterLink class="dashboard__link" :to="{ name: 'admin-llm-providers' }">
            {{ t("page.dashboard.links.llmProviders") }}
          </RouterLink>
        </div>
      </UiCard>
    </template>
  </section>
</template>

<style scoped>
.dashboard {
  display: grid;
  gap: 1rem;
}

.dashboard__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.dashboard__title {
  margin: 0;
  font-size: 1.25rem;
}

.dashboard__subtitle {
  margin: 0.35rem 0 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
}

.dashboard__link {
  color: var(--accent);
  font-size: 0.9rem;
  text-decoration: none;
}

.dashboard__link:hover {
  text-decoration: underline;
}

.dashboard__hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
}

.dashboard__alert {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  color: var(--danger-fg);
  font-size: 0.9rem;
}

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 0.75rem;
}

.kpi__value {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 1.8rem;
  font-weight: 600;
}

.dashboard__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 0.75rem;
}

.distribution {
  display: grid;
  gap: 0.5rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.distribution li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.distribution__count {
  font-family: var(--font-mono);
  font-weight: 600;
}

.recent-list {
  display: grid;
  gap: 0.6rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.recent-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  padding-bottom: 0.6rem;
  border-bottom: 1px solid var(--border);
}

.recent-list li:last-child {
  padding-bottom: 0;
  border-bottom: none;
}

.recent-list__main {
  color: var(--fg);
  font-weight: 600;
  text-decoration: none;
}

.recent-list__main:hover {
  text-decoration: underline;
}

.recent-list__meta {
  color: var(--fg-muted);
  font-size: 0.8rem;
}

.quick-links {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
}
</style>
