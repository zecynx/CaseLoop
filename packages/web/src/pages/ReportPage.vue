<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import { apiAction } from "../api/actions";
import { ApiError } from "../api/client";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";

type CaseSeverity = "low" | "medium" | "high" | "critical";

interface CreatedCase {
  id: string;
  query: string;
  deduped?: boolean;
}

const CASE_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const satisfies readonly CaseSeverity[];

const { t } = useI18n();
const router = useRouter();

const KNOWN_ERRORS = new Set([
  "forbidden",
  "invalid_params",
  "trust_requires_human",
  "token_scope_denied",
]);

const query = ref("");
const description = ref("");
const severity = ref<CaseSeverity | "">("");
const submitting = ref(false);
const errorKey = ref<string | null>(null);

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.report.errors.${error.code}`;
  }
  return "page.report.errors.generic";
}

async function submit() {
  if (submitting.value) return;
  const trimmedQuery = query.value.trim();
  if (trimmedQuery === "") return;

  submitting.value = true;
  errorKey.value = null;
  try {
    // The web form is a manual report; it does not create a separate source.
    const input: Record<string, string> = {
      query: trimmedQuery,
      source: "manual",
    };
    const trimmedDescription = description.value.trim();
    if (trimmedDescription !== "") {
      input.description = trimmedDescription;
    }
    const chosenSeverity = severity.value;
    if (chosenSeverity !== "") {
      input.severity = chosenSeverity;
    }

    const created = await apiAction<CreatedCase>("case.create", input);
    await router.push({
      name: "case-detail",
      params: { id: created.id },
      query: {
        notice: created.deduped === true ? "deduped" : "enrichment_pending",
      },
    });
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <section class="report-page">
    <header class="report-page__header">
      <h1 class="report-page__title">{{ t("page.report.title") }}</h1>
      <p class="report-page__subtitle">{{ t("page.report.subtitle") }}</p>
    </header>

    <UiCard :title="t('page.report.formTitle')">
      <form class="report-form" @submit.prevent="submit">
        <div class="field">
          <label for="report-query">{{ t("page.report.form.query") }}</label>
          <UiInput
            id="report-query"
            v-model="query"
            :placeholder="t('page.report.form.queryPlaceholder')"
            :disabled="submitting"
          />
        </div>
        <div class="field">
          <label for="report-description">
            {{ t("page.report.form.description") }}
          </label>
          <textarea
            id="report-description"
            v-model="description"
            class="ui-textarea"
            rows="4"
            :placeholder="t('page.report.form.descriptionPlaceholder')"
            :disabled="submitting"
          />
        </div>
        <div class="field">
          <label for="report-severity">
            {{ t("page.report.form.severity") }}
          </label>
          <select
            id="report-severity"
            v-model="severity"
            class="ui-select"
            :disabled="submitting"
          >
            <option value="">{{ t("page.report.form.severityUnset") }}</option>
            <option
              v-for="option in CASE_SEVERITIES"
              :key="option"
              :value="option"
            >
              {{ t(`case.severity.${option}`) }}
            </option>
          </select>
        </div>

        <p v-if="errorKey" class="page-alert" role="alert">
          {{ t(errorKey) }}
        </p>

        <div class="report-form__actions">
          <UiButton
            type="submit"
            :disabled="submitting || query.trim() === ''"
          >
            {{
              submitting
                ? t("page.report.submitting")
                : t("page.report.submit")
            }}
          </UiButton>
        </div>
      </form>
      <p class="report-hint">{{ t("page.report.hint") }}</p>
    </UiCard>
  </section>
</template>

<style scoped>
.report-page {
  display: grid;
  gap: 1rem;
}

.report-page__header {
  display: grid;
  gap: 0.35rem;
}

.report-page__title {
  margin: 0;
  font-size: 1.25rem;
}

.report-page__subtitle {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

.report-form {
  display: grid;
  gap: 0.9rem;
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

.report-form__actions {
  display: flex;
  justify-content: flex-end;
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

.report-hint {
  margin: 0.9rem 0 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
  line-height: 1.5;
}
</style>
