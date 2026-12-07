<template><div><slot/></div></template>
<script setup lang="ts">
const emit = defineEmits<{
  (e: 'change', value: string): void
  (e: 'close'): void
}>()
</script>
