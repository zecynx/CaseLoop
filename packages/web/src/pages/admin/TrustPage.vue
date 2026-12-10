<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { apiAction } from "../../api/actions";
import { ApiError } from "../../api/client";
import { useAuthStore } from "../../stores/auth";
import { useDemoStore } from "../../stores/demo";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiTable from "../../ui/UiTable.vue";

type Trust = "auto" | "confirm";

interface TrustRow {
  action: string;
  trustDefault: Trust;
  trust: Trust;
  overridden: boolean;
}

const TRUST_LEVELS: Trust[] = ["auto", "confirm"];

const KNOWN_ERRORS = new Set([
  "forbidden",
  "invalid_params",
  "trust_requires_human",
  "token_scope_denied",
]);

const { t } = useI18n();
const demo = useDemoStore();
const auth = useAuthStore();

const canEdit = computed(() => auth.role === "tenant_admin");

const rows = ref<TrustRow[]>([]);
const loading = ref(false);
const errorKey = ref<string | null>(null);
const busyAction = ref<string | null>(null);

const columns = computed(() => [
  { key: "action", label: t("page.trust.columns.action") },
  { key: "trustDefault", label: t("page.trust.columns.trustDefault") },
  { key: "trust", label: t("page.trust.columns.trust") },
  { key: "overridden", label: t("page.trust.columns.overridden") },
  { key: "actions", label: t("page.trust.columns.actions") },
]);

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.trust.errors.${error.code}`;
  }
  return "page.trust.errors.generic";
}

function trustLabel(trust: Trust): string {
  return t(`page.trust.levels.${trust}`);
}

function trustTone(trust: Trust): "success" | "warning" {
  return trust === "auto" ? "success" : "warning";
}

async function loadTrust() {
  loading.value = true;
  errorKey.value = null;
  try {
    const result = await apiAction<{ rows: TrustRow[] }>("trust.list", {});
    rows.value = result.rows;
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

async function updateTrust(row: TrustRow, event: Event) {
  const select = event.target as HTMLSelectElement;
  const trust = select.value as Trust;
  if (!canEdit.value || trust === row.trust) return;

  busyAction.value = row.action;
  errorKey.value = null;
  try {
    await apiAction("trust.set", { action: row.action, trust });
    await loadTrust();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
    // Make the select reflect the persisted value again.
    select.value = row.trust;
  } finally {
    busyAction.value = null;
  }
}

onMounted(loadTrust);
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.trust.title") }}</h1>
        <p class="admin-page__subtitle">{{ t("page.trust.subtitle") }}</p>
      </div>
      <UiButton variant="secondary" :disabled="loading" @click="loadTrust">
        {{ t("page.trust.reload") }}
      </UiButton>
    </header>

    <p v-if="!canEdit" class="admin-hint">
      {{ t("page.trust.readOnlyHint") }}
    </p>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <UiTable
      :columns="columns"
      :rows="rows"
      :empty-text="loading ? t('page.trust.loading') : t('page.trust.empty')"
    >
      <template #cell-action="{ value }">
        <code>{{ value }}</code>
      </template>
      <template #cell-trustDefault="{ value }">
        <UiBadge :tone="trustTone(value as Trust)">
          {{ trustLabel(value as Trust) }}
        </UiBadge>
      </template>
      <template #cell-trust="{ value }">
        <UiBadge :tone="trustTone(value as Trust)">
          {{ trustLabel(value as Trust) }}
        </UiBadge>
      </template>
      <template #cell-overridden="{ value }">
        <UiBadge :tone="value ? 'accent' : 'neutral'">
          {{
            value
              ? t("page.trust.overridden.yes")
              : t("page.trust.overridden.no")
          }}
        </UiBadge>
      </template>
      <template #cell-actions="{ row }">
        <select
          class="ui-select trust-select"
          :value="row.trust"
          :disabled="demo.demo || !canEdit || loading || busyAction !== null"
          :aria-label="t('page.trust.setFor', { action: row.action })"
          @change="updateTrust(row as TrustRow, $event)"
        >
          <option
            v-for="level in TRUST_LEVELS"
            :key="level"
            :value="level"
          >
            {{ trustLabel(level) }}
          </option>
        </select>
      </template>
    </UiTable>
  </section>
</template>

<style scoped>
.admin-page {
  display: grid;
  gap: 1rem;
}

.admin-page__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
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

.admin-hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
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

.trust-select {
  min-height: 2.1rem;
  padding: 0 0.5rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--fg);
  font: inherit;
  font-size: 0.85rem;
}

.trust-select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  border-color: var(--accent);
}

.trust-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
