<script setup lang="ts">
interface DiffSummary {
  added: string[];
  removed: string[];
  rankChanged: Array<{ item_id: string; from: number; to: number }>;
  total: { before: number; after: number };
}

defineProps<{
  summary: DiffSummary | null;
  labels: {
    added: string;
    removed: string;
    rankChanged: string;
    first: string;
    none: string;
  };
}>();
</script>

<template>
  <div class="ui-diff">
    <p v-if="summary === null" class="ui-diff__first">
      {{ labels.first }}
    </p>
    <template v-else>
      <p class="ui-diff__total">
        {{ summary.total.before }} → {{ summary.total.after }}
      </p>

      <section class="ui-diff__group">
        <p class="ui-diff__label">{{ labels.added }}</p>
        <ul v-if="summary.added.length > 0" class="ui-diff__values">
          <li
            v-for="id in summary.added"
            :key="id"
            class="ui-diff__value ui-diff__value--added"
          >
            {{ id }}
          </li>
        </ul>
        <p v-else class="ui-diff__none">{{ labels.none }}</p>
      </section>

      <section class="ui-diff__group">
        <p class="ui-diff__label">{{ labels.removed }}</p>
        <ul v-if="summary.removed.length > 0" class="ui-diff__values">
          <li
            v-for="id in summary.removed"
            :key="id"
            class="ui-diff__value ui-diff__value--removed"
          >
            {{ id }}
          </li>
        </ul>
        <p v-else class="ui-diff__none">{{ labels.none }}</p>
      </section>

      <section class="ui-diff__group">
        <p class="ui-diff__label">{{ labels.rankChanged }}</p>
        <ul v-if="summary.rankChanged.length > 0" class="ui-diff__values">
          <li
            v-for="entry in summary.rankChanged"
            :key="entry.item_id"
            class="ui-diff__value ui-diff__value--rank"
          >
            {{ entry.item_id }}
            <span class="ui-diff__rank">{{ entry.from }} → {{ entry.to }}</span>
          </li>
        </ul>
        <p v-else class="ui-diff__none">{{ labels.none }}</p>
      </section>
    </template>
  </div>
</template>

<style scoped>
.ui-diff {
  display: grid;
  gap: 0.7rem;
}

.ui-diff__first,
.ui-diff__none {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.85rem;
}

.ui-diff__total {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.9rem;
  font-weight: 600;
}

.ui-diff__group {
  display: grid;
  gap: 0.3rem;
}

.ui-diff__label {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.ui-diff__values {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ui-diff__value {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.15rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.78rem;
  overflow-wrap: anywhere;
}

.ui-diff__value--added {
  border-color: var(--success);
}

.ui-diff__value--removed {
  border-color: var(--danger);
}

.ui-diff__value--rank {
  border-color: var(--warning);
}

.ui-diff__rank {
  color: var(--fg-muted);
}
</style>
