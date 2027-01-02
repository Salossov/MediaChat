<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { AudioLines, Expand, Minimize, Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX } from 'lucide-vue-next'
import { playbackTime } from './mediaViewer'
import { vPlayerVolume } from './playerVolume'
import { useSite } from './store'

const props = defineProps<{ src: string; video: boolean; name: string; poster?: string }>()
const emit = defineEmits<{ failure: [] }>()
const { t } = useSite()
const panel = ref<HTMLElement>()
const media = ref<HTMLMediaElement>()
const playing = ref(false)
const duration = ref(0)
const elapsed = ref(0)
const volume = ref(1)
const muted = ref(false)
const ready = ref(false)
const fullscreen = ref(false)
const rate = ref(1)
const validDuration = computed(() => Number.isFinite(duration.value) && duration.value > 0)
const hasFullscreen = computed(() => props.video && typeof document !== 'undefined' && document.fullscreenEnabled)

function sync() {
  const player = media.value
  if (!player) return
  ready.value = player.readyState >= HTMLMediaElement.HAVE_METADATA
  playing.value = !player.paused && !player.ended
  duration.value = player.duration
  elapsed.value = player.currentTime
  volume.value = player.volume
  muted.value = player.muted
}

async function togglePlayback() {
  const player = media.value
  if (!player) return
  if (!player.paused && !player.ended) {
    player.pause()
    return
  }
  try { await player.play() }
  catch { if (media.value === player && player.error) emit('failure') }
}

function seek(time: number) {
  if (!media.value || !validDuration.value || !Number.isFinite(time)) return
  media.value.currentTime = Math.min(duration.value, Math.max(0, time))
  elapsed.value = media.value.currentTime
}

function setVolume(value: number) {
  if (!media.value) return
  media.value.volume = value
  if (value) media.value.muted = false
  sync()
}

function toggleMute() {
  if (!media.value) return
  if (media.value.volume === 0) media.value.volume = .65
  media.value.muted = !muted.value && volume.value > 0
  sync()
}

async function toggleFullscreen() {
  if (!panel.value) return
  try {
    if (fullscreen.value) await document.exitFullscreen()
    else await panel.value.requestFullscreen()
  } catch {}
}

function syncFullscreen() { fullscreen.value = document.fullscreenElement === panel.value }
onMounted(() => document.addEventListener('fullscreenchange', syncFullscreen))
onUnmounted(() => document.removeEventListener('fullscreenchange', syncFullscreen))

function keyboard(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey || (event.target as HTMLElement)?.closest('button, input, select')) return
  if (event.key === ' ') void togglePlayback()
  else if (event.key === 'ArrowLeft') seek(elapsed.value - 5)
  else if (event.key === 'ArrowRight') seek(elapsed.value + 5)
  else return
  event.preventDefault()
}
</script>

<template>
  <div ref="panel" class="media-playback" :class="video ? 'is-video' : 'is-audio'"
    tabindex="0" role="group" :aria-label="name" @keydown="keyboard">
    <div v-if="video" class="media-screen">
      <video v-player-volume ref="media" :src="src" :poster="poster" playsinline preload="metadata"
        @click="togglePlayback" @loadedmetadata="sync" @durationchange="sync" @timeupdate="sync" @play="sync" @pause="sync" @ended="sync" @volumechange="sync" @error="emit('failure')" />
      <button v-if="!playing" type="button" class="media-center-play" :aria-label="t('Воспроизвести', 'Play')" @click="togglePlayback">
        <Play :size="26" fill="currentColor" />
      </button>
    </div>
    <div v-else class="audio-screen" aria-hidden="true"><AudioLines :size="56" :stroke-width="1.3" /></div>
    <audio v-if="!video" v-player-volume ref="media" :src="src" preload="metadata"
      @loadedmetadata="sync" @durationchange="sync" @timeupdate="sync" @play="sync" @pause="sync" @ended="sync" @volumechange="sync" @error="emit('failure')" />

    <div class="media-controls">
      <label class="media-scrub">
        <input type="range" min="0" :max="validDuration ? duration : 1" step="0.01" :value="elapsed" :disabled="!validDuration"
          :style="{ '--progress': `${validDuration ? elapsed / duration * 100 : 0}%` }"
          :aria-label="t('Позиция воспроизведения', 'Playback position')" :aria-valuetext="playbackTime(elapsed)"
          @input="seek(($event.target as HTMLInputElement).valueAsNumber)">
      </label>
      <div class="media-control-row">
        <button type="button" class="media-play" :aria-label="playing ? t('Пауза', 'Pause') : t('Воспроизвести', 'Play')" @click="togglePlayback">
          <component :is="playing ? Pause : Play" :size="18" fill="currentColor" />
        </button>
        <button class="media-skip" type="button" :aria-label="t('Назад на 10 секунд', 'Back 10 seconds')" :disabled="!validDuration" @click="seek(elapsed - 10)"><RotateCcw :size="17" /></button>
        <button class="media-skip" type="button" :aria-label="t('Вперед на 10 секунд', 'Forward 10 seconds')" :disabled="!validDuration" @click="seek(elapsed + 10)"><RotateCw :size="17" /></button>
        <span class="media-time" :aria-label="t('Время воспроизведения', 'Playback time')">{{ playbackTime(elapsed) }} <span>/ {{ validDuration ? playbackTime(duration) : (ready ? t('эфир', 'live') : '0:00') }}</span></span>
        <div class="media-volume">
          <button type="button" :aria-label="muted || !volume ? t('Включить звук', 'Unmute') : t('Выключить звук', 'Mute')" @click="toggleMute">
            <component :is="muted || !volume ? VolumeX : Volume2" :size="18" />
          </button>
          <input type="range" min="0" max="1" step="0.01" :style="{ '--progress': `${muted ? 0 : volume * 100}%` }" :value="muted ? 0 : volume"
            :aria-label="t('Громкость', 'Volume')" @input="setVolume(($event.target as HTMLInputElement).valueAsNumber)">
        </div>
        <select v-model.number="rate" :aria-label="t('Скорость воспроизведения', 'Playback speed')" @change="media && (media.playbackRate = rate)">
          <option v-for="speed in [0.5, 0.75, 1, 1.25, 1.5, 2]" :key="speed" :value="speed">{{ speed }}×</option>
        </select>
        <button v-if="hasFullscreen" type="button" :aria-label="fullscreen ? t('Выйти из полноэкранного режима', 'Exit fullscreen') : t('Полноэкранный режим', 'Fullscreen')" @click="toggleFullscreen">
          <component :is="fullscreen ? Minimize : Expand" :size="17" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.media-playback { min-width: 0; min-height: 0; display: grid; grid-template-rows: minmax(0, 1fr) auto; background: var(--surface); }
