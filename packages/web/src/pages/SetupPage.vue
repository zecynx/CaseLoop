<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRouter } from "vue-router";
import { useTheme } from "../ui/theme/vue";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { ApiError } from "../api/client";
import { useAuthStore } from "../stores/auth";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";

const REGISTER_ERRORS = new Set([
  "registration_closed",
  "bootstrap_conflict",
  "email_taken",
  "invalid_params",
]);

const { t } = useI18n();
const router = useRouter();
const auth = useAuthStore();
const { isDark } = useTheme();
const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

const name = ref("");
const email = ref("");
const password = ref("");
const submitting = ref(false);
const errorKey = ref<string | null>(null);

const canSubmit = computed(
  () =>
    name.value.trim() !== "" &&
    email.value.trim() !== "" &&
    password.value !== "" &&
    !submitting.value,
);

async function submit() {
  if (!canSubmit.value) return;
  submitting.value = true;
  errorKey.value = null;
  try {
    await auth.register({
      name: name.value.trim(),
      email: email.value.trim(),
      password: password.value,
    });
    await router.push("/dashboard");
  } catch (error) {
    errorKey.value =
      error instanceof ApiError && REGISTER_ERRORS.has(error.code)
        ? `page.setup.errors.${error.code}`
        : "page.setup.errors.generic";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <main class="auth-page">
    <ThemeToggle class="auth-theme-toggle" :label="themeLabel" />
    <UiCard class="auth-card" :title="t('page.setup.title')">
      <p class="auth-subtitle">{{ t("page.setup.subtitle") }}</p>
      <form class="auth-form" @submit.prevent="submit">
        <div class="auth-field">
          <label for="setup-name">{{ t("page.setup.name") }}</label>
          <UiInput
            id="setup-name"
            v-model="name"
            autocomplete="name"
            :placeholder="t('page.setup.namePlaceholder')"
            :disabled="submitting"
          />
        </div>
        <div class="auth-field">
          <label for="setup-email">{{ t("page.setup.email") }}</label>
          <UiInput
            id="setup-email"
            v-model="email"
            type="email"
            autocomplete="email"
            :placeholder="t('page.setup.emailPlaceholder')"
            :disabled="submitting"
          />
        </div>
        <div class="auth-field">
          <label for="setup-password">{{ t("page.setup.password") }}</label>
          <UiInput
            id="setup-password"
            v-model="password"
            type="password"
            autocomplete="new-password"
            :placeholder="t('page.setup.passwordPlaceholder')"
            :disabled="submitting"
          />
        </div>
        <p v-if="errorKey" class="auth-error" role="alert">
          {{ t(errorKey) }}
        </p>
        <UiButton type="submit" :disabled="!canSubmit">
          {{
            submitting
              ? t("page.setup.submitting")
              : t("page.setup.submit")
          }}
        </UiButton>
      </form>
      <p class="auth-footer">
        {{ t("page.setup.haveAccount") }}
        <RouterLink to="/login">{{ t("page.setup.loginLink") }}</RouterLink>
      </p>
    </UiCard>
  </main>
</template>

<style scoped>
.auth-page {
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 2rem 1rem;
}

.auth-card {
  width: min(420px, 100%);
}

.auth-card :deep(.ui-card__header) {
  font-size: 1.1rem;
}

.auth-subtitle {
  margin: 0 0 1.25rem;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

.auth-form {
  display: grid;
  gap: 1rem;
}

.auth-field {
  display: grid;
  gap: 0.35rem;
}

.auth-field label {
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.auth-error {
  margin: 0;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--danger);
  border-radius: var(--radius-sm);
  color: var(--danger);
  font-size: 0.85rem;
  line-height: 1.4;
}

.auth-footer {
  margin: 1rem 0 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
  text-align: center;
}

.auth-footer a {
  color: var(--accent);
  text-decoration: none;
}

.auth-footer a:hover {
  text-decoration: underline;
}
</style>
