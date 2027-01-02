<script setup lang="ts">
import { ref, watch } from 'vue'
import { Layers3 } from 'lucide-vue-next'

const props = withDefaults(defineProps<{ src?: string; iconSize?: number }>(), { iconSize: 15 })
const loaded = ref(false)
watch(() => props.src, () => { loaded.value = false })

function iconLoaded(event: Event) {
  const image = event.currentTarget as HTMLImageElement
  if (image.getAttribute('src') === props.src) loaded.value = true
}
</script>

<template>
  <span class="pack-file-icon" aria-hidden="true">
    <Layers3 v-if="!loaded" :size="iconSize" />
    <img v-if="src" :key="src" :src="src" alt="" class="pack-mod-icon" :class="{loaded}"
      loading="lazy" decoding="async" @load="iconLoaded">
  </span>
</template>
