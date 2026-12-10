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

type ConnectorType = "generic" | "elasticsearch" | "solr";
type AuthType = "none" | "header" | "query";

interface ConnectorAuthConfig {
  type: AuthType;
  name: string;
  value: string;
}

interface RequestTemplate {
  method: "GET" | "POST";
  path: string;
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  body: string | null;
}

interface ResponseMapping {
  items: string;
  fields: {
    item_id: string;
    title?: string;
    category?: string;
    imageUrl?: string;
    price?: string;
    attrs?: Record<string, string>;
  };
}

interface Connector {
  id: string;
  name: string;
  type: ConnectorType;
  endpoint: string;
  /** Masked by the worker: value is always "••••". */
  authConfig: ConnectorAuthConfig;
  requestTpl: RequestTemplate;
  responseMap: ResponseMapping;
}

interface NormalizedItem {
  item_id: string;
  title: string | null;
  category: string | null;
  imageUrl: string | null;
  price: string | null;
  attrs: Record<string, unknown> | null;
  rank: number;
}

interface ConnectorTestResult {
  ok: boolean;
  itemCount?: number;
  sample?: NormalizedItem[];
  error?: { code: string; message: string };
}

interface ConnectorPreset {
  type: ConnectorType;
  name: string;
  requestTpl: RequestTemplate;
  responseMap: ResponseMapping;
}

/**
 * Mirrors packages/worker/src/connector/presets.ts. The worker's
 * CONNECTOR_PRESETS is the source of truth: if a preset changes there, copy it
 * here as well. These only pre-fill the create form; every request is still
 * validated by the worker at CRUD and fetch time.
 */
const CONNECTOR_PRESETS: ConnectorPreset[] = [
  {
    type: "generic",
    name: "Generic REST",
    requestTpl: {
      method: "GET",
      path: "",
      headers: {},
      queryParams: { q: "{{query}}", size: "{{size}}" },
      body: null,
    },
    responseMap: {
      items: "$.data[*]",
      fields: {
        item_id: "$.id",
        title: "$.title",
        category: "$.category",
        imageUrl: "$.image_url",
        price: "$.price",
      },
    },
  },
  {
    type: "elasticsearch",
    name: "Elasticsearch",
    requestTpl: {
      method: "POST",
      path: "/_search",
      headers: {},
      queryParams: {},
      body: '{"size": {{size}}, "query": {"match": {"title": "{{query_json}}"}}}',
    },
    responseMap: {
      items: "$.hits.hits[*]",
      fields: {
        item_id: "$._source.id",
        title: "$._source.title",
        category: "$._source.category",
        imageUrl: "$._source.image_url",
        price: "$._source.price",
      },
    },
  },
  {
    type: "solr",
    name: "Solr",
    requestTpl: {
      method: "GET",
      path: "/select",
      headers: {},
      queryParams: { q: "{{query}}", rows: "{{size}}", wt: "json" },
      body: null,
    },
    responseMap: {
      items: "$.response.docs[*]",
      fields: {
        item_id: "$.id",
        title: "$.title",
        category: "$.category",
        imageUrl: "$.image_url",
        price: "$.price",
      },
    },
  },
];

const CONNECTOR_TYPES: ConnectorType[] = [
  "generic",
  "elasticsearch",
  "solr",
];
const AUTH_TYPES: AuthType[] = ["none", "header", "query"];

const KNOWN_ERRORS = new Set([
  "forbidden",
  "not_found",
  "invalid_params",
  "encryption_not_configured",
  "invalid_config",
  "fetch_failed",
  "http_error",
  "invalid_json",
  "mapping_error",
]);

interface AuthSubmission {
  authConfig: ConnectorAuthConfig | null;
  errorKey: string | null;
}

const { t } = useI18n();
const demo = useDemoStore();

const connectors = ref<Connector[]>([]);
const loading = ref(false);
const errorKey = ref<string | null>(null);

