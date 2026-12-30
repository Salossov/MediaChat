<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { siteUrl } from './api'

const SKIN_PATH_RE = /\/api\/looks\/[^/]+\/skin(?:[?#]|$)/

const props = withDefaults(defineProps<{
  name: string
  avatarUrl?: string | null
  skinUrl?: string | null
  size?: number
}>(), {
  avatarUrl: null,
  skinUrl: null,
  size: 28,
})

const canvas = ref<HTMLCanvasElement | null>(null)
const ready = ref(false)
const failed = ref(false)
const avatarFailed = ref(false)

const safeAvatar = computed(() => {
  if (!props.avatarUrl) return null
  const url = siteUrl(props.avatarUrl)
  if (!url || SKIN_PATH_RE.test(url)) return null
  return url
})

const effectiveSkin = computed(() => {
  if (props.skinUrl) return props.skinUrl
  if (props.avatarUrl && SKIN_PATH_RE.test(props.avatarUrl)) return props.avatarUrl
  return null
})

const showAvatarImg = computed(() => Boolean(safeAvatar.value && !avatarFailed.value))

const initial = computed(() => {
  const clean = props.name.trim()
  return clean ? clean[0].toLocaleUpperCase('ru') : '?'
})

let token = 0

function draw() {
  const current = ++token
  ready.value = false
  failed.value = false
  if (!effectiveSkin.value) return
  const img = new Image()
  img.onload = () => {
    if (current !== token) return
    const el = canvas.value
    if (!el) return
    const ctx = el.getContext('2d')
    if (!ctx) return
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, 8, 8)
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
  img.src = effectiveSkin.value
}

watch(safeAvatar, () => { avatarFailed.value = false })
onMounted(draw)
watch(effectiveSkin, draw)
</script>

<template>
  <span
    class="adm-face"
    :style="{ width: size + 'px', height: size + 'px' }"
    :aria-hidden="true"
  >
    <img
      v-if="showAvatarImg"
      :src="safeAvatar!"
      alt=""
      loading="lazy"
      decoding="async"
      class="adm-face-img"
      @error="avatarFailed = true"
    >
    <canvas
      v-show="!showAvatarImg && ready && effectiveSkin && !failed"
      ref="canvas"
      width="8"
      height="8"
      class="adm-face-canvas"
    ></canvas>
    <span v-if="!showAvatarImg && (!ready || !effectiveSkin || failed)" class="adm-face-fallback">{{ initial }}</span>
  </span>
</template>
