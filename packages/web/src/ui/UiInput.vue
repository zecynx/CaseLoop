<script setup lang="ts">
withDefaults(
  defineProps<{
    modelValue?: string;
    type?: "text" | "email" | "password";
    placeholder?: string;
    autocomplete?: string;
    disabled?: boolean;
    id?: string;
  }>(),
  { modelValue: "", type: "text", disabled: false },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
}>();

function onInput(event: Event) {
  emit("update:modelValue", (event.target as HTMLInputElement).value);
}
</script>

<template>
  <input
    :id="id"
    class="ui-input"
    :type="type"
    :value="modelValue"
    :placeholder="placeholder"
    :autocomplete="autocomplete"
    :disabled="disabled"
    @input="onInput"
  />
</template>
