<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { useTheme } from "../ui/theme/vue";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { ApiError } from "../api/client";
import { useAuthStore } from "../stores/auth";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";
import UiInput from "../ui/UiInput.vue";

const LOGIN_ERRORS = new Set(["invalid_credentials", "invalid_params"]);

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const { isDark } = useTheme();
const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

const email = ref("");
const password = ref("");
const submitting = ref(false);
const errorKey = ref<string | null>(null);

// Only same-origin absolute paths are valid post-login targets.
const redirect = computed(() => {
  const value = route.query.redirect;
  return typeof value === "string" &&
    value.startsWith("/") &&
    !value.startsWith("//")
    ? value
    : "/dashboard";
});

const canSubmit = computed(
  () => email.value.trim() !== "" && password.value !== "" && !submitting.value,
);

async function submit() {
  if (!canSubmit.value) return;
  submitting.value = true;
  errorKey.value = null;
  try {
    await auth.login({
      email: email.value.trim(),
      password: password.value,
    });
    await router.push(redirect.value);
  } catch (error) {
    errorKey.value =
      error instanceof ApiError && LOGIN_ERRORS.has(error.code)
        ? `page.login.errors.${error.code}`
        : "page.login.errors.generic";
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <main class="auth-page">
    <ThemeToggle class="auth-theme-toggle" :label="themeLabel" />
    <UiCard class="auth-card" :title="t('page.login.title')">
      <p class="auth-subtitle">{{ t("page.login.subtitle") }}</p>
      <form class="auth-form" @submit.prevent="submit">
        <div class="auth-field">
          <label for="login-email">{{ t("page.login.email") }}</label>
          <UiInput
            id="login-email"
            v-model="email"
            type="email"
            autocomplete="email"
            :placeholder="t('page.login.emailPlaceholder')"
            :disabled="submitting"
          />
        </div>
        <div class="auth-field">
          <label for="login-password">{{ t("page.login.password") }}</label>
          <UiInput
            id="login-password"
            v-model="password"
            type="password"
            autocomplete="current-password"
            :placeholder="t('page.login.passwordPlaceholder')"
            :disabled="submitting"
          />
        </div>
        <p v-if="errorKey" class="auth-error" role="alert">
          {{ t(errorKey) }}
        </p>
        <UiButton type="submit" :disabled="!canSubmit">
          {{
            submitting
              ? t("page.login.submitting")
              : t("page.login.submit")
          }}
        </UiButton>
      </form>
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
</style>
