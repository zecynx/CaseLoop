<script setup lang="ts">
defineProps<{ title?: string }>();
</script>

<template>
  <section class="ui-card">
    <header v-if="title || $slots.header" class="ui-card__header">
      <slot name="header">{{ title }}</slot>
    </header>
    <div class="ui-card__body">
      <slot />
    </div>
    <footer v-if="$slots.footer" class="ui-card__footer">
      <slot name="footer" />
    </footer>
  </section>
</template>
