<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { apiAction } from "../../api/actions";
import { ApiError } from "../../api/client";
import type { QjIntegration, QjJudgingMode } from "../../api/types";
import { useDemoStore } from "../../stores/demo";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiCard from "../../ui/UiCard.vue";
import UiInput from "../../ui/UiInput.vue";

const JUDGING_MODES: QjJudgingMode[] = [
  "human_llm",
  "llm_panel",
  "llm_cascade",
];

const KNOWN_ERRORS = new Set([
  "forbidden",
  "invalid_params",
  "encryption_not_configured",
]);

const { t } = useI18n();
const demo = useDemoStore();

const config = ref<QjIntegration | null>(null);
const loading = ref(false);
const errorKey = ref<string | null>(null);
const noticeKey = ref<string | null>(null);
const noticeTone = ref<"success" | "danger">("success");
const submitting = ref(false);
const deleting = ref(false);

const form = reactive({
  baseUrl: "",
  projectId: "",
  token: "",
  judgingMode: "llm_panel" as QjJudgingMode,
  llmConfigIds: ["", ""] as string[],
});

const isConfigured = computed(() => config.value?.configured === true);
const needsTwoConfigs = computed(() => form.judgingMode !== "human_llm");

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.qjIntegration.errors.${error.code}`;
  }
  return "page.qjIntegration.errors.generic";
}

function modeLabel(mode: QjJudgingMode): string {
  return t(`page.qjIntegration.modes.${mode}`);
}

function applyConfig(value: QjIntegration): void {
  config.value = value;
  form.baseUrl = value.baseUrl ?? "";
  form.projectId = value.projectId ?? "";
  form.token = "";
  form.judgingMode = value.judgingMode ?? "llm_panel";
  form.llmConfigIds = [
    value.llmConfigIds?.[0] ?? "",
    value.llmConfigIds?.[1] ?? "",
  ];
}

function resetForm(): void {
  form.baseUrl = "";
  form.projectId = "";
  form.token = "";
  form.judgingMode = "llm_panel";
  form.llmConfigIds = ["", ""];
}

async function loadConfig(): Promise<void> {
  loading.value = true;
  errorKey.value = null;
  try {
    const value = await apiAction<QjIntegration>("qjsIntegration.get", {});
    if (value.configured) {
      applyConfig(value);
    } else {
      config.value = value;
      resetForm();
    }
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  if (submitting.value) return;

  errorKey.value = null;
  noticeKey.value = null;

  const baseUrl = form.baseUrl.trim();
  const projectId = form.projectId.trim();
  const token = form.token.trim();
  if (baseUrl === "" || projectId === "" || token === "") {
    errorKey.value = "page.qjIntegration.errors.required";
    return;
  }
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("protocol");
    }
  } catch {
    errorKey.value = "page.qjIntegration.errors.baseUrl";
    return;
  }

  const ids = needsTwoConfigs.value
    ? form.llmConfigIds.map((id) => id.trim())
    : [form.llmConfigIds[0]?.trim() ?? ""];
  if (ids.some((id) => id === "")) {
    errorKey.value = "page.qjIntegration.errors.llmConfigRequired";
    return;
  }
  if (needsTwoConfigs.value && ids[0] === ids[1]) {
    errorKey.value = "page.qjIntegration.errors.llmConfigDistinct";
    return;
  }

  submitting.value = true;
  try {
    await apiAction("qjsIntegration.set", {
      baseUrl,
      projectId,
      token,
      judgingMode: form.judgingMode,
      llmConfigIds: ids,
    });
    noticeTone.value = "success";
    noticeKey.value = "page.qjIntegration.notices.saved";
    form.token = "";
    await loadConfig();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    submitting.value = false;
  }
}

async function remove(): Promise<void> {
  if (deleting.value) return;
  if (!window.confirm(t("page.qjIntegration.confirmDelete"))) return;

  deleting.value = true;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction("qjsIntegration.delete", {});
    config.value = { configured: false, token: "" };
    resetForm();
    noticeTone.value = "success";
    noticeKey.value = "page.qjIntegration.notices.deleted";
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    deleting.value = false;
  }
}

onMounted(loadConfig);
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.qjIntegration.title") }}</h1>
        <p class="admin-page__subtitle">
          {{ t("page.qjIntegration.subtitle") }}
        </p>
      </div>
      <div class="admin-page__actions">
        <UiButton variant="secondary" :disabled="loading" @click="loadConfig">
          {{ t("page.qjIntegration.reload") }}
        </UiButton>
        <UiButton
          v-if="isConfigured && !demo.demo"
          variant="danger"
          :disabled="deleting"
          @click="remove"
        >
          {{
            deleting
              ? t("page.qjIntegration.deleting")
              : t("page.qjIntegration.deleteAction")
          }}
        </UiButton>
      </div>
    </header>

    <p class="admin-hint">{{ t("page.qjIntegration.hint") }}</p>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>
    <p
      v-if="noticeKey"
      class="admin-notice"
      :class="{ 'admin-notice--danger': noticeTone === 'danger' }"
      role="status"
    >
      {{ t(noticeKey) }}
    </p>

    <UiCard :title="t('page.qjIntegration.statusTitle')">
      <div v-if="isConfigured" class="qj-status">
        <UiBadge tone="success">
          {{ t("page.qjIntegration.configured") }}
        </UiBadge>
        <dl class="qj-status__meta">
          <div>
            <dt>{{ t("page.qjIntegration.form.baseUrl") }}</dt>
            <dd>{{ config?.baseUrl }}</dd>
          </div>
          <div>
            <dt>{{ t("page.qjIntegration.form.projectId") }}</dt>
            <dd>{{ config?.projectId }}</dd>
          </div>
          <div>
            <dt>{{ t("page.qjIntegration.form.judgingMode") }}</dt>
            <dd>
              {{
                config?.judgingMode
                  ? modeLabel(config.judgingMode)
                  : t("page.qjIntegration.unknown")
              }}
            </dd>
          </div>
          <div>
            <dt>{{ t("page.qjIntegration.form.token") }}</dt>
            <dd class="qj-status__token">{{ config?.token }}</dd>
          </div>
        </dl>
      </div>
      <p v-else class="admin-hint">
        {{ t("page.qjIntegration.notConfigured") }}
      </p>
    </UiCard>

    <UiCard :title="t('page.qjIntegration.formTitle')">
      <form class="qj-form" @submit.prevent="save">
        <div class="qj-form__grid">
          <div class="field">
            <label for="qj-base-url">
              {{ t("page.qjIntegration.form.baseUrl") }}
            </label>
            <UiInput
              id="qj-base-url"
              v-model="form.baseUrl"
              :placeholder="t('page.qjIntegration.form.baseUrlPlaceholder')"
              :disabled="submitting"
            />
          </div>
          <div class="field">
            <label for="qj-project-id">
              {{ t("page.qjIntegration.form.projectId") }}
            </label>
            <UiInput
              id="qj-project-id"
              v-model="form.projectId"
              :placeholder="t('page.qjIntegration.form.projectIdPlaceholder')"
              :disabled="submitting"
            />
          </div>
        </div>

        <div class="field">
          <label for="qj-token">
            {{ t("page.qjIntegration.form.token") }}
          </label>
          <UiInput
            id="qj-token"
            v-model="form.token"
            type="password"
            autocomplete="new-password"
            :placeholder="t('page.qjIntegration.form.tokenPlaceholder')"
            :disabled="submitting"
          />
          <p class="admin-hint">{{ t("page.qjIntegration.form.tokenHint") }}</p>
        </div>

        <div class="qj-form__grid">
          <div class="field">
            <label for="qj-mode">
              {{ t("page.qjIntegration.form.judgingMode") }}
            </label>
            <select
              id="qj-mode"
              v-model="form.judgingMode"
              class="ui-select"
              :disabled="submitting"
            >
              <option v-for="mode in JUDGING_MODES" :key="mode" :value="mode">
                {{ modeLabel(mode) }}
              </option>
            </select>
          </div>
        </div>

        <div class="qj-form__grid">
          <div class="field">
            <label for="qj-llm-1">
              {{ t("page.qjIntegration.form.llmConfig1") }}
            </label>
            <UiInput
              id="qj-llm-1"
              v-model="form.llmConfigIds[0]"
              :placeholder="t('page.qjIntegration.form.llmConfigPlaceholder')"
              :disabled="submitting"
            />
          </div>
          <div v-if="needsTwoConfigs" class="field">
            <label for="qj-llm-2">
              {{ t("page.qjIntegration.form.llmConfig2") }}
            </label>
            <UiInput
              id="qj-llm-2"
              v-model="form.llmConfigIds[1]"
              :placeholder="t('page.qjIntegration.form.llmConfigPlaceholder')"
              :disabled="submitting"
            />
          </div>
        </div>

        <p class="admin-hint">
          {{
            needsTwoConfigs
              ? t("page.qjIntegration.form.twoConfigsHint")
              : t("page.qjIntegration.form.oneConfigHint")
          }}
        </p>

        <div class="qj-form__actions">
          <UiButton v-if="!demo.demo" type="submit" :disabled="submitting">
            {{
              submitting
                ? t("page.qjIntegration.form.saving")
                : t("page.qjIntegration.form.save")
            }}
          </UiButton>
        </div>
      </form>
    </UiCard>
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

.admin-page__actions {
  display: flex;
  gap: 0.5rem;
}

.admin-hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
  line-height: 1.5;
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

.admin-notice {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--success);
  border-radius: var(--radius-sm);
  color: var(--success);
  font-size: 0.85rem;
  line-height: 1.4;
}

.admin-notice--danger {
  border-color: var(--danger);
  color: var(--danger);
}

.qj-status {
  display: grid;
  gap: 0.75rem;
}

.qj-status__meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 0.75rem;
  margin: 0;
}

.qj-status__meta dt {
  color: var(--fg-muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.qj-status__meta dd {
  margin: 0.2rem 0 0;
  font-size: 0.9rem;
  overflow-wrap: anywhere;
}

.qj-status__token {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.qj-form {
  display: grid;
  gap: 1rem;
}

.qj-form__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0.85rem;
}

.qj-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
}

.field {
  display: grid;
  gap: 0.35rem;
}

.field label {
  color: var(--fg-muted);
  font-size: 0.85rem;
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
</style>
