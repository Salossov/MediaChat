<script setup lang="ts">
import { computed, ref, onBeforeUnmount } from 'vue'
import { Play, Pause, ChevronLeft, ChevronRight, ArrowLeftToLine, ArrowRightToLine, LoaderCircle } from 'lucide-vue-next'
import type { ThumbData } from './media'

const props = defineProps<{
  maxClip: number
  duration: number
  start: number
  seconds: number
  fps: number
  sourceFps?: number
  animated: boolean
  playhead: number
  playing: boolean
  playLoading: boolean
  disabled: boolean
  stripBusy: boolean
  truncated?: boolean
}>()

const emit = defineEmits<{
  'update:start': [value: number]
  'update:seconds': [value: number]
  'update:playhead': [value: number]
  scrub: [value: number, final: boolean]
  trimChange: [start: number, seconds: number, focusTime: number, final: boolean]
  togglePlay: []
  step: [delta: number]
  markIn: []
  markOut: []
}>()

const trackRef = ref<HTMLElement>()
const stripCanvas = ref<HTMLCanvasElement>()
const drawnCount = ref(0)

const MIN_CLIP = 0.1

const round2 = (v: number) => Math.round(v * 100) / 100
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

const end = computed(() => round2(clamp(props.start + props.seconds, props.start, props.duration)))
const maxStart = computed(() => Math.max(0, Math.floor((props.duration - MIN_CLIP) * 100) / 100))
const minAnimatedStart = computed(() => Math.max(0, round2(end.value - props.maxClip)))
const maxAnimatedStart = computed(() => Math.min(maxStart.value, Math.max(0, round2(end.value - MIN_CLIP))))
const minEnd = computed(() => round2(Math.min(props.duration, props.start + MIN_CLIP)))
const maxEnd = computed(() => round2(Math.min(props.duration, props.start + props.maxClip)))
const stepSize = computed(() => {
  const base = props.animated ? props.fps : Math.min(60, Math.max(6, props.sourceFps || 24))
  return Math.max(0.01, Math.round((1 / base) * 1000) / 1000)
})

const startPct = computed(() => props.duration > 0 ? clamp((props.start / props.duration) * 100, 0, 100) : 0)
const endPct = computed(() => props.duration > 0 ? clamp((end.value / props.duration) * 100, 0, 100) : 100)
const headPct = computed(() => props.duration > 0 ? clamp((props.playhead / props.duration) * 100, 0, 100) : 0)

function fmtTime(sec: number) {
  const s = Math.max(0, sec)
  const mins = Math.floor(s / 60)
  const rem = s - mins * 60
  return mins > 0
    ? `${mins}:${rem.toFixed(2).padStart(5, '0')}`
    : `${rem.toFixed(2)} с`
}

function fmtTick(sec: number) {
  if (sec === 0) return '0'
  if (sec >= 60) {
    const m = Math.floor(sec / 60)
    const r = Math.round(sec - m * 60)
    return `${m}:${String(r).padStart(2, '0')}`
  }
  return Number.isInteger(sec) ? `${sec} с` : `${sec.toFixed(1)} с`
}

type Tick = { pct: number; label?: string; major: boolean }
const ticks = computed<Tick[]>(() => {
  const d = props.duration
  if (d <= 0) return []
  let major = 1, minor = 0.25
  if (d <= 2.2) { major = 0.5; minor = 0.1 }
  else if (d <= 6.5) { major = 1; minor = 0.25 }
  else if (d <= 15) { major = 2; minor = 0.5 }
  else if (d <= 35) { major = 5; minor = 1 }
  else { major = Math.ceil(d / 60) * 10; minor = major / 5 }

  const out: Tick[] = []
  const count = Math.floor(d / minor + 0.0001)
  for (let i = 0; i <= count; i++) {
    const t = Math.round(i * minor * 1000) / 1000
    if (t > d + 0.001) break
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 0.02
    out.push({
      pct: clamp((t / d) * 100, 0, 100),
      major: isMajor,
      label: isMajor ? fmtTick(t) : undefined,
    })
  }
  return out
})

function resetStrip() {
  drawnCount.value = 0
  const c = stripCanvas.value
  if (c) {
    const ctx = c.getContext('2d')
    ctx?.clearRect(0, 0, c.width, c.height)
  }
}

