<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { Pause, Play, RotateCcw, ZoomIn, ZoomOut } from 'lucide-vue-next'
import { imageDecoderMime, MAX_ANIMATION_PREVIEW, readPreviewBytes, type MediaViewerItem } from './mediaViewer'
import { useSite } from './store'
import { EMOTE_LIMITS } from './mediaDimensions'

const props = defineProps<{ src: string; item: MediaViewerItem; sticker?: boolean }>()
const emit = defineEmits<{ failure: [] }>()
const { t } = useSite()
const frame = ref<HTMLDivElement>()
const canvas = ref<HTMLCanvasElement>()
const nativeImage = ref<HTMLImageElement>()
const width = ref(0)
const height = ref(0)
const zoom = ref(1)
const x = ref(0)
const y = ref(0)
const dragging = ref(false)
const controlled = ref(false)
const playing = ref(false)
const frameCount = ref(0)
const current = ref(0)
const transform = computed(() => `translate(${x.value}px, ${y.value}px) scale(${zoom.value})`)

const request = new AbortController()
let decoder: ImageDecoder | undefined
let timer = 0
let drawing = false
let pendingFrame: number | null = null
let drag: { id: number; x: number; y: number; panX: number; panY: number } | null = null

function pan(nextX: number, nextY: number) {
  if (!frame.value) return
  const { clientWidth, clientHeight } = frame.value
  const picture = controlled.value ? canvas.value : nativeImage.value
  const fit = Math.min((picture?.clientWidth || clientWidth) / (width.value || 1), (picture?.clientHeight || clientHeight) / (height.value || 1))
  const limitX = Math.max(0, (width.value * fit * zoom.value - clientWidth) / 2)
  const limitY = Math.max(0, (height.value * fit * zoom.value - clientHeight) / 2)
  x.value = Math.max(-limitX, Math.min(limitX, nextX))
  y.value = Math.max(-limitY, Math.min(limitY, nextY))
}

function setZoom(value: number) {
  zoom.value = Math.min(6, Math.max(1, value))
  pan(x.value, y.value)
}

function beginPan(event: PointerEvent) {
  if (zoom.value === 1 || event.button !== 0 || !event.isPrimary || !frame.value) return
  frame.value.setPointerCapture(event.pointerId)
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, panX: x.value, panY: y.value }
  dragging.value = true
}

function movePan(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return
  pan(drag.panX + event.clientX - drag.x, drag.panY + event.clientY - drag.y)
}

function endPan(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return
  drag = null
  dragging.value = false
}

function stopAnimation() {
  window.clearTimeout(timer)
  playing.value = false
  pendingFrame = null
  decoder?.close()
  decoder = undefined
}

async function showFrame(index: number) {
  window.clearTimeout(timer)
  if (!decoder || request.signal.aborted) return
  if (drawing) { pendingFrame = index; return }
  drawing = true
  try {
    const { image } = await decoder.decode({ frameIndex: index })
    try {
      const target = canvas.value
      if (request.signal.aborted || !target) return
      if (!controlled.value) {
        target.width = image.displayWidth
        target.height = image.displayHeight
      }
      const ctx = target.getContext('2d')
      if (!ctx) throw new Error('Canvas unavailable')
      ctx.clearRect(0, 0, target.width, target.height)
      ctx.drawImage(image, 0, 0)
      current.value = index
      controlled.value = true
      if (playing.value) {
        const delay = Math.max(16, (image.duration ?? 100_000) / 1000)
        timer = window.setTimeout(() => void showFrame((index + 1) % frameCount.value), delay)
      }
    } finally { image.close() }
  } catch {
    if (!request.signal.aborted) {
      stopAnimation()
      controlled.value = false
    }
  } finally {
    drawing = false
    const next = pendingFrame
    pendingFrame = null
    if (next !== null) void showFrame(next)
  }
}

async function loaded(event: Event) {
  if (width.value) return
  const image = event.currentTarget as HTMLImageElement
  width.value = image.naturalWidth
  height.value = image.naturalHeight
  const mime = imageDecoderMime(props.item)
  const byteLimit = props.sticker ? EMOTE_LIMITS.sticker.maxMiB * 1024 ** 2 : MAX_ANIMATION_PREVIEW
  if (!mime || typeof ImageDecoder === 'undefined' || (props.item.size ?? 0) > byteLimit
      || width.value * height.value > 16_777_216) return
  try {
    if (!await ImageDecoder.isTypeSupported(mime) || request.signal.aborted) return
    const response = await fetch(props.src, { mode: 'same-origin', signal: request.signal })
    if (!response.ok) return
    const { bytes, truncated } = await readPreviewBytes(response, byteLimit)
    if (truncated || request.signal.aborted) return
    const scale = Math.min(1, 1280 / Math.max(width.value, height.value))
    decoder = new ImageDecoder({ type: mime, data: bytes, preferAnimation: true,
      desiredWidth: Math.max(1, Math.round(width.value * scale)), desiredHeight: Math.max(1, Math.round(height.value * scale)) })
    await decoder.tracks.ready
    const track = decoder?.tracks.selectedTrack
    if (!track?.animated || track.frameCount < 2) { stopAnimation(); return }
    frameCount.value = track.frameCount
    playing.value = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    await showFrame(0)
  } catch { stopAnimation() }
}

