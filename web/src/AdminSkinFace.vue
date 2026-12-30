<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  name: string
  skinUrl?: string | null
  size?: number
}>(), {
  skinUrl: null,
  size: 28,
})

const canvas = ref<HTMLCanvasElement | null>(null)
const ready = ref(false)
const failed = ref(false)

const initial = computed(() => {
  const clean = props.name.trim()
  return clean ? clean[0].toLocaleUpperCase('ru') : '?'
})

let token = 0

function draw() {
  const current = ++token
  ready.value = false
  failed.value = false
  if (!props.skinUrl) return
  const img = new Image()
  img.onload = () => {
    if (current !== token) return
    const el = canvas.value
    if (!el) return
    const ctx = el.getContext('2d')
    if (!ctx) return
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, 8, 8)
    // Base head face (8,8 -> 16,16) and hat overlay (40,8 -> 48,16)
    ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8)
    if (img.width >= 64 && img.height >= 32) {
      ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8)
    }
    ready.value = true
  }
  img.onerror = () => {
    if (current !== token) return
    failed.value = true
  }
  img.src = props.skinUrl
}

onMounted(draw)
watch(() => props.skinUrl, draw)
</script>

<template>
  <span
    class="adm-face"
    :style="{ width: size + 'px', height: size + 'px' }"
    :aria-hidden="true"
  >
    <canvas
      v-show="ready && skinUrl && !failed"
      ref="canvas"
      width="8"
      height="8"
      class="adm-face-canvas"
    ></canvas>
    <span v-if="!ready || !skinUrl || failed" class="adm-face-fallback">{{ initial }}</span>
  </span>
</template>