function drawThumb(thumb: ThumbData) {
  const c = stripCanvas.value
  if (!c) {
    thumb.bitmap.close()
    return
  }
  const targetW = thumb.width * thumb.count
  const targetH = thumb.height
  if (c.width !== targetW || c.height !== targetH) {
    c.width = targetW
    c.height = targetH
  }
  const ctx = c.getContext('2d')
  if (ctx) {
    ctx.drawImage(thumb.bitmap, thumb.index * thumb.width, 0, thumb.width, thumb.height)
  }
  thumb.bitmap.close()
  drawnCount.value = Math.max(drawnCount.value, thumb.index + 1)
}

defineExpose({ resetStrip, drawThumb })

type DragMode = 'playhead' | 'start' | 'end' | 'slide'
let dragMode: DragMode | null = null
let activePointerId: number | null = null
let slideOriginX = 0
let slideOriginStart = 0
let fixedEnd = 0

function timeFromClientX(clientX: number) {
  const el = trackRef.value
  if (!el || props.duration <= 0) return 0
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return 0
  return clamp(((clientX - rect.left) / rect.width) * props.duration, 0, props.duration)
}

function applyDrag(clientX: number, final: boolean) {
  if (!dragMode) return
  if (dragMode === 'playhead') {
    const t = round2(timeFromClientX(clientX))
    emit('update:playhead', t)
    emit('scrub', t, final)
    return
  }
  if (dragMode === 'start') {
    const raw = timeFromClientX(clientX)
    if (!props.animated) {
      const s = round2(clamp(raw, 0, maxStart.value))
      emit('trimChange', s, props.seconds, s, final)
      return
    }
    const maxAllowedStart = Math.max(0, round2(fixedEnd - MIN_CLIP))
    const minAllowedStart = Math.max(0, round2(fixedEnd - props.maxClip))
    const s = round2(clamp(raw, minAllowedStart, Math.min(maxStart.value, maxAllowedStart)))
    const len = round2(clamp(fixedEnd - s, MIN_CLIP, Math.min(props.maxClip, props.duration - s)))
    emit('trimChange', s, len, s, final)
    return
  }
  if (dragMode === 'end') {
    const raw = timeFromClientX(clientX)
    const e = round2(clamp(raw, minEnd.value, maxEnd.value))
    const len = round2(clamp(e - props.start, MIN_CLIP, Math.min(props.maxClip, props.duration - props.start)))
    emit('trimChange', props.start, len, round2(props.start + len), final)
    return
  }
  if (dragMode === 'slide') {
    const el = trackRef.value
    if (!el || props.duration <= 0) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const deltaT = ((clientX - slideOriginX) / rect.width) * props.duration
    const maxS = Math.max(0, round2(props.duration - props.seconds))
    const s = round2(clamp(slideOriginStart + deltaT, 0, maxS))
    emit('trimChange', s, props.seconds, s, final)
  }
}

function beginDrag(mode: DragMode, e: PointerEvent) {
  if (props.disabled || props.duration <= 0 || e.button !== 0 || activePointerId !== null) return
  e.preventDefault()
  e.stopPropagation()
  dragMode = mode
  activePointerId = e.pointerId
  slideOriginX = e.clientX
  slideOriginStart = props.start
  fixedEnd = end.value
  const captureEl = e.currentTarget as HTMLElement
  captureEl.setPointerCapture(e.pointerId)
  applyDrag(e.clientX, false)
}

function onDragMove(e: PointerEvent) {
  if (dragMode === null || e.pointerId !== activePointerId) return
  applyDrag(e.clientX, false)
}

function onDragEnd(e: PointerEvent) {
  if (dragMode === null || e.pointerId !== activePointerId) return
  applyDrag(e.clientX, true)
  const el = e.currentTarget as HTMLElement
  if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId)
  dragMode = null
  activePointerId = null
}

