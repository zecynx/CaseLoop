<script setup lang="ts">
withDefaults(
  defineProps<{
    variant?: "primary" | "secondary" | "ghost" | "danger";
    type?: "button" | "submit" | "reset";
  }>(),
  { variant: "primary", type: "button" },
);
</script>

<template>
  <button :type="type" class="ui-button" :class="`ui-button--${variant}`">
    <slot />
  </button>
</template>
