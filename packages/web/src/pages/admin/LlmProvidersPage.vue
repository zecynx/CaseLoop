<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { apiAction } from "../../api/actions";
import { ApiError } from "../../api/client";
import { useDemoStore } from "../../stores/demo";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiTable from "../../ui/UiTable.vue";

type LlmPurpose = "patrol" | "attribution" | "description" | "regression";
type LlmProviderType = "openai_compat" | "workers_ai";

interface LlmProvider {
  id: string;
  name: string;
  purpose: LlmPurpose;
  type: LlmProviderType;
  baseUrl: string | null;
  model: string;
  /** The credential itself is never returned by the worker. */
  hasApiKey: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

const LLM_PURPOSES: LlmPurpose[] = [
  "patrol",
  "attribution",
  "description",
  "regression",
];
const LLM_PROVIDER_TYPES: LlmProviderType[] = [
  "openai_compat",
  "workers_ai",
];

const KNOWN_ERRORS = new Set([
  "forbidden",
  "not_found",
  "invalid_params",
  "encryption_not_configured",
  "llm_call_failed",
]);

const { t } = useI18n();
const demo = useDemoStore();

const providers = ref<LlmProvider[]>([]);
const loading = ref(false);
const errorKey = ref<string | null>(null);
const noticeKey = ref<string | null>(null);
const noticeParams = ref<Record<string, string>>({});
const noticeTone = ref<"success" | "danger">("success");

const formOpen = ref(false);
const editingId = ref<string | null>(null);
const editingHasApiKey = ref(false);
const submitting = ref(false);
const formErrorKey = ref<string | null>(null);

const form = reactive({
  name: "",
  purpose: "patrol" as LlmPurpose,
  type: "openai_compat" as LlmProviderType,
  baseUrl: "",
  model: "",
  apiKey: "",
  enabled: true,
});

const testingId = ref<string | null>(null);
const deletingId = ref<string | null>(null);

const columns = computed(() => [
  { key: "name", label: t("page.llmProviders.columns.name") },
  { key: "purpose", label: t("page.llmProviders.columns.purpose") },
  { key: "type", label: t("page.llmProviders.columns.type") },
  { key: "model", label: t("page.llmProviders.columns.model") },
  { key: "enabled", label: t("page.llmProviders.columns.enabled") },
  { key: "apiKey", label: t("page.llmProviders.columns.apiKey") },
  { key: "actions", label: t("page.llmProviders.columns.actions") },
]);

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.llmProviders.errors.${error.code}`;
  }
  return "page.llmProviders.errors.generic";
}

function setNotice(
  key: string,
  tone: "success" | "danger" = "success",
  params: Record<string, string> = {},
) {
  noticeTone.value = tone;
  noticeParams.value = params;
  noticeKey.value = key;
}

function purposeLabel(purpose: LlmPurpose): string {
  return t(`page.llmProviders.purposes.${purpose}`);
}

function typeLabel(type: LlmProviderType): string {
  return t(`page.llmProviders.types.${type}`);
}

async function loadProviders() {
  loading.value = true;
  errorKey.value = null;
  try {
    providers.value = await apiAction<LlmProvider[]>("llmProvider.list", {});
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

function openCreate() {
  editingId.value = null;
  editingHasApiKey.value = false;
  form.name = "";
  form.purpose = "patrol";
  form.type = "openai_compat";
  form.baseUrl = "";
  form.model = "";
  form.apiKey = "";
  form.enabled = true;
  formErrorKey.value = null;
  formOpen.value = true;
}

function openEdit(provider: LlmProvider) {
  editingId.value = provider.id;
  editingHasApiKey.value = provider.hasApiKey;
  form.name = provider.name;
  form.purpose = provider.purpose;
  form.type = provider.type;
  form.baseUrl = provider.baseUrl ?? "";
  form.model = provider.model;
  // The stored key is never returned. An empty value means "keep it".
  form.apiKey = "";
  form.enabled = provider.enabled;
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
  const model = form.model.trim();
  const baseUrl = form.baseUrl.trim();
  if (name === "" || model === "") {
    formErrorKey.value = "page.llmProviders.form.required";
    return;
  }
  if (form.type === "openai_compat" && baseUrl === "") {
    formErrorKey.value = "page.llmProviders.form.baseUrlRequired";
    return;
  }

  const input: Record<string, unknown> = {
    name,
    purpose: form.purpose,
    type: form.type,
    model,
    enabled: form.enabled,
  };
  if (form.type === "openai_compat") {
    input.baseUrl = baseUrl;
  }
  // workers_ai providers have no credential to manage, so the field is hidden
  // and never sent. On edit, an empty key keeps the stored ciphertext.
  if (form.type === "openai_compat" && form.apiKey.trim() !== "") {
    input.apiKey = form.apiKey;
  }

  submitting.value = true;
  noticeKey.value = null;
  try {
    if (editingId.value === null) {
      await apiAction("llmProvider.create", input);
      setNotice("page.llmProviders.notices.created");
    } else {
      await apiAction("llmProvider.update", { ...input, id: editingId.value });
      setNotice("page.llmProviders.notices.updated");
    }
    formOpen.value = false;
    await loadProviders();
  } catch (error) {
    formErrorKey.value = errorKeyFor(error);
  } finally {
    submitting.value = false;
  }
}

async function runTest(provider: LlmProvider) {
  if (testingId.value !== null) return;

  testingId.value = provider.id;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction<{ ok: true }>("llmProvider.test", { id: provider.id });
    setNotice("page.llmProviders.notices.testOk", "success", {
      name: provider.name,
    });
  } catch (error) {
    setNotice(errorKeyFor(error), "danger");
  } finally {
    testingId.value = null;
  }
}

async function deleteProvider(provider: LlmProvider) {
  if (deletingId.value !== null) return;
  if (
    !window.confirm(
      t("page.llmProviders.confirmDelete", { name: provider.name }),
    )
  ) {
    return;
  }

  deletingId.value = provider.id;
  errorKey.value = null;
  noticeKey.value = null;
  try {
    await apiAction("llmProvider.delete", { id: provider.id });
    setNotice("page.llmProviders.notices.deleted");
    await loadProviders();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    deletingId.value = null;
  }
}

onMounted(loadProviders);
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.llmProviders.title") }}</h1>
        <p class="admin-page__subtitle">
          {{ t("page.llmProviders.subtitle") }}
        </p>
      </div>
      <div class="admin-page__actions">
        <UiButton variant="secondary" :disabled="loading" @click="loadProviders">
          {{ t("page.llmProviders.reload") }}
        </UiButton>
        <UiButton v-if="!demo.demo" @click="openCreate">
          {{ t("page.llmProviders.create") }}
        </UiButton>
      </div>
    </header>

    <p class="admin-hint">{{ t("page.llmProviders.hint") }}</p>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>
    <p
      v-if="noticeKey"
      class="admin-notice"
      :class="`admin-notice--${noticeTone}`"
      role="status"
    >
      {{ t(noticeKey, noticeParams) }}
    </p>

    <UiTable
      :columns="columns"
      :rows="providers"
      :empty-text="
        loading ? t('page.llmProviders.loading') : t('page.llmProviders.empty')
      "
    >
      <template #cell-purpose="{ row }">
        <UiBadge tone="accent">{{ purposeLabel(row.purpose) }}</UiBadge>
      </template>
      <template #cell-type="{ row }">
        {{ typeLabel(row.type) }}
      </template>
      <template #cell-model="{ row }">
        <code class="model">{{ row.model }}</code>
      </template>
      <template #cell-enabled="{ row }">
        <UiBadge :tone="row.enabled ? 'success' : 'neutral'">
          {{
            row.enabled
              ? t("page.llmProviders.enabled.yes")
              : t("page.llmProviders.enabled.no")
          }}
        </UiBadge>
      </template>
      <template #cell-apiKey="{ row }">
        <span v-if="row.hasApiKey" class="api-key-set">
          {{ t("page.llmProviders.apiKey.configured") }}
        </span>
        <span v-else class="api-key-unset">
          {{ t("page.llmProviders.apiKey.missing") }}
        </span>
      </template>
      <template #cell-actions="{ row }">
        <div class="row-actions">
          <UiButton v-if="!demo.demo" variant="secondary" @click="openEdit(row)">
            {{ t("page.llmProviders.edit") }}
          </UiButton>
          <UiButton
            variant="secondary"
            :disabled="testingId !== null"
            @click="runTest(row)"
          >
            {{
              testingId === row.id
                ? t("page.llmProviders.testing")
                : t("page.llmProviders.testAction")
            }}
          </UiButton>
          <UiButton
            v-if="!demo.demo"
            variant="danger"
            :disabled="deletingId !== null"
            @click="deleteProvider(row)"
          >
            {{
              deletingId === row.id
                ? t("page.llmProviders.deleting")
                : t("page.llmProviders.deleteAction")
            }}
          </UiButton>
        </div>
      </template>
    </UiTable>

    <Teleport to="body">
      <div v-if="formOpen" class="modal-backdrop" @click.self="closeForm">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="
            editingId === null
              ? t('page.llmProviders.createTitle')
              : t('page.llmProviders.editTitle')
          "
        >
          <header class="modal__header">
            <h2>
              {{
                editingId === null
                  ? t("page.llmProviders.createTitle")
                  : t("page.llmProviders.editTitle")
              }}
            </h2>
            <UiButton variant="ghost" @click="closeForm">
              {{ t("page.llmProviders.close") }}
            </UiButton>
          </header>

          <form class="provider-form" @submit.prevent="submitForm">
            <div class="field">
              <label for="llm-provider-name">
                {{ t("page.llmProviders.form.name") }}
              </label>
              <UiInput
                id="llm-provider-name"
                v-model="form.name"
                :placeholder="t('page.llmProviders.form.namePlaceholder')"
                :disabled="submitting"
              />
            </div>

            <div class="field">
              <label for="llm-provider-purpose">
                {{ t("page.llmProviders.form.purpose") }}
              </label>
              <select
                id="llm-provider-purpose"
                v-model="form.purpose"
                class="ui-select"
                :disabled="submitting"
              >
                <option
                  v-for="purpose in LLM_PURPOSES"
                  :key="purpose"
                  :value="purpose"
                >
                  {{ purposeLabel(purpose) }}
                </option>
              </select>
            </div>

            <div class="field">
              <label for="llm-provider-type">
                {{ t("page.llmProviders.form.type") }}
              </label>
              <select
                id="llm-provider-type"
                v-model="form.type"
                class="ui-select"
                :disabled="submitting"
              >
                <option
                  v-for="type in LLM_PROVIDER_TYPES"
                  :key="type"
                  :value="type"
                >
                  {{ typeLabel(type) }}
                </option>
              </select>
            </div>

            <div class="field">
              <label for="llm-provider-model">
                {{ t("page.llmProviders.form.model") }}
              </label>
              <UiInput
                id="llm-provider-model"
                v-model="form.model"
                :placeholder="t('page.llmProviders.form.modelPlaceholder')"
                :disabled="submitting"
              />
            </div>

            <div v-if="form.type === 'openai_compat'" class="field field--wide">
              <label for="llm-provider-base-url">
                {{ t("page.llmProviders.form.baseUrl") }}
              </label>
              <UiInput
                id="llm-provider-base-url"
                v-model="form.baseUrl"
                :placeholder="t('page.llmProviders.form.baseUrlPlaceholder')"
                :disabled="submitting"
              />
              <p class="field__hint">
                {{ t("page.llmProviders.form.baseUrlHint") }}
              </p>
            </div>

            <div
              v-if="form.type === 'openai_compat'"
              class="field field--wide"
            >
              <label for="llm-provider-api-key">
                {{ t("page.llmProviders.form.apiKey") }}
              </label>
              <UiInput
                id="llm-provider-api-key"
                v-model="form.apiKey"
                type="password"
                :placeholder="
                  editingId !== null && editingHasApiKey
                    ? t('page.llmProviders.form.apiKeyKeep')
                    : t('page.llmProviders.form.apiKeyPlaceholder')
                "
                autocomplete="new-password"
                :disabled="submitting"
              />
              <p class="field__hint">
                {{
                  editingId !== null && editingHasApiKey
                    ? t("page.llmProviders.form.apiKeyKeepHint")
                    : t("page.llmProviders.form.apiKeyHint")
                }}
              </p>
            </div>

            <label class="field field--wide checkbox-field">
              <input
                v-model="form.enabled"
                type="checkbox"
                :disabled="submitting"
              />
              <span>{{ t("page.llmProviders.form.enabled") }}</span>
            </label>

            <p
              v-if="formErrorKey"
              class="admin-alert field--wide"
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
                {{ t("page.llmProviders.cancel") }}
              </UiButton>
              <UiButton
                type="submit"
                :disabled="
                  submitting ||
                  form.name.trim() === '' ||
                  form.model.trim() === ''
                "
              >
                {{
                  submitting
                    ? t("page.llmProviders.form.submitting")
                    : editingId === null
                      ? t("page.llmProviders.form.submitCreate")
                      : t("page.llmProviders.form.submitUpdate")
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

.model {
  font-size: 0.82rem;
  overflow-wrap: anywhere;
}

.api-key-set {
  color: var(--success);
  font-size: 0.85rem;
}

.api-key-unset {
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.row-actions {
  display: flex;
  gap: 0.4rem;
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
  width: min(640px, 100%);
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

.provider-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.9rem;
  margin-top: 1rem;
}

.field {
  display: grid;
  gap: 0.35rem;
}

.field--wide {
  grid-column: 1 / -1;
}

.field label {
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.field__hint {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.8rem;
  line-height: 1.4;
}

.checkbox-field {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--fg);
  font-size: 0.9rem;
}

.checkbox-field input {
  width: 1rem;
  height: 1rem;
  accent-color: var(--accent);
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

@media (max-width: 640px) {
  .provider-form {
    grid-template-columns: 1fr;
  }
}
</style>
