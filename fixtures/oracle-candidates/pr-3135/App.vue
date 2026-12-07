<template>
  <Modal @change="onChange" @close="onClose" @expand="() => expanded = true">
    <button @click="onClick">go</button>
  </Modal>
</template>

<script setup lang="ts">
import Modal from './Modal.vue'
import { ref } from 'vue'
const expanded = ref(false)
function onChange(value: string) {}
function onClose() {}
function onClick() {}
</script>