function onStartKey(e: KeyboardEvent) {
  if (props.disabled || props.duration <= 0) return
  const step = e.shiftKey ? 0.5 : stepSize.value
  let next = props.start
  if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = props.start - step
  else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = props.start + step
  else if (e.key === 'Home') next = props.animated ? minAnimatedStart.value : 0
  else if (e.key === 'End') next = props.animated ? maxAnimatedStart.value : maxStart.value
  else return
  e.preventDefault()
  if (!props.animated) {
    const s = round2(clamp(next, 0, maxStart.value))
    emit('trimChange', s, props.seconds, s, true)
    return
  }
  const fixed = end.value
  const s = round2(clamp(next, minAnimatedStart.value, maxAnimatedStart.value))
  const len = round2(clamp(fixed - s, MIN_CLIP, Math.min(props.maxClip, props.duration - s)))
  emit('trimChange', s, len, s, true)
}

function onEndKey(e: KeyboardEvent) {
  if (props.disabled || props.duration <= 0 || !props.animated) return
  const step = e.shiftKey ? 0.5 : stepSize.value
  let next = end.value
  if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = end.value - step
  else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = end.value + step
  else if (e.key === 'Home') next = minEnd.value
  else if (e.key === 'End') next = maxEnd.value
  else return
  e.preventDefault()
  const eVal = round2(clamp(next, minEnd.value, maxEnd.value))
  const len = round2(clamp(eVal - props.start, MIN_CLIP, Math.min(props.maxClip, props.duration - props.start)))
  emit('trimChange', props.start, len, round2(props.start + len), true)
}

function onHeadKey(e: KeyboardEvent) {
  if (props.disabled || props.duration <= 0) return
  const step = e.shiftKey ? 0.5 : stepSize.value
  let next = props.playhead
  if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = props.playhead - step
  else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = props.playhead + step
  else if (e.key === 'Home') next = props.animated ? props.start : 0
  else if (e.key === 'End') next = props.animated ? end.value : props.duration
  else return
  e.preventDefault()
  const t = round2(clamp(next, 0, props.duration))
  emit('update:playhead', t)
  emit('scrub', t, true)
}

onBeforeUnmount(() => {
  resetStrip()
})
</script>