const formOpen = ref(false);
const editingId = ref<string | null>(null);
/** Auth type of the connector being edited (null while creating). */
const editingAuthType = ref<AuthType | null>(null);
const submitting = ref(false);
const formErrorKey = ref<string | null>(null);
const requestTplTouched = ref(false);
const responseMapTouched = ref(false);

const form = reactive({
  name: "",
  type: "generic" as ConnectorType,
  endpoint: "",
  authType: "none" as AuthType,
  authName: "",
  authValue: "",
  requestTpl: "",
  responseMap: "",
});

const testOpen = ref(false);
const testingConnector = ref<Connector | null>(null);
const testQuery = ref("");
const testRunning = ref(false);
const testResult = ref<ConnectorTestResult | null>(null);
const testErrorKey = ref<string | null>(null);
const deletingId = ref<string | null>(null);

const columns = computed(() => [
  { key: "name", label: t("page.connectors.columns.name") },
  { key: "type", label: t("page.connectors.columns.type") },
  { key: "endpoint", label: t("page.connectors.columns.endpoint") },
  { key: "auth", label: t("page.connectors.columns.auth") },
  { key: "actions", label: t("page.connectors.columns.actions") },
]);

const requestTplError = computed(
  () => requestTplTouched.value && !isJsonObject(form.requestTpl),
);
const responseMapError = computed(
  () => responseMapTouched.value && !isJsonObject(form.responseMap),
);

/**
 * Client-side guard only: the worker's zod schemas still validate method,
 * paths, JSONPath syntax and required fields on save.
 */
