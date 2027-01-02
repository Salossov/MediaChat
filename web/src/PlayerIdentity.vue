<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronDown, ChevronUp } from 'lucide-vue-next'
import PlayerAvatar from './PlayerAvatar.vue'
import { preferredChatName } from './messengerApi'
import { sampleRoleColor, type RoleGradientStop } from './roleGradient'
import type { ChatNameStyle } from './api'
import { useSite } from './store'

const props = withDefaults(defineProps<{
  name: string
  minecraftName?: string | null
  handle?: string | null
  style?: ChatNameStyle | null
  nameColors?: readonly RoleGradientStop[] | null
  avatarUrl?: string | null
  skinUrl?: string | null
  size?: number
  compact?: boolean
  expandable?: boolean
}>(), { size: 28, compact: false })

const { t } = useSite()
const expanded = ref<boolean>()
const showDetail = computed(() => props.expandable ? (expanded.value ?? !props.compact) : !props.compact)
const label = computed(() => preferredChatName(props.name, props.minecraftName, props.style))
const detail = computed(() => props.handle ? `@${props.handle}` : [props.name, props.minecraftName].find(name => name && name !== label.value))
const glyphs = computed(() => {
  const stops = props.nameColors ?? []
  if (!stops.length) return [{ text: label.value, color: undefined }]
  if (stops.length === 1) return [{ text: label.value, color: sampleRoleColor(stops, 0) }]
  const letters = Array.from(label.value)
  return letters.map((text, index) => ({ text, color: sampleRoleColor(stops, index * 100 / Math.max(1, letters.length - 1)) }))
})
</script>

<template>
  <span class="player-identity" :title="label">
    <PlayerAvatar :name="label" :avatar-url="avatarUrl" :skin-url="skinUrl" :size="size" />
    <span class="player-identity-copy">
      <strong><span v-for="(glyph, index) in glyphs" :key="index" :style="{ color: glyph.color }">{{ glyph.text }}</span></strong>
      <small v-if="showDetail && detail">{{ detail }}</small>
    </span>
    <button v-if="expandable && detail" type="button" class="player-identity-toggle" :aria-expanded="showDetail"
      :aria-label="showDetail ? t('Свернуть сведения об игроке', 'Collapse player details') : t('Развернуть сведения об игроке', 'Expand player details')"
      @click="expanded = !showDetail">
      <component :is="showDetail ? ChevronUp : ChevronDown" :size="14" aria-hidden="true" />
    </button>
  </span>
</template>

<style scoped>
.player-identity { display: inline-flex; align-items: center; gap: .55rem; min-width: 0; max-width: 100%; vertical-align: middle; }
.player-identity-copy { display: grid; min-width: 0; text-align: start; }
.player-identity-copy > * { width: fit-content; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.player-identity-copy > strong { display: block; }
.player-identity-copy small { color: var(--muted); }
.player-identity-toggle { display: inline-grid; flex: none; place-items: center; inline-size: 24px; block-size: 24px; border: 0; border-radius: 5px; background: transparent; color: inherit; cursor: pointer; }
.player-identity-toggle:hover { background: var(--panel); }
</style>
