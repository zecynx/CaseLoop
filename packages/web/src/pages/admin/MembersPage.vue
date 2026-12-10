<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ApiError, api } from "../../api/client";
import { useAuthStore } from "../../stores/auth";
import { useDemoStore } from "../../stores/demo";
import UiBadge from "../../ui/UiBadge.vue";
import UiButton from "../../ui/UiButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiTable from "../../ui/UiTable.vue";

type MemberRole = "tenant_admin" | "member" | "viewer";
type MemberStatus = "active" | "disabled";
type InviteRole = "member" | "viewer";

interface Member {
  id: string;
  email: string;
  name: string;
  role: MemberRole;
  status: MemberStatus;
  createdAt: string;
}

interface InviteResult {
  id: string;
  email: string;
  name: string;
  role: InviteRole;
  initialPassword: string;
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

const currentUserId = computed(() => auth.user?.id ?? null);
const members = ref<Member[]>([]);
const loading = ref(false);
const errorKey = ref<string | null>(null);

const inviteOpen = ref(false);
const inviteSubmitting = ref(false);
const inviteErrorKey = ref<string | null>(null);
const inviteForm = reactive({
  name: "",
  email: "",
  role: "member" as InviteRole,
});
const inviteRoles: InviteRole[] = ["member", "viewer"];

const secret = ref<Secret | null>(null);
const copied = ref(false);
const busyId = ref<string | null>(null);

const renameTarget = ref<Member | null>(null);
const renameName = ref("");
const renameSubmitting = ref(false);
const renameErrorKey = ref<string | null>(null);

const KNOWN_ERRORS = new Set([
  "forbidden",
  "email_taken",
  "not_found",
  "invalid_params",
]);

const columns = computed(() => [
  { key: "name", label: t("page.members.columns.name") },
  { key: "email", label: t("page.members.columns.email") },
  { key: "role", label: t("page.members.columns.role") },
  { key: "status", label: t("page.members.columns.status") },
  { key: "createdAt", label: t("page.members.columns.createdAt") },
  { key: "actions", label: t("page.members.columns.actions") },
]);

function errorKeyFor(error: unknown): string {
  if (error instanceof ApiError && KNOWN_ERRORS.has(error.code)) {
    return `page.members.errors.${error.code}`;
  }
  return "page.members.errors.generic";
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale.value, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

async function loadMembers() {
  loading.value = true;
  errorKey.value = null;
  try {
    members.value = await api<Member[]>("/api/actions/member.list", {
      method: "POST",
      body: "{}",
    });
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    loading.value = false;
  }
}

function openInvite() {
  inviteForm.name = "";
  inviteForm.email = "";
  inviteForm.role = "member";
  inviteErrorKey.value = null;
  inviteOpen.value = true;
}

function closeInvite() {
  inviteOpen.value = false;
}

function showSecret(next: Secret) {
  secret.value = next;
  copied.value = false;
}

async function submitInvite() {
  if (
    inviteSubmitting.value ||
    inviteForm.name.trim() === "" ||
    inviteForm.email.trim() === ""
  ) {
    return;
  }

  inviteSubmitting.value = true;
  inviteErrorKey.value = null;
  try {
    const result = await api<InviteResult>("/api/actions/member.invite", {
      method: "POST",
      body: JSON.stringify({
        name: inviteForm.name.trim(),
        email: inviteForm.email.trim(),
        role: inviteForm.role,
      }),
    });
    inviteOpen.value = false;
    showSecret({
      title: t("page.members.inviteSecretTitle"),
      subtitle: t("page.members.secretSubtitle"),
      context: t("page.members.secretFor", {
        name: result.name,
        email: result.email,
      }),
      value: result.initialPassword,
    });
    await loadMembers();
  } catch (error) {
    inviteErrorKey.value = errorKeyFor(error);
  } finally {
    inviteSubmitting.value = false;
  }
}

async function resetPassword(member: Member) {
  if (
    !window.confirm(
      t("page.members.confirmReset", { name: member.name }),
    )
  ) {
    return;
  }

  busyId.value = member.id;
  errorKey.value = null;
  try {
    const result = await api<{ initialPassword: string }>(
      "/api/actions/member.resetPassword",
      { method: "POST", body: JSON.stringify({ id: member.id }) },
    );
    showSecret({
      title: t("page.members.resetSecretTitle"),
      subtitle: t("page.members.resetSecretSubtitle"),
      context: t("page.members.secretFor", {
        name: member.name,
        email: member.email,
      }),
      value: result.initialPassword,
    });
  } catch (error) {
    errorKey.value = errorKeyFor(error);
  } finally {
    busyId.value = null;
  }
}

function openRename(member: Member) {
  renameTarget.value = member;
  renameName.value = member.name;
  renameErrorKey.value = null;
}

function closeRename() {
  if (renameSubmitting.value) return;
  renameTarget.value = null;
}

async function submitRename() {
  const target = renameTarget.value;
  const name = renameName.value.trim();
  if (target === null || name === "" || renameSubmitting.value) return;

  renameSubmitting.value = true;
  renameErrorKey.value = null;
  try {
    await api<{ ok: true }>("/api/actions/member.update", {
      method: "POST",
      body: JSON.stringify({ id: target.id, name }),
    });
    renameTarget.value = null;
    await loadMembers();
  } catch (error) {
    renameErrorKey.value = errorKeyFor(error);
  } finally {
    renameSubmitting.value = false;
  }
}

async function disableMember(member: Member) {
  if (
    !window.confirm(
      t("page.members.confirmDisable", { name: member.name }),
    )
  ) {
    return;
  }

  busyId.value = member.id;
  errorKey.value = null;
  try {
    await api<{ ok: true }>("/api/actions/member.disable", {
      method: "POST",
      body: JSON.stringify({ id: member.id }),
    });
    await loadMembers();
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

onMounted(loadMembers);
</script>

<template>
  <section class="admin-page">
    <header class="admin-page__header">
      <div>
        <h1 class="admin-page__title">{{ t("page.members.title") }}</h1>
        <p class="admin-page__subtitle">{{ t("page.members.subtitle") }}</p>
      </div>
      <div class="admin-page__actions">
        <UiButton variant="secondary" :disabled="loading" @click="loadMembers">
          {{ t("page.members.reload") }}
        </UiButton>
        <UiButton v-if="!demo.demo" @click="openInvite">
          {{ t("page.members.invite") }}
        </UiButton>
      </div>
    </header>

    <p v-if="errorKey" class="admin-alert" role="alert">
      {{ t(errorKey) }}
    </p>

    <UiTable
      :columns="columns"
      :rows="members"
      :empty-text="
        loading ? t('page.members.loading') : t('page.members.empty')
      "
    >
      <template #cell-role="{ row }">
        <UiBadge :tone="row.role === 'tenant_admin' ? 'accent' : 'neutral'">
          {{ t(`layout.roles.${row.role}`) }}
        </UiBadge>
      </template>
      <template #cell-status="{ row }">
        <UiBadge :tone="row.status === 'active' ? 'success' : 'danger'">
          {{ t(`page.members.status.${row.status}`) }}
        </UiBadge>
      </template>
      <template #cell-createdAt="{ value }">
        {{ formatDate(String(value)) }}
      </template>
      <template #cell-actions="{ row }">
        <div class="row-actions">
          <UiButton
            v-if="!demo.demo"
            variant="secondary"
            :disabled="busyId === row.id"
            @click="openRename(row)"
          >
            {{ t("page.members.rename") }}
          </UiButton>
          <UiButton
            v-if="!demo.demo"
            variant="secondary"
            :disabled="busyId === row.id"
            @click="resetPassword(row)"
          >
            {{ t("page.members.resetPassword") }}
          </UiButton>
          <UiButton
            v-if="!demo.demo"
            variant="danger"
            :disabled="
              busyId === row.id ||
              row.status === 'disabled' ||
              row.id === currentUserId
            "
            @click="disableMember(row)"
          >
            {{ t("page.members.disable") }}
          </UiButton>
        </div>
      </template>
    </UiTable>

    <Teleport to="body">
      <div
        v-if="inviteOpen"
        class="modal-backdrop"
        @click.self="closeInvite"
      >
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('page.members.inviteTitle')"
        >
          <header class="modal__header">
            <h2>{{ t("page.members.inviteTitle") }}</h2>
            <UiButton variant="ghost" @click="closeInvite">
              {{ t("page.members.close") }}
            </UiButton>
          </header>
          <p class="modal__subtitle">{{ t("page.members.inviteSubtitle") }}</p>

          <form class="invite-form" @submit.prevent="submitInvite">
            <div class="field">
              <label for="invite-name">{{ t("page.members.form.name") }}</label>
              <UiInput
                id="invite-name"
                v-model="inviteForm.name"
                :placeholder="t('page.members.form.namePlaceholder')"
                :disabled="inviteSubmitting"
              />
            </div>
            <div class="field">
              <label for="invite-email">
                {{ t("page.members.form.email") }}
              </label>
              <UiInput
                id="invite-email"
                v-model="inviteForm.email"
                type="email"
                :placeholder="t('page.members.form.emailPlaceholder')"
                :disabled="inviteSubmitting"
              />
            </div>
            <div class="field">
              <span class="field__label">
                {{ t("page.members.form.role") }}
              </span>
              <div
                class="role-toggle"
                role="group"
                :aria-label="t('page.members.form.role')"
              >
                <UiButton
                  v-for="option in inviteRoles"
                  :key="option"
                  :variant="
                    inviteForm.role === option ? 'primary' : 'secondary'
                  "
                  :aria-pressed="inviteForm.role === option"
                  :disabled="inviteSubmitting"
                  @click="inviteForm.role = option"
                >
                  {{ t(`layout.roles.${option}`) }}
                </UiButton>
              </div>
            </div>

            <p v-if="inviteErrorKey" class="admin-alert" role="alert">
              {{ t(inviteErrorKey) }}
            </p>

            <footer class="modal__footer">
              <UiButton
                variant="secondary"
                :disabled="inviteSubmitting"
                @click="closeInvite"
              >
                {{ t("page.members.cancel") }}
              </UiButton>
              <UiButton
                type="submit"
                :disabled="
                  inviteSubmitting ||
                  inviteForm.name.trim() === '' ||
                  inviteForm.email.trim() === ''
                "
              >
                {{
                  inviteSubmitting
                    ? t("page.members.inviting")
                    : t("page.members.submitInvite")
                }}
              </UiButton>
            </footer>
          </form>
        </div>
      </div>

      <div
        v-if="renameTarget"
        class="modal-backdrop"
        @click.self="closeRename"
      >
        <div
          class="modal"
          role="dialog"
          aria-modal="true"
          :aria-label="t('page.members.renameTitle')"
        >
          <header class="modal__header">
            <h2>{{ t("page.members.renameTitle") }}</h2>
            <UiButton variant="ghost" @click="closeRename">
              {{ t("page.members.close") }}
            </UiButton>
          </header>
          <p class="modal__subtitle">
            {{ t("page.members.renameSubtitle") }}
          </p>
          <form class="invite-form" @submit.prevent="submitRename">
            <div class="field">
              <label for="rename-name">
                {{ t("page.members.form.name") }}
              </label>
              <UiInput
                id="rename-name"
                v-model="renameName"
                :placeholder="t('page.members.form.namePlaceholder')"
                :disabled="renameSubmitting"
              />
            </div>
            <p v-if="renameErrorKey" class="admin-alert" role="alert">
              {{ t(renameErrorKey) }}
            </p>
            <footer class="modal__footer">
              <UiButton
                variant="secondary"
                :disabled="renameSubmitting"
                @click="closeRename"
              >
                {{ t("page.members.cancel") }}
              </UiButton>
              <UiButton
                type="submit"
                :disabled="renameSubmitting || renameName.trim() === ''"
              >
                {{
                  renameSubmitting
                    ? t("page.members.renaming")
                    : t("page.members.submitRename")
                }}
              </UiButton>
            </footer>
          </form>
        </div>
      </div>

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
              {{
                copied ? t("page.members.copied") : t("page.members.copy")
              }}
            </UiButton>
          </div>
          <footer class="modal__footer">
            <UiButton @click="closeSecret">
              {{ t("page.members.close") }}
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

.invite-form {
  display: grid;
  gap: 0.9rem;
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

.role-toggle {
  display: flex;
  gap: 0.5rem;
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
  font-size: 0.95rem;
  overflow-wrap: anywhere;
}
</style>
