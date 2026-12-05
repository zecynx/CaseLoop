<script setup lang="ts">
type Tone = "neutral" | "accent" | "success" | "warning" | "danger";

withDefaults(
  defineProps<{
    items: Array<{
      id: string;
      kind: string;
      title: string;
      detail?: string | null;
      meta?: string | null;
      tone?: Tone;
    }>;
    emptyText?: string;
  }>(),
  { emptyText: "" },
);
</script>

<template>
  <p v-if="items.length === 0" class="ui-timeline__empty">{{ emptyText }}</p>
  <ol v-else class="ui-timeline">
    <li v-for="item in items" :key="item.id" class="ui-timeline__item">
      <span class="ui-timeline__rail">
        <span
          class="ui-timeline__dot"
          :class="`ui-timeline__dot--${item.tone ?? 'neutral'}`"
        />
      </span>
      <div class="ui-timeline__content">
        <p class="ui-timeline__kind">{{ item.kind }}</p>
        <p class="ui-timeline__title">{{ item.title }}</p>
        <p v-if="item.detail" class="ui-timeline__detail">{{ item.detail }}</p>
        <p v-if="item.meta" class="ui-timeline__meta">{{ item.meta }}</p>
      </div>
    </li>
  </ol>
</template>

<style scoped>
.ui-timeline {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ui-timeline__item {
  display: grid;
  grid-template-columns: 1rem minmax(0, 1fr);
  gap: 0.75rem;
  padding-bottom: 1.1rem;
}

.ui-timeline__item:last-child {
  padding-bottom: 0;
}

.ui-timeline__rail {
  position: relative;
  display: flex;
  justify-content: center;
}

.ui-timeline__rail::before {
  content: "";
  position: absolute;
  top: 1rem;
  bottom: -1.1rem;
  width: 1px;
  background: var(--border);
}

.ui-timeline__item:last-child .ui-timeline__rail::before {
  display: none;
}

.ui-timeline__dot {
  position: relative;
  z-index: 1;
  width: 0.6rem;
  height: 0.6rem;
  margin-top: 0.3rem;
  border: 2px solid var(--surface);
  border-radius: 50%;
  background: var(--fg-muted);
}

.ui-timeline__dot--accent {
  background: var(--accent);
}

.ui-timeline__dot--success {
  background: var(--success);
}

.ui-timeline__dot--warning {
  background: var(--warning);
}

.ui-timeline__dot--danger {
  background: var(--danger);
}

.ui-timeline__content {
  min-width: 0;
}

.ui-timeline__kind {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.ui-timeline__title {
  margin: 0.15rem 0 0;
  font-size: 0.92rem;
  font-weight: 600;
  line-height: 1.4;
}

.ui-timeline__detail {
  margin: 0.25rem 0 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
  line-height: 1.5;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.ui-timeline__meta {
  margin: 0.25rem 0 0;
  color: var(--fg-muted);
  font-size: 0.75rem;
}

.ui-timeline__empty {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
}
</style>