.media-screen { position: relative; display: grid; place-items: center; min-height: 0; background: #101010; color: white; }
.media-screen video { inline-size: 100%; block-size: 100%; min-width: 0; min-height: 0; object-fit: contain; cursor: pointer; }
.media-center-play { position: absolute; display: grid; place-items: center; border: 1px solid #fff4; border-radius: 50%; min-width: 60px; min-height: 60px; color: #fff; background: #171717d9; cursor: pointer; }
.media-center-play:hover { background: #303030; }
.media-center-play svg { translate: 2px 0; }
.audio-screen { display: grid; place-items: center; align-content: center; min-height: 5rem; background: var(--well); color: var(--accent-text); }
.media-controls { display: grid; gap: .3rem; padding: 8px 14px; border-top: 1px solid var(--line); }
.media-control-row { display: flex; align-items: center; gap: 4px; min-width: 0; }
.media-control-row button,.media-control-row select { display: grid; place-items: center; flex: none; min-height: 38px; min-width: 38px; padding: 0 7px; color: var(--text); background: transparent; border: 0; border-radius: 7px; cursor: pointer; }
.media-control-row button:disabled { opacity: .4; cursor: default; }
.media-control-row button:hover:enabled,.media-control-row select:hover { background: var(--control-hover); }
.media-control-row .media-play { color: var(--ink); background: var(--accent); }
.media-control-row .media-play:hover { background: var(--accent-hover); }
.media-time { display: flex; flex-wrap: wrap; gap: .25em; font-size: .82rem; padding-inline: 5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.media-time span { color: var(--dim); }
.media-volume { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
.media-volume input { width: clamp(44px, 10vw, 88px); }
.media-controls input[type=range] { appearance: none; display: block; min-height: 22px; background: transparent; cursor: pointer; padding: 0; border: 0; }
.media-scrub input { width: 100%; }
.media-controls input[type=range]::-webkit-slider-runnable-track { height: 4px; border-radius: 20px; background: linear-gradient(to right, var(--accent-text) 0 var(--progress), var(--line) var(--progress) 100%); }
.media-controls input[type=range]::-moz-range-track { height: 4px; border-radius: 20px; background: linear-gradient(to right, var(--accent-text) 0 var(--progress), var(--line) var(--progress) 100%); }
.media-controls input[type=range]::-webkit-slider-thumb { appearance: none; width: 13px; height: 13px; margin-top: -4px; border-radius: 50%; background: var(--accent-text); }
.media-controls input[type=range]::-moz-range-thumb { width: 13px; height: 13px; border-radius: 50%; background: var(--accent-text); border: 0; }
.media-controls input:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 3px; }
.media-playback:fullscreen { width: 100%; height: 100%; }
@media (max-width: 450px) {
  .media-controls { padding-inline: 8px; }
  .media-control-row .media-skip { display: none; }
  .media-control-row button,.media-control-row select { min-height: 42px; }
}
</style>