function toggleAnimation() {
  playing.value = !playing.value
  if (playing.value) void showFrame(current.value)
  else window.clearTimeout(timer)
}

function seekFrame(value: number) {
  playing.value = false
  void showFrame(value)
}

onUnmounted(() => { request.abort(); stopAnimation() })
</script>

<template>
  <div class="media-picture" :class="{ 'is-sticker': sticker }">
    <div ref="frame" class="picture-stage" :class="{ zoomed: zoom > 1, dragging }"
      @wheel.prevent="setZoom(zoom * ($event.deltaY < 0 ? 1.16 : .86))" @dblclick="setZoom(zoom > 1 ? 1 : 2)"
      @pointerdown="beginPan" @pointermove="movePan" @pointerup="endPan" @pointercancel="endPan" @lostpointercapture="endPan">
      <img v-if="!controlled" ref="nativeImage" class="picture-content" :src="src" :alt="item.name" draggable="false" decoding="async"
        :style="{ transform }" @load="loaded" @error="emit('failure')">
      <canvas v-show="controlled" ref="canvas" class="picture-content" role="img" :aria-label="item.name" :style="{ transform }" />
    </div>
    <div class="picture-controls">
      <div v-if="controlled" class="picture-animation">
        <button type="button" :aria-label="playing ? t('Пауза', 'Pause') : t('Воспроизвести', 'Play')" @click="toggleAnimation">
          <component :is="playing ? Pause : Play" :size="17" fill="currentColor" />
        </button>
        <input type="range" min="0" :max="frameCount - 1" :value="current" :aria-label="t('Кадр анимации', 'Animation frame')"
          :aria-valuetext="`${current + 1} / ${frameCount}`" @input="seekFrame(($event.target as HTMLInputElement).valueAsNumber)">
        <span>{{ current + 1 }} / {{ frameCount }}</span>
      </div>
      <small v-else-if="width" class="picture-dimensions">{{ width }} × {{ height }}</small>
      <div class="picture-zoom">
        <button type="button" :disabled="zoom <= 1" :aria-label="t('Уменьшить', 'Zoom out')" @click="setZoom(zoom / 1.25)"><ZoomOut :size="17" /></button>
        <span>{{ Math.round(zoom * 100) }}%</span>
        <button type="button" :disabled="zoom >= 6" :aria-label="t('Увеличить', 'Zoom in')" @click="setZoom(zoom * 1.25)"><ZoomIn :size="17" /></button>
        <button type="button" :disabled="zoom === 1" :aria-label="t('Вписать изображение', 'Fit image')" @click="setZoom(1)"><RotateCcw :size="16" /></button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.media-picture { display: grid; min-width: 0; min-height: 0; grid-template-rows: minmax(0, 1fr) auto; }
.picture-stage { display: grid; place-items: center; position: relative; min-height: 0; overflow: hidden; background: var(--night); }
.picture-stage.zoomed { cursor: grab; touch-action: none; }
.picture-stage.dragging { cursor: grabbing; }
.picture-content { position: absolute; inset: 0; width: 100%; height: 100%; margin: auto; object-fit: contain; user-select: none; }
.is-sticker .picture-stage { background-color: var(--night); background-image: repeating-conic-gradient(var(--surface) 0 25%, transparent 0 50%); background-size: 24px 24px; }
.is-sticker .picture-content { width: min(100%, 28rem); height: min(100%, 28rem); }
.picture-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .3rem .6rem; padding: 6px 12px; border-top: 1px solid var(--line); background: var(--surface); }
.picture-animation, .picture-zoom { display: flex; align-items: center; gap: .35rem; }
.picture-animation { flex: 1 1 180px; }
.picture-animation input { flex: 1 1 0; min-width: 52px; accent-color: var(--accent-text); }
.picture-controls span, .picture-dimensions { font-size: .8rem; color: var(--dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
.picture-zoom { margin-inline-start: auto; }
.picture-controls button { display: grid; place-items: center; min-width: 36px; min-height: 36px; border: 0; border-radius: 7px; color: var(--text); background: transparent; cursor: pointer; }
.picture-controls button:disabled { opacity: .4; cursor: default; }
.picture-controls button:hover:enabled { background: var(--control-hover); }
</style>
