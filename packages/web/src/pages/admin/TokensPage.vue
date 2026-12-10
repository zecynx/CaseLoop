<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ApiError, api } from "../../api/client";
import { useAuthStore } from "../../stores/auth";
import { useDemoStore } from "../../stores/demo";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiCard from "../../ui/UiCard.vue";
import UiInput from "../../ui/UiInput.vue";
import UiTable from "../../ui/UiTable.vue";

interface TokenSummary {
  id: string;
  name: string;
  prefix: string;
  /** ["*"] means full access (the worker echoes it for legacy NULL scopes). */
  scopes: string[];
  userId: string;
  userName: string | null;
  userEmail: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface CreatedToken {
  id: string;
  name: string;
  prefix: string;
  token: string;
}

interface Secret {
  title: string;
  subtitle: string;
  context: string | null;
  value: string;
}

const { t, locale } = useI18n();
const demo = useDemoStore();
const auth = useAuthStore();

const tokens = ref<TokenSummary[]>([]);
const loading = ref(false);
const errorKey = ref<string | null>(null);
const showAll = ref(false);
const canSeeAll = computed(() => auth.role === "tenant_admin");

const name = ref("");
const scopesInput = ref("");
const creating = ref(false);
const createErrorKey = ref<string | null>(null);

const secret = ref<Secret | null>(null);
const copied = ref(false);
const busyId = ref<string | null>(null);

const KNOWN_ERRORS = new Set([
  "forbidden",
  "token_limit",
  "not_found",
  "invalid_params",
  "session_required",
  "trust_requires_human",
  "token_scope_denied",
]);

const columns = computed(() => [
  { key: "name", label: t("page.tokens.columns.name") },
  { key: "prefix", label: t("page.tokens.columns.prefix") },
  ...(showAll.value
    ? [{ key: "owner", label: t("page.tokens.columns.owner") }]
    : []),
  { key: "scopes", label: t("page.tokens.columns.scopes") },
  { key: "status", label: t("page.tokens.columns.status") },
  { key: "createdAt", label: t("page.tokens.columns.createdAt") },
  { key: "lastUsedAt", label: t("page.tokens.columns.lastUsedAt") },
  { key: "actions", label: t("page.tokens.columns.actions") },
]);

/** Comma-separated input; empty means full access (omit the scopes field). */
function parseScopes(): string[] | undefined {
  const scopes = scopesInput.value
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope !== "");
  return scopes.length === 0 ? undefined : scopes;
}