function isJsonObject(text: string): boolean {
  if (text.trim() === "") return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.connectors.errors.${error.code}`;
  }
  return "page.connectors.errors.generic";
}

function typeLabel(type: ConnectorType): string {
  return t(`page.connectors.types.${type}`);
}

function authTypeLabel(type: AuthType): string {
  return t(`page.connectors.auth.types.${type}`);
}

function testErrorLabel(code: string): string {
  return KNOWN_ERRORS.has(code)
    ? t(`page.connectors.errors.${code}`)
    : code;
}

function setTemplates(
  requestTpl: RequestTemplate,
  responseMap: ResponseMapping,
) {
  form.requestTpl = JSON.stringify(requestTpl, null, 2);
  form.responseMap = JSON.stringify(responseMap, null, 2);
  requestTplTouched.value = false;
  responseMapTouched.value = false;
}

function applyPreset(preset: ConnectorPreset) {
  form.type = preset.type;
  setTemplates(preset.requestTpl, preset.responseMap);
}

function markRequestTplTouched() {
  requestTplTouched.value = true;
}

function markResponseMapTouched() {
  responseMapTouched.value = true;
}

async function loadConnectors() {
  loading.value = true;
  errorKey.value = null;
  try {
    connectors.value = await apiAction<Connector[]>("connector.list", {});
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

function openCreate() {
  editingId.value = null;
  editingAuthType.value = null;
  form.name = "";
  form.type = "generic";
  form.endpoint = "";
  form.authType = "none";
  form.authName = "";
  form.authValue = "";
  formErrorKey.value = null;

  const preset =
    CONNECTOR_PRESETS.find((entry) => entry.type === "generic") ??
    CONNECTOR_PRESETS[0];
  setTemplates(preset.requestTpl, preset.responseMap);
  formOpen.value = true;
}

function openEdit(connector: Connector) {
  editingId.value = connector.id;
  editingAuthType.value = connector.authConfig.type;
  form.name = connector.name;
  form.type = connector.type;
  form.endpoint = connector.endpoint;
  form.authType = connector.authConfig.type;
  // The stored credential is never returned. Both fields start empty, and an
  // empty pair means "keep the existing auth config" on submit.
  form.authName = "";
  form.authValue = "";
  formErrorKey.value = null;
  setTemplates(connector.requestTpl, connector.responseMap);
  formOpen.value = true;
}

function closeForm() {
  formOpen.value = false;
}

/**
 * Decides what to send for authConfig:
 * - create always sends one (empty strings when type is none),
 * - edit omits it when the type is unchanged and both fields are empty, so
 *   the worker keeps the stored ciphertext,
 * - non-none types require both a name and a value.
 */
function authConfigForSubmit(): AuthSubmission {
  const type = form.authType;
  const name = form.authName.trim();
  const value = form.authValue;

  if (type === "none") {
    if (editingId.value === null || editingAuthType.value !== "none") {
      return { authConfig: { type, name: "", value: "" }, errorKey: null };
    }
    return { authConfig: null, errorKey: null };
  }

  const hasInput = name !== "" || value !== "";
  if (
    editingId.value !== null &&
    editingAuthType.value === type &&
    !hasInput
  ) {
    return { authConfig: null, errorKey: null };
  }
  if (name === "" || value === "") {
    return { authConfig: null, errorKey: "page.connectors.form.authRequired" };
  }
  return { authConfig: { type, name, value }, errorKey: null };
}

async function submitForm() {
  if (submitting.value) return;

  formErrorKey.value = null;
  requestTplTouched.value = true;
  responseMapTouched.value = true;

  const name = form.name.trim();
  const endpoint = form.endpoint.trim();
  if (name === "" || endpoint === "") {
    formErrorKey.value = "page.connectors.form.required";
    return;
  }
  if (!isJsonObject(form.requestTpl) || !isJsonObject(form.responseMap)) {
    return;
  }

  const auth = authConfigForSubmit();
  if (auth.errorKey !== null) {
    formErrorKey.value = auth.errorKey;
    return;
  }

  let requestTpl: unknown;
  let responseMap: unknown;
  try {
    requestTpl = JSON.parse(form.requestTpl);
    responseMap = JSON.parse(form.responseMap);
  } catch {
    return;
  }

  submitting.value = true;
  try {
    const input: Record<string, unknown> = {
      name,
      type: form.type,
      endpoint,
      requestTpl,
      responseMap,
    };
    if (auth.authConfig !== null) {
      input.authConfig = auth.authConfig;
    }

    if (editingId.value === null) {
      if (auth.authConfig === null) {
        formErrorKey.value = "page.connectors.form.authRequired";
        return;
      }
      await apiAction("connector.create", input);
    } else {
      await apiAction("connector.update", { ...input, id: editingId.value });
    }

    formOpen.value = false;
    await loadConnectors();
  } catch (error) {
    formErrorKey.value = errorKeyFor(error);
  } finally {
    submitting.value = false;
  }
}

function openTest(connector: Connector) {
  testingConnector.value = connector;
  testQuery.value = "";
  testResult.value = null;
  testErrorKey.value = null;
  testOpen.value = true;
}

function closeTest() {
  testOpen.value = false;
}

async function runTest() {
  const connector = testingConnector.value;
  if (connector === null || testRunning.value) return;

  const query = testQuery.value.trim();
  if (query === "") return;

  testRunning.value = true;
  testErrorKey.value = null;
  testResult.value = null;
  try {
    testResult.value = await apiAction<ConnectorTestResult>("connector.test", {
      id: connector.id,
      query,
    });
  } catch (error) {
    testErrorKey.value = errorKeyFor(error);
  } finally {
    testRunning.value = false;
  }
}

async function deleteConnector(connector: Connector) {
  if (deletingId.value !== null) return;
  if (
    !window.confirm(
      t("page.connectors.confirmDelete", { name: connector.name }),
    )
  ) {
    return;
  }

  deletingId.value = connector.id;
  errorKey.value = null;
  try {
    await apiAction("connector.delete", { id: connector.id });
    await loadConnectors();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    deletingId.value = null;
  }
}

onMounted(loadConnectors);
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.connectors.title") }}</h1>
        <p class="admin-page__subtitle">{{ t("page.connectors.subtitle") }}</p>
      </div>
      <div class="admin-page__actions">
        <UiButton variant="secondary" :disabled="loading" @click="loadConnectors">
          {{ t("page.connectors.reload") }}
        </UiButton>
        <UiButton v-if="!demo.demo" @click="openCreate">
          {{ t("page.connectors.create") }}
        </UiButton>
      </div>
    </header>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <UiTable
      :columns="columns"
      :rows="connectors"
      :empty-text="
        loading ? t('page.connectors.loading') : t('page.connectors.empty')
      "
    >
      <template #cell-type="{ row }">
        <UiBadge>{{ typeLabel(row.type) }}</UiBadge>
      </template>
      <template #cell-endpoint="{ row }">
        <code class="endpoint">{{ row.endpoint }}</code>
      </template>
      <template #cell-auth="{ row }">
        <span v-if="row.authConfig.type === 'none'">
          {{ t("page.connectors.auth.types.none") }}
        </span>
        <span v-else class="auth-cell">
          <UiBadge>{{ authTypeLabel(row.authConfig.type) }}</UiBadge>
          <code>{{ row.authConfig.name }}</code>
          <code>{{ row.authConfig.value }}</code>
        </span>
      </template>
      <template #cell-actions="{ row }">
        <div class="row-actions">
          <UiButton v-if="!demo.demo" variant="secondary" @click="openEdit(row)">
            {{ t("page.connectors.edit") }}
          </UiButton>
          <UiButton variant="secondary" @click="openTest(row)">
            {{ t("page.connectors.testAction") }}
          </UiButton>
          <UiButton
            v-if="!demo.demo"
            variant="danger"
            :disabled="deletingId !== null"
            @click="deleteConnector(row)"
          >
            {{
              deletingId === row.id
                ? t("page.connectors.deleting")
                : t("page.connectors.deleteAction")
            }}
          </UiButton>
        </div>
      </template>
    </UiTable>

    <Teleport to="body">
      <div v-if="formOpen" class="modal-backdrop" @click.self="closeForm">
        <div
          class="modal modal--wide"
          role="dialog"
          aria-modal="true"
          :aria-label="
            editingId === null
              ? t('page.connectors.createTitle')
              : t('page.connectors.editTitle')
          "
        >
          <header class="modal__header">
            <h2>
              {{
                editingId === null
                  ? t("page.connectors.createTitle")
                  : t("page.connectors.editTitle")
              }}
            </h2>
            <UiButton variant="ghost" @click="closeForm">
              {{ t("page.connectors.close") }}
            </UiButton>
          </header>

          <form class="connector-form" @submit.prevent="submitForm">
            <div class="field">
              <label for="connector-name">
                {{ t("page.connectors.form.name") }}
              </label>
              <UiInput
                id="connector-name"
                v-model="form.name"
                :placeholder="t('page.connectors.form.namePlaceholder')"
                :disabled="submitting"
              />
            </div>

            <div class="field">
              <label for="connector-type">
                {{ t("page.connectors.form.type") }}
              </label>
              <select
                id="connector-type"
                v-model="form.type"
                class="ui-select"
                :disabled="submitting"
              >
                <option
                  v-for="type in CONNECTOR_TYPES"
                  :key="type"
                  :value="type"
                >
                  {{ typeLabel(type) }}
                </option>
              </select>
            </div>

            <div class="field field--wide">
              <label for="connector-endpoint">
                {{ t("page.connectors.form.endpoint") }}
              </label>
              <UiInput
                id="connector-endpoint"
                v-model="form.endpoint"
                :placeholder="t('page.connectors.form.endpointPlaceholder')"
                :disabled="submitting"
              />
            </div>

            <div class="field field--wide">
              <span class="field__label">
                {{ t("page.connectors.form.presets") }}
              </span>
              <div class="preset-actions">
                <UiButton
                  v-for="preset in CONNECTOR_PRESETS"
                  :key="preset.type"
                  variant="secondary"
                  :disabled="submitting"
                  @click="applyPreset(preset)"
                >
                  {{ preset.name }}
                </UiButton>
              </div>
              <p class="field__hint">
                {{ t("page.connectors.form.presetHint") }}
              </p>
            </div>

            <div class="field field--wide">
              <label for="connector-request-tpl">
                {{ t("page.connectors.form.requestTpl") }}
              </label>
              <textarea
                id="connector-request-tpl"
                v-model="form.requestTpl"
                class="ui-textarea code"
                rows="8"
                spellcheck="false"
                :disabled="submitting"
                @blur="markRequestTplTouched"
              />
              <p v-if="requestTplError" class="field__error" role="alert">
                {{
                  t("page.connectors.form.invalidJson", {
                    field: t("page.connectors.form.requestTpl"),
                  })
                }}
              </p>
            </div>

            <div class="field field--wide">
              <label for="connector-response-map">
                {{ t("page.connectors.form.responseMap") }}
              </label>
              <textarea
                id="connector-response-map"
                v-model="form.responseMap"
                class="ui-textarea code"
                rows="8"
                spellcheck="false"
                :disabled="submitting"
                @blur="markResponseMapTouched"
              />
              <p v-if="responseMapError" class="field__error" role="alert">
                {{
                  t("page.connectors.form.invalidJson", {
                    field: t("page.connectors.form.responseMap"),
                  })
                }}
              </p>
            </div>

            <fieldset class="auth-fieldset field--wide">
              <legend>{{ t("page.connectors.form.auth") }}</legend>

              <div class="field">
                <label for="connector-auth-type">
                  {{ t("page.connectors.form.authType") }}
                </label>
                <select
                  id="connector-auth-type"
                  v-model="form.authType"
                  class="ui-select"
                  :disabled="submitting"
                >
                  <option
                    v-for="authType in AUTH_TYPES"
                    :key="authType"
                    :value="authType"
                  >
                    {{ authTypeLabel(authType) }}
                  </option>
                </select>
              </div>

              <template v-if="form.authType !== 'none'">
                <div class="field">
                  <label for="connector-auth-name">
                    {{ t("page.connectors.form.authName") }}
                  </label>
                  <UiInput
                    id="connector-auth-name"
                    v-model="form.authName"
                    :placeholder="
                      editingId === null
                        ? t('page.connectors.form.authNamePlaceholder')
                        : t('page.connectors.form.authNameKeep')
                    "
                    :disabled="submitting"
                  />
                </div>
                <div class="field">
                  <label for="connector-auth-value">
                    {{ t("page.connectors.form.authValue") }}
                  </label>
                  <UiInput
                    id="connector-auth-value"
                    v-model="form.authValue"
                    type="password"
                    :placeholder="
                      editingId === null
                        ? t('page.connectors.form.authValuePlaceholder')
                        : t('page.connectors.form.authValueKeep')
                    "
                    autocomplete="new-password"
                    :disabled="submitting"
                  />
                  <p v-if="editingId !== null" class="field__hint">
                    {{ t("page.connectors.form.authKeepHint") }}
                  </p>
                </div>
              </template>
            </fieldset>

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
                {{ t("page.connectors.cancel") }}
              </UiButton>
              <UiButton
                type="submit"
                :disabled="
                  submitting ||
                  form.name.trim() === '' ||
                  form.endpoint.trim() === ''
                "
              >
                {{
                  submitting
                    ? t("page.connectors.form.submitting")
                    : editingId === null
                      ? t("page.connectors.form.submitCreate")
                      : t("page.connectors.form.submitUpdate")
                }}
              </UiButton>
            </footer>
          </form>
        </div>
      </div>

      <div v-if="testOpen" class="modal-backdrop" @click.self="closeTest">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('page.connectors.test.title')"
        >
          <header class="modal__header">
            <h2>{{ t("page.connectors.test.title") }}</h2>
            <UiButton variant="ghost" @click="closeTest">
              {{ t("page.connectors.close") }}
            </UiButton>
          </header>
          <p v-if="testingConnector" class="modal__subtitle">
            {{ testingConnector.name }} · {{ testingConnector.endpoint }}
          </p>

          <form class="test-form" @submit.prevent="runTest">
            <div class="field">
              <label for="connector-test-query">
                {{ t("page.connectors.test.query") }}
              </label>
              <UiInput
                id="connector-test-query"
                v-model="testQuery"
                :placeholder="t('page.connectors.test.queryPlaceholder')"
                :disabled="testRunning"
              />
            </div>
            <UiButton
              type="submit"
              :disabled="testRunning || testQuery.trim() === ''"
            >
              {{
                testRunning
                  ? t("page.connectors.test.running")
                  : t("page.connectors.test.run")
              }}
            </UiButton>
          </form>

          <p v-if="testErrorKey" class="admin-alert" role="alert">
            {{ t(testErrorKey) }}
          </p>

          <div v-if="testResult" class="test-result">
            <template v-if="testResult.ok">
              <p class="test-result__ok">
                {{
                  t("page.connectors.test.ok", {
                    count: testResult.itemCount ?? 0,
                  })
                }}
              </p>
              <template
                v-if="testResult.sample && testResult.sample.length > 0"
              >
                <h3>{{ t("page.connectors.test.sampleTitle") }}</h3>
                <ul class="test-result__list">
                  <li v-for="item in testResult.sample" :key="item.item_id">
                    <code>{{ item.item_id }}</code>
                    <span>
                      {{ item.title ?? t("page.connectors.test.noTitle") }}
                    </span>
                    <span class="test-result__rank">#{{ item.rank }}</span>
                  </li>
                </ul>
              </template>
              <p v-else class="field__hint">
                {{ t("page.connectors.test.emptySample") }}
              </p>
            </template>
            <template v-else>
              <p class="admin-alert" role="alert">
                {{ t("page.connectors.test.errorTitle") }}：{{
                  testErrorLabel(testResult.error?.code ?? "")
                }}
              </p>
              <pre
                v-if="testResult.error"
                class="test-result__detail"
                v-text="testResult.error.message"
              />
            </template>
          </div>

          <footer class="modal__footer">
            <UiButton @click="closeTest">
              {{ t("page.connectors.test.close") }}
            </UiButton>
          </footer>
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

.admin-alert {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  color: var(--danger);
  font-size: 0.85rem;
  line-height: 1.4;
}

.endpoint {
  display: inline-block;
  max-width: 32ch;
  font-size: 0.8rem;
  overflow-wrap: anywhere;
}

.auth-cell {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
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
  width: min(560px, 100%);
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
  padding: 1.25rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  box-shadow: 0 18px 50px rgb(0 0 0 / 45%);
}

.modal--wide {
  width: min(840px, 100%);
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
  overflow-wrap: anywhere;
}

.modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  margin-top: 1rem;
}

.connector-form {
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

.field__error {
  margin: 0;
  color: var(--danger);
  font-size: 0.8rem;
  line-height: 1.4;
}

.preset-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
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

.ui-textarea.code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.82rem;
  line-height: 1.45;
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

.auth-fieldset {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.9rem;
  margin: 0;
  padding: 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.auth-fieldset legend {
  padding: 0 0.35rem;
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.test-form {
  display: flex;
  align-items: flex-end;
  gap: 0.6rem;
  margin-bottom: 0.75rem;
}

.test-form .field {
  flex: 1;
}

.test-result {
  display: grid;
  gap: 0.5rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border);
}

.test-result__ok {
  margin: 0;
  color: var(--success);
  font-size: 0.9rem;
}

.test-result h3 {
  margin: 0.25rem 0 0;
  font-size: 0.9rem;
}

.test-result__list {
  display: grid;
  gap: 0.3rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.test-result__list li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.5rem;
  font-size: 0.85rem;
}

.test-result__list code {
  color: var(--fg-muted);
  font-size: 0.8rem;
}

.test-result__rank {
  margin-left: auto;
  color: var(--fg-muted);
  font-size: 0.8rem;
}

.test-result__detail {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-size: 0.8rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

@media (max-width: 640px) {
  .connector-form,
  .auth-fieldset {
    grid-template-columns: 1fr;
  }

  .test-form {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