<template>
  <section class="editor-timeline" aria-label="Шкала времени">
    <div class="tl-toolbar">
      <div class="tl-transport">
        <button
          v-if="animated"
          type="button"
          class="tl-btn tl-play"
          :class="{ active: playing }"
          :disabled="disabled || playLoading"
          :aria-label="playing ? 'Пауза' : 'Воспроизвести отрезок'"
          :title="playing ? 'Пауза' : 'Воспроизвести отрезок'"
          @click="emit('togglePlay')"
        >
          <LoaderCircle v-if="playLoading" class="animate-spin" :size="16" />
          <Pause v-else-if="playing" :size="16" />
          <Play v-else :size="16" />
          <span class="tl-play-label">{{ playing ? 'Пауза' : 'Пуск' }}</span>
        </button>
        <button
          type="button"
          class="tl-btn"
          :disabled="disabled"
          aria-label="Предыдущий кадр"
          title="Предыдущий кадр"
          @click="emit('step', -1)"
        >
          <ChevronLeft :size="17" />
        </button>
        <button
          type="button"
          class="tl-btn"
          :disabled="disabled"
          aria-label="Следующий кадр"
          title="Следующий кадр"
          @click="emit('step', 1)"
        >
          <ChevronRight :size="17" />
        </button>
        <span class="tl-sep" aria-hidden="true"></span>
        <button
          type="button"
          class="tl-btn"
          :disabled="disabled"
          aria-label="Начало по курсору"
          title="Начало по курсору"
          @click="emit('markIn')"
        >
          <ArrowLeftToLine :size="15" />
        </button>
        <button
          v-if="animated"
          type="button"
          class="tl-btn"
          :disabled="disabled"
          aria-label="Конец по курсору"
          title="Конец по курсору"
          @click="emit('markOut')"
        >
          <ArrowRightToLine :size="15" />
        </button>
      </div>
      <slot />
      <div class="tl-readout">
        <span class="tl-time">{{ fmtTime(playhead) }}<span class="tl-dim"> / {{ fmtTime(duration) }}</span></span>
        <span v-if="animated" class="tl-range">{{ start.toFixed(2) }}–{{ end.toFixed(2) }} с ({{ seconds.toFixed(2) }} с)</span>
      </div>
    </div>

    <div class="tl-viewport">
      <div
        class="tl-ruler"
        @pointerdown="beginDrag('playhead', $event)"
        @pointermove="onDragMove"
        @pointerup="onDragEnd"
        @pointercancel="onDragEnd"
      >
        <span
          v-for="(t, i) in ticks"
          :key="i"
          class="tl-tick"
          :class="{ major: t.major, 'edge-start': t.pct < 3, 'edge-end': t.pct > 97 }"
          :style="{ left: t.pct + '%' }"
        >
          <em v-if="t.label">{{ t.label }}</em>
        </span>
      </div>

      <div
        ref="trackRef"
        class="tl-track"
        :class="{ loading: stripBusy && drawnCount === 0 }"
        @pointerdown="beginDrag('playhead', $event)"
        @pointermove="onDragMove"
        @pointerup="onDragEnd"
        @pointercancel="onDragEnd"
      >
        <canvas ref="stripCanvas" class="tl-strip" aria-hidden="true"></canvas>

        <template v-if="animated">
          <div class="tl-mask tl-mask-left" :style="{ width: startPct + '%' }"></div>
          <div class="tl-mask tl-mask-right" :style="{ left: endPct + '%' }"></div>

          <div
            class="tl-selection"
            :style="{ left: startPct + '%', width: Math.max(0, endPct - startPct) + '%' }"
            @pointerdown="beginDrag('slide', $event)"
            @pointermove="onDragMove"
            @pointerup="onDragEnd"
            @pointercancel="onDragEnd"
          ></div>

          <div
            role="slider"
            :tabindex="disabled ? -1 : 0"
            class="tl-handle tl-handle-start"
            :style="{ left: startPct + '%', zIndex: 5 }"
            aria-label="Начало фрагмента"
            :aria-valuemin="minAnimatedStart"
            :aria-valuemax="maxAnimatedStart"
            :aria-valuenow="start"
            :aria-valuetext="start.toFixed(2) + ' с'"
            :aria-disabled="disabled"
            @pointerdown="beginDrag('start', $event)"
            @pointermove="onDragMove"
            @pointerup="onDragEnd"
            @pointercancel="onDragEnd"
            @keydown="onStartKey"
          ></div>

          <div
            role="slider"
            :tabindex="disabled ? -1 : 0"
            class="tl-handle tl-handle-end"
            :style="{ left: endPct + '%', zIndex: 5 }"
            aria-label="Конец фрагмента"
            :aria-valuemin="minEnd"
            :aria-valuemax="maxEnd"
            :aria-valuenow="end"
            :aria-valuetext="end.toFixed(2) + ' с'"
            :aria-disabled="disabled"
            @pointerdown="beginDrag('end', $event)"
            @pointermove="onDragMove"
            @pointerup="onDragEnd"
            @pointercancel="onDragEnd"
            @keydown="onEndKey"
          ></div>
        </template>
        <template v-else>
          <div
            role="slider"
            :tabindex="disabled ? -1 : 0"
            class="tl-frame-pin"
            :style="{ left: startPct + '%', zIndex: 5 }"
            aria-label="Начало фрагмента"
            :aria-valuemin="0"
            :aria-valuemax="maxStart"
            :aria-valuenow="start"
            :aria-valuetext="start.toFixed(2) + ' с'"
            :aria-disabled="disabled"
            @pointerdown="beginDrag('start', $event)"
            @pointermove="onDragMove"
            @pointerup="onDragEnd"
            @pointercancel="onDragEnd"
            @keydown="onStartKey"
          ></div>
        </template>

        <div
          role="slider"
          :tabindex="disabled ? -1 : 0"
          class="tl-playhead"
          :style="{ left: headPct + '%' }"
          aria-label="Курсор воспроизведения"
          :aria-valuemin="0"
          :aria-valuemax="duration"
          :aria-valuenow="playhead"
          :aria-valuetext="playhead.toFixed(2) + ' с'"
          :aria-disabled="disabled"
          @pointerdown="beginDrag('playhead', $event)"
          @pointermove="onDragMove"
          @pointerup="onDragEnd"
          @pointercancel="onDragEnd"
          @keydown="onHeadKey"
        ></div>
      </div>
    </div>

    <small v-if="truncated" class="tl-note">Доступны первые 1800 кадров или 30 секунд анимации.</small>
  </section>
</template>
