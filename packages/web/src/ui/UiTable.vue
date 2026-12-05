<script setup lang="ts">
interface TableColumn {
  key: string;
  label: string;
}

withDefaults(
  defineProps<{
    columns: TableColumn[];
    rows: Record<string, unknown>[];
    emptyText?: string;
  }>(),
  { emptyText: "" },
);
</script>

<template>
  <div class="ui-table-wrapper">
    <table class="ui-table">
      <thead>
        <tr>
          <th v-for="column in columns" :key="column.key" scope="col">
            {{ column.label }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="rows.length === 0">
          <td :colspan="columns.length" class="ui-table__empty">
            <slot name="empty">{{ emptyText }}</slot>
          </td>
        </tr>
        <tr v-for="(row, rowIndex) in rows" :key="rowIndex">
          <td v-for="column in columns" :key="column.key">
            <slot
              :name="'cell-' + column.key"
              :row="row"
              :value="row[column.key]"
            >
              {{ row[column.key] }}
            </slot>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
