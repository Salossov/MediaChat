<script setup lang="ts">
import { RotateCw, FlipHorizontal2, Undo2 } from 'lucide-vue-next'

defineProps<{ disabled: boolean, flipped: boolean }>()
defineEmits<{ rotate: [], flip: [], reset: [] }>()
</script>

<template>
  <fieldset class="transform-tools" aria-label="Изменение кадра" :disabled="disabled">
    <button type="button" class="tl-btn" data-action="rotate" aria-label="Повернуть вправо" title="Повернуть вправо" @click="$emit('rotate')"><RotateCw :size="17" /></button>
    <button type="button" class="tl-btn" aria-label="Отразить по горизонтали" title="Отразить по горизонтали" :aria-pressed="flipped" @click="$emit('flip')"><FlipHorizontal2 :size="17" /></button>
    <button type="button" class="tl-btn" aria-label="Сбросить кадр" title="Сбросить кадр" @click="$emit('reset')"><Undo2 :size="17" /></button>
  </fieldset>
</template>
