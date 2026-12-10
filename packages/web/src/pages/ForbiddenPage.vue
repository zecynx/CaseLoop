<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { useRouter } from "vue-router";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";

const { t } = useI18n();
const router = useRouter();
</script>

<template>
  <main class="forbidden-page">
    <UiCard class="forbidden-card" :title="t('page.403.title')">
      <p class="forbidden-description">{{ t("page.403.description") }}</p>
      <UiButton @click="router.push('/dashboard')">{{ t("page.403.backHome") }}</UiButton>
    </UiCard>
  </main>
</template>

<style scoped>
.forbidden-page {
  min-height: 100%;
  display: grid;
  place-items: center;
  padding: 2rem 1rem;
}

.forbidden-card {
  width: min(420px, 100%);
}

.forbidden-card :deep(.ui-card__header) {
  font-size: 1.1rem;
}

.forbidden-description {
  margin: 0 0 1.25rem;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}
</style>