function isFullAccess(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 1 &&
    value[0] === "*"
  );
}

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.tokens.errors.${error.code}`;
  }
  return "page.tokens.errors.generic";
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

async function loadTokens() {
  loading.value = true;
  errorKey.value = null;
  try {
    tokens.value = await api<TokenSummary[]>("/api/actions/token.list", {
      method: "POST",
      body: JSON.stringify({ all: showAll.value && canSeeAll.value }),
    });
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

async function createToken() {
  if (creating.value || name.value.trim() === "") return;

  creating.value = true;
  createErrorKey.value = null;
  try {
    const input: Record<string, unknown> = { name: name.value.trim() };
    const scopes = parseScopes();
    if (scopes !== undefined) {
      input.scopes = scopes;
    }
    const result = await api<CreatedToken>("/api/actions/token.create", {
      method: "POST",
      body: JSON.stringify(input),
    });
    name.value = "";
    scopesInput.value = "";
    secret.value = {
      title: t("page.tokens.secretTitle"),
      subtitle: t("page.tokens.secretSubtitle"),
      context: t("page.tokens.secretFor", { name: result.name }),
      value: result.token,
    };
    copied.value = false;
    await loadTokens();
  } catch (error) {
    createErrorKey.value = errorKeyFor(error);
  } finally {
    creating.value = false;
  }
}

async function revokeToken(token: TokenSummary) {
  if (
    !window.confirm(
      t("page.tokens.confirmRevoke", { name: token.name }),
    )
  ) {
    return;
  }

  busyId.value = token.id;
  errorKey.value = null;
  try {
    await api<{ ok: true }>("/api/actions/token.revoke", {
      method: "POST",
      body: JSON.stringify({ id: token.id }),
    });
    await loadTokens();
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    busyId.value = null;
  }
}

async function copySecret() {
  if (secret.value === null) return;
  try {
    await navigator.clipboard.writeText(secret.value.value);
    copied.value = true;
  } catch {
    copied.value = false;
  }
}

function closeSecret() {
  secret.value = null;
}

watch(showAll, () => {
  if (canSeeAll.value) void loadTokens();
});

onMounted(loadTokens);
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.tokens.title") }}</h1>
        <p class="admin-page__subtitle">{{ t("page.tokens.subtitle") }}</p>
      </div>
      <div class="tokens-actions">
        <UiButton
          v-if="canSeeAll"
          variant="secondary"
          :aria-pressed="showAll"
          @click="showAll = !showAll"
        >
          {{
            showAll
              ? t("page.tokens.showOwn")
              : t("page.tokens.showAll")
          }}
        </UiButton>
        <UiButton variant="secondary" :disabled="loading" @click="loadTokens">
          {{ t("page.tokens.reload") }}
        </UiButton>
      </div>
    </header>

    <UiCard v-if="!demo.demo" :title="t('page.tokens.createTitle')">
      <form class="create-form" @submit.prevent="createToken">
        <div class="field">
          <label for="token-name">{{ t("page.tokens.form.name") }}</label>
          <UiInput
            id="token-name"
            v-model="name"
            :placeholder="t('page.tokens.form.namePlaceholder')"
            :disabled="creating"
          />
        </div>
        <div class="field">
          <label for="token-scopes">{{ t("page.tokens.form.scopes") }}</label>
          <UiInput
            id="token-scopes"
            v-model="scopesInput"
            :placeholder="t('page.tokens.form.scopesPlaceholder')"
            :disabled="creating"
          />
          <p class="field__hint">{{ t("page.tokens.form.scopesHint") }}</p>
        </div>
        <UiButton
          type="submit"
          :disabled="creating || name.trim() === ''"
        >
          {{
            creating
              ? t("page.tokens.creating")
              : t("page.tokens.create")
          }}
        </UiButton>
      </form>
      <p v-if="createErrorKey" class="admin-alert" role="alert">
        {{ t(createErrorKey) }}
      </p>
    </UiCard>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <UiTable
      :columns="columns"
      :rows="tokens"
      :empty-text="
        loading ? t('page.tokens.loading') : t('page.tokens.empty')
      "
    >
      <template #cell-prefix="{ value }">
        <code>{{ value }}</code>
      </template>
      <template #cell-owner="{ row }">
        {{ row.userName ?? row.userEmail ?? row.userId }}
      </template>
      <template #cell-scopes="{ row }">
        <UiBadge v-if="isFullAccess(row.scopes)" tone="accent">
          {{ t("page.tokens.allScopes") }}
        </UiBadge>
        <span v-else class="scope-list">
          <code
            v-for="scope in (row.scopes as string[])"
            :key="scope"
          >
            {{ scope }}
          </code>
        </span>
      </template>
      <template #cell-status="{ row }">
        <UiBadge :tone="row.revokedAt === null ? 'success' : 'danger'">
          {{
            t(
              row.revokedAt === null
                ? "page.tokens.status.active"
                : "page.tokens.status.revoked",
            )
          }}
        </UiBadge>
      </template>
      <template #cell-createdAt="{ value }">
        {{ formatDate(String(value)) }}
      </template>
      <template #cell-lastUsedAt="{ value }">
        {{ value === null ? t("page.tokens.never") : formatDate(String(value)) }}
      </template>
      <template #cell-actions="{ row }">
        <UiButton
          v-if="!demo.demo"
          variant="danger"
          :disabled="busyId === row.id || row.revokedAt !== null"
          @click="revokeToken(row)"
        >
          {{ t("page.tokens.revoke") }}
        </UiButton>
      </template>
    </UiTable>

    <Teleport to="body">
      <div v-if="secret" class="modal-backdrop">
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="secret.title"
        >
          <header class="modal__header">
            <h2>{{ secret.title }}</h2>
          </header>
          <p class="modal__subtitle">{{ secret.subtitle }}</p>
          <p v-if="secret.context" class="secret-context">
            {{ secret.context }}
          </p>
          <div class="secret-value">
            <code>{{ secret.value }}</code>
            <UiButton variant="secondary" @click="copySecret">
              {{ copied ? t("page.tokens.copied") : t("page.tokens.copy") }}
            </UiButton>
          </div>
          <footer class="modal__footer">
            <UiButton @click="closeSecret">
              {{ t("page.tokens.close") }}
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

.tokens-actions {
  display: flex;
  flex-wrap: wrap;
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

.create-form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.75rem;
}

.create-form .field {
  flex: 1;
  min-width: 200px;
}

.field {
  display: grid;
  gap: 0.35rem;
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

.scope-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.scope-list code {
  font-size: 0.8rem;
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
  width: min(480px, 100%);
  padding: 1.25rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  box-shadow: 0 18px 50px rgb(0 0 0 / 45%);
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

.secret-context {
  margin: 0 0 0.75rem;
  font-size: 0.9rem;
}

.secret-value {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.75rem;
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}

.secret-value code {
  flex: 1;
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}
</style>
