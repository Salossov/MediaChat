<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { siteUrl } from './api'
import PlayerAvatar from './PlayerAvatar.vue'

const SKIN_PATH_RE = /\/api\/looks\/[^/]+\/skin(?:[?#]|$)/

const props = withDefaults(defineProps<{
  name: string
  avatarUrl?: string | null
  skinUrl?: string | null
  size?: number
}>(), {
  avatarUrl: null,
  skinUrl: null,
  size: 32,
})

const broken = ref(false)
const safeAvatar = computed(() => {
  if (!props.avatarUrl) return null
  const url = siteUrl(props.avatarUrl)
  if (!url || SKIN_PATH_RE.test(url)) return null
  return url
})
const fallbackSkin = computed(() => {
  if (props.skinUrl) return props.skinUrl
  if (props.avatarUrl && SKIN_PATH_RE.test(props.avatarUrl)) return props.avatarUrl
  return null
})
watch(safeAvatar, () => { broken.value = false })
</script>

<template>
  <span
    class="msg-avatar"
    :style="{ inlineSize: `${size}px`, blockSize: `${size}px` }"
    aria-hidden="true"
  >
    <img
      v-if="safeAvatar && !broken"
      :src="safeAvatar"
      alt=""
      loading="lazy"
      decoding="async"
      @error="broken = true"
    >
    <PlayerAvatar v-else :name="name" :skin-url="fallbackSkin" :size="size" />
  </span>
</template>

<style scoped>
.msg-avatar {
  display: inline-grid;
  flex: 0 0 auto;
  place-items: center;
  overflow: hidden;
  border-radius: 6px;
}

.msg-avatar img {
  display: block;
  inline-size: 100%;
  block-size: 100%;
  object-fit: cover;
  border: 1px solid color-mix(in srgb, var(--line), transparent 25%);
  border-radius: 6px;
}
</style>
