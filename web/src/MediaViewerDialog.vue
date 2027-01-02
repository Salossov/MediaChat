<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { AlignLeft, AudioLines, Copy, Download, File, FileText, Film, Image, RotateCw, WrapText, X } from 'lucide-vue-next'
import { siteUrl } from './api'
import DriveFileName from './DriveFileName.vue'
import MediaPicture from './MediaPicture.vue'
import MediaPlayback from './MediaPlayback.vue'
import { decodePreviewText, MAX_TEXT_PREVIEW, readPreviewBytes, viewerKind, type MediaViewerItem } from './mediaViewer'
import { useSite } from './store'

const props = defineProps<{ item: MediaViewerItem | null; sticker?: boolean; busy?: boolean }>()
const open = defineModel<boolean>('open', { required: true })
const { t } = useSite()
const titleId = useId()
const dialog = ref<HTMLDialogElement>()
const failure = ref(false)
const loading = ref(false)
const text = ref('')
const truncated = ref(false)
const wrap = ref(true)
const copied = ref(false)
const copyFailed = ref(false)
const attempt = ref(0)
const source = computed(() => props.item?.url ? siteUrl(props.item.url) : undefined)
const download = computed(() => props.item?.downloadUrl ? siteUrl(props.item.downloadUrl) : source.value)
const kind = computed(() => props.item ? viewerKind(props.item) : 'file')
const icon = computed(() => ({ image: Image, video: Film, audio: AudioLines, text: FileText, file: File }[kind.value]))
const mediaKey = computed(() => `${props.item?.id}:${source.value}:${attempt.value}`)
const poster = computed(() => {
  if (!source.value || kind.value !== 'video') return
  const url = new URL(source.value)
  if (!/^\/api\/(?:content|shared-drive\/files)\//.test(url.pathname)) return
  url.searchParams.set('preview', '1')
  return url.href
})

watch([open, dialog], ([visible, el]) => {
  if (!el) return
  if (visible && !el.open) el.showModal()
  else if (!visible && el.open) el.close()
}, { flush: 'post' })

watch([open, mediaKey], async ([visible], _, onCleanup) => {
  failure.value = false
  loading.value = false
  text.value = ''
  truncated.value = false
  wrap.value = true
  copyFailed.value = false
  copied.value = false
  const url = source.value, size = props.item?.size
  if (!visible || !url || kind.value !== 'text') return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  loading.value = true
  try {
    const response = await fetch(url, { signal: controller.signal, mode: 'same-origin',
      headers: size === 0 ? undefined : { Range: `bytes=0-${MAX_TEXT_PREVIEW - 1}` } })
    if (!response.ok) throw new Error('Text preview failed')
    const result = await readPreviewBytes(response, MAX_TEXT_PREVIEW)
    if (controller.signal.aborted) return
    text.value = decodePreviewText(result.bytes, result.truncated)
    truncated.value = result.truncated
  } catch {
    if (!controller.signal.aborted) failure.value = true
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
})

function close() {
  if (!props.busy) open.value = false
}

const pressedOutside = ref(false)
function outside(event: PointerEvent) {
  if (event.target !== dialog.value) return false
  const bounds = dialog.value.getBoundingClientRect()
  return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom
}

async function copyText() {
  const key = mediaKey.value
  try {
    await navigator.clipboard.writeText(text.value)
    if (open.value && mediaKey.value === key) { copied.value = true; copyFailed.value = false }
  } catch {
    if (open.value && mediaKey.value === key) copyFailed.value = true
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="media-viewer" :class="[`media-viewer-${kind}`, { 'media-viewer-with-aside': !!$slots.aside }]" :aria-labelledby="titleId"
      @close="!dialog?.open && (open = false)" @cancel="busy && $event.preventDefault()"
      @pointerdown="pressedOutside = outside($event)" @pointerup="pressedOutside && outside($event) && close(); pressedOutside = false">
      <template v-if="open && item">
        <header class="viewer-header">
          <div class="viewer-header-icon"><component :is="icon" :size="20" aria-hidden="true" /></div>
          <div class="viewer-heading">
            <h2 :id="titleId" :aria-label="item.name"><DriveFileName :name="item.name" file /></h2>
            <small v-if="item.detail">{{ item.detail }}</small>
          </div>
          <div class="viewer-actions">
            <slot name="actions" />
            <a v-if="download" class="viewer-button" :href="download" :download="item.downloadName ?? item.name"
              :aria-label="t('Скачать', 'Download')" :title="t('Скачать', 'Download')"><Download :size="18" /></a>
            <button type="button" class="viewer-button" :disabled="busy" autofocus :aria-label="t('Закрыть', 'Close')" :title="t('Закрыть', 'Close')" @click="close"><X :size="20" /></button>
          </div>
        </header>
        <div class="viewer-body">
          <div class="viewer-main">
            <div v-if="loading" class="viewer-message" role="status">{{ t('Читаем файл…', 'Reading file…') }}</div>
            <div v-else-if="!source || failure || kind === 'file'" class="viewer-message" :role="failure ? 'status' : undefined">
              <component :is="icon" :size="30" aria-hidden="true" />
              <span>{{ failure ? t('Не удалось открыть файл в просмотрщике', 'Could not open this file in the viewer') : t('Предпросмотр недоступен', 'Preview unavailable') }}</span>
              <button v-if="failure" type="button" class="viewer-button" @click="attempt++"><RotateCw :size="16" />{{ t('Повторить', 'Retry') }}</button>
            </div>
            <MediaPicture v-else-if="kind === 'image'" :key="mediaKey" :src="source" :item="item" :sticker="sticker" @failure="failure = true" />
            <MediaPlayback v-else-if="kind === 'video' || kind === 'audio'" :key="mediaKey" :src="source" :poster="poster"
              :video="kind === 'video'" :name="item.name" @failure="failure = true" />
            <div v-else class="viewer-text">
              <div class="viewer-text-tools">
                <span v-if="truncated" role="status">{{ t('Первые 256 КиБ', 'First 256 KiB') }}</span>
                <div class="viewer-text-actions">
                  <button type="button" class="viewer-button" :aria-pressed="wrap" @click="wrap = !wrap">
                    <component :is="wrap ? WrapText : AlignLeft" :size="16" />{{ t('Перенос строк', 'Wrap lines') }}
                  </button>
                  <button type="button" class="viewer-button" :disabled="!text" @click="copyText">
                    <Copy :size="16" />{{ truncated ? t('Скопировать фрагмент', 'Copy excerpt') : t('Скопировать', 'Copy') }}
                  </button>
                </div>
                <span v-if="copied || copyFailed" role="status">{{ copied ? t('Скопировано', 'Copied') : t('Не удалось скопировать', 'Could not copy') }}</span>
              </div>
              <pre v-if="text" :class="{ wrap }" tabindex="0" :aria-label="t('Содержимое файла', 'File contents')">{{ text }}</pre>
              <div v-else class="viewer-message">{{ t('Пустой файл', 'Empty file') }}</div>
            </div>
          </div>
          <aside v-if="$slots.aside" class="viewer-aside" :aria-label="t('Настройки элемента', 'Item settings')"><slot name="aside" /></aside>
        </div>
      </template>
    </dialog>
  </Teleport>
</template>

<style scoped>
.media-viewer { box-sizing: border-box; width: min(1060px, calc(100% - 32px)); height: min(760px, calc(100dvh - 40px)); max-width: none; max-height: none; padding: 0; border-radius: 14px; overflow: hidden; }
.media-viewer[open] { display: grid; grid-template-rows: auto minmax(0, 1fr); }
.media-viewer-text { width: min(910px, calc(100% - 32px)); }
.media-viewer-audio, .media-viewer-file { width: min(590px, calc(100% - 32px)); height: auto; }
.media-viewer-audio .viewer-main { min-height: min(250px, 52dvh); }
.media-viewer-file .viewer-main { min-height: 160px; }
.viewer-header { display: flex; align-items: center; gap: .75rem; min-width: 0; padding: 10px 12px 10px 16px; border-bottom: 1px solid var(--line); background: var(--well); }
.viewer-header-icon { display: grid; place-items: center; flex: none; width: 36px; height: 36px; color: var(--accent-text); }
.viewer-heading { display: grid; flex: 1; min-width: 0; gap: .15rem; }
.viewer-heading h2 { display: flex; min-width: 0; margin: 0; color: var(--text); font-size: 1rem; font-weight: 630; }
.viewer-heading small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dim); }
.viewer-actions,.viewer-text-actions { display: flex; gap: .25rem; align-items: center; }
.viewer-button,.viewer-actions :slotted(button) { display: inline-flex; align-items: center; justify-content: center; gap: .4rem; min-width: 38px; min-height: 38px; padding: 0 .45rem; border: 0; border-radius: 7px; color: var(--text); background: transparent; text-decoration: none; cursor: pointer; }
.viewer-button:hover:not(:disabled), .viewer-actions :slotted(button:hover:enabled) { background: var(--control-hover); }
.viewer-actions :slotted(button[aria-pressed=true]) { color: var(--accent-text); background: var(--accent-soft); }
.viewer-button:disabled { opacity: .4; cursor: default; }
.viewer-body { display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
.media-viewer-with-aside .viewer-body { grid-template-columns: minmax(0, 1fr) clamp(280px, 32%, 350px); }
.viewer-main { display: grid; grid-template-rows: minmax(0, 1fr); min-width: 0; min-height: 0; overflow: hidden; }
.viewer-aside { min-width: 0; min-height: 0; padding: 16px; overflow: auto; background: var(--well); border-inline-start: 1px solid var(--line); }
.viewer-message { display: flex; align-items: center; justify-content: center; flex-direction: column; gap: .7rem; padding: 16px; color: var(--dim); text-align: center; }
.viewer-text { display: grid; grid-template-rows: auto minmax(0, 1fr); min-height: 0; }
.viewer-text-tools { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .65rem; padding: 5px 12px; color: var(--dim); font-size: .82rem; border-bottom: 1px solid var(--line); }
.viewer-text-actions { margin-inline-end: auto; flex-wrap: wrap; }
.viewer-text pre { margin: 0; min-height: 0; overflow: auto; padding: clamp(12px, 3vw, 22px); background: var(--night); color: var(--text); font: .9rem/1.65 ui-monospace, Consolas, monospace; tab-size: 4; }
.viewer-text pre.wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
.viewer-text pre:focus-visible { outline: 2px solid var(--accent-text); outline-offset: -2px; }
@media (max-width: 700px) {
  .media-viewer-with-aside .viewer-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(140px, 1fr) minmax(0, 52%); }
  .viewer-aside { border-inline-start: 0; border-top: 1px solid var(--line); }
  .viewer-header { padding-inline: 8px; gap: .4rem; }
  .viewer-header-icon { width: 28px; }
  .viewer-button, .viewer-actions :slotted(button) { min-width: 42px; min-height: 42px; }
}
@media (max-width: 480px) {
  .media-viewer { width: calc(100% - 12px); }
  .media-viewer:not(.media-viewer-file,.media-viewer-audio) { height: calc(100dvh - 16px); }
}
</style>
