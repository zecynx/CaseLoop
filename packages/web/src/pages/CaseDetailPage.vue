<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { RouterLink, useRoute } from "vue-router";
import UiCard from "../ui/UiCard.vue";

const { t } = useI18n();
const route = useRoute();
</script>

<template>
  <section class="case-detail">
    <p class="case-detail__back">
      <RouterLink :to="{ name: 'cases' }">
        {{ t("page.caseDetail.back") }}
      </RouterLink>
    </p>
    <UiCard :title="t('page.caseDetail.title')">
      <p class="case-detail__id">
        {{ t("page.caseDetail.id", { id: route.params.id }) }}
      </p>
      <p class="case-detail__placeholder">
        {{ t("page.caseDetail.placeholder") }}
      </p>
    </UiCard>
  </section>
</template>

<style scoped>
.case-detail {
  display: grid;
  gap: 1rem;
}

.case-detail__back {
  margin: 0;
  font-size: 0.9rem;
}

.case-detail__back a {
  color: var(--fg-muted);
  text-decoration: none;
}

.case-detail__back a:hover {
  color: var(--fg);
  text-decoration: underline;
}

.case-detail__id {
  margin: 0 0 0.5rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.85rem;
}

.case-detail__placeholder {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}
</style>
