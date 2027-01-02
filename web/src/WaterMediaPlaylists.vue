<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId } from 'vue'
import { ArrowDown, ArrowUp, Check, Copy, Film, Link2Off, ListVideo, RefreshCw, X } from 'lucide-vue-next'
import { errorText, post, request } from './api'
import DriveFileName from './DriveFileName.vue'
import { intlLocale } from './preferences'
import { useSite } from './store'

type PlaylistFile = { id: string; name: string }
type Playlist = {
  id: string
  files: PlaylistFile[]
  state: 'queued' | 'processing' | 'ready' | 'error'
  url: string | null
  error: string | null
  createdAt: string
}

const endpoint = '/api/drive/watermedia-playlists'
const emit = defineEmits<{ changed: [] }>()
const site = useSite()
const { t } = site
const titleId = useId()
const dialog = ref<HTMLDialogElement>()
const draft = ref<PlaylistFile[]>([])
const playlists = ref<Playlist[]>([])
const busy = ref(false)
const loading = ref(false)
const listError = ref('')
const actionError = ref('')
const copiedId = ref('')
const confirming = ref('')
const createdId = ref('')
const formatDate = computed(() => new Intl.DateTimeFormat(intlLocale(site.locale), { dateStyle: 'medium', timeStyle: 'short' }))

let pollTimer: number | undefined
let loadController: AbortController | undefined
let pollDelay = 2000
let generation = 0

const pending = (playlist: Playlist) => playlist.state === 'queued' || playlist.state === 'processing'
function stateLabel(state: Playlist['state']) {
  return {
    queued: t('В очереди', 'Queued'),
    processing: t('Подготовка видео', 'Preparing videos'),
    ready: t('Готов к просмотру', 'Ready to play'),
    error: t('Ошибка подготовки', 'Preparation failed'),
  }[state]
}

function stopLoading() {
  window.clearTimeout(pollTimer)
  loadController?.abort()
  loadController = undefined
  loading.value = false
}

async function load(background = false) {
  if (!dialog.value?.open || busy.value) return
  stopLoading()
  const controller = new AbortController()
  loadController = controller
  loading.value = !background
  try {
    const response = await request(endpoint, { signal: controller.signal })
    const data: { playlists: Playlist[] } = await response.json()
    if (controller.signal.aborted) return
    const previousReady = new Set(playlists.value.filter(row => row.state === 'ready').map(row => row.id))
    const currentReady = data.playlists.filter(row => row.state === 'ready')
    playlists.value = data.playlists
    listError.value = ''
    if (previousReady.size !== currentReady.length || currentReady.some(row => !previousReady.has(row.id))) emit('changed')
  } catch (error) {
    if (!controller.signal.aborted) listError.value = errorText(error)
  } finally {
    if (loadController === controller) {
      loading.value = false
      loadController = undefined
      if (dialog.value?.open && playlists.value.some(pending)) {
        pollTimer = window.setTimeout(() => void load(true), pollDelay)
        pollDelay = Math.min(15000, pollDelay * 1.5)
      }
    }
  }
}

function refresh() {
  pollDelay = 2000
  void load()
}

function show(files: PlaylistFile[] = []) {
  if (!dialog.value || dialog.value.open) return
  draft.value = files.slice()
  playlists.value = []
  listError.value = ''
  actionError.value = ''
  copiedId.value = ''
  confirming.value = ''
  createdId.value = ''
  dialog.value.showModal()
  refresh()
}

defineExpose({ show })

function close() {
  generation++
  stopLoading()
}

onBeforeUnmount(close)

function move(index: number, delta: number) {
  const target = index + delta
  if (busy.value || target < 0 || target >= draft.value.length) return
  const [file] = draft.value.splice(index, 1)
  draft.value.splice(target, 0, file)
}

async function create() {
  if (busy.value || draft.value.length < 2 || draft.value.length > 20 || !site.can('files.share')) return
  const opened = generation
  stopLoading()
  busy.value = true
  actionError.value = ''
  try {
    const { playlist } = await post<{ playlist: Playlist }>(endpoint, { fileIds: draft.value.map(file => file.id) })
    if (opened !== generation) return
    createdId.value = playlist.id
    playlists.value = [playlist, ...playlists.value.filter(row => row.id !== playlist.id)]
    draft.value = []
    if (playlist.state === 'ready') emit('changed')
    dialog.value?.querySelector<HTMLButtonElement>('.wm-close')?.focus()
  } catch (error) {
    if (opened === generation) actionError.value = errorText(error)
  } finally {
    busy.value = false
    if (opened === generation) refresh()
  }
}

async function revoke(playlist: Playlist) {
  if (busy.value || confirming.value !== playlist.id) return
  const opened = generation
  stopLoading()
  busy.value = true
  actionError.value = ''
  try {
    await post(`${endpoint}/${encodeURIComponent(playlist.id)}/revoke`)
    if (opened !== generation) return
    playlists.value = playlists.value.filter(row => row.id !== playlist.id)
    confirming.value = ''
    dialog.value?.querySelector<HTMLButtonElement>('.wm-close')?.focus()
    site.note(t('Доступ к плейлисту отозван', 'Playlist link revoked'))
    emit('changed')
  } catch (error) {
    if (opened === generation) actionError.value = errorText(error)
  } finally {
    busy.value = false
    if (opened === generation) refresh()
  }
}

async function copy(playlist: Playlist, event: MouseEvent) {
  if (!playlist.url) return
  const opened = generation
  const field = (event.currentTarget as HTMLButtonElement).previousElementSibling
  try {
    await navigator.clipboard.writeText(playlist.url)
    if (opened !== generation) return
    copiedId.value = playlist.id
    site.note(t('Ссылка скопирована', 'Link copied'))
  } catch {
    if (opened !== generation) return
    if (field instanceof HTMLInputElement) { field.focus(); field.select() }
    site.note(t('Скопируйте выделенную ссылку вручную', 'Copy the selected link manually'))
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="wm-playlists" :aria-labelledby="titleId" @close="close" @cancel="busy && $event.preventDefault()">
      <header class="wm-header">
        <ListVideo :size="22" aria-hidden="true" />
        <h2 :id="titleId">{{ draft.length ? t('Новый плейлист WaterMedia', 'New WaterMedia playlist') : t('Плейлисты WaterMedia', 'WaterMedia playlists') }}</h2>
        <button type="button" class="wm-icon wm-close" :disabled="busy" autofocus
          :aria-label="t('Закрыть', 'Close')" :title="t('Закрыть', 'Close')" @click="dialog?.close()"><X :size="19" /></button>
      </header>

      <form v-if="draft.length" class="wm-content" @submit.prevent="create">
        <p>{{ t('Проверьте порядок воспроизведения. Видео будут доступны всем, у кого есть ссылка на этот плейлист.', 'Check the playback order. Anyone with the playlist link can watch these videos.') }}</p>
        <ol class="wm-draft">
          <li v-for="(file, index) in draft" :key="file.id">
            <span class="wm-order" aria-hidden="true">{{ index + 1 }}</span>
            <Film :size="16" aria-hidden="true" />
            <DriveFileName :name="file.name" file />
            <div class="wm-order-actions">
              <button type="button" class="wm-icon" :disabled="busy || index === 0" :title="t('Выше', 'Move up')"
                :aria-label="t(`Переместить ${file.name} выше`, `Move ${file.name} up`)" @click="move(index, -1)"><ArrowUp :size="16" /></button>
              <button type="button" class="wm-icon" :disabled="busy || index === draft.length - 1" :title="t('Ниже', 'Move down')"
                :aria-label="t(`Переместить ${file.name} ниже`, `Move ${file.name} down`)" @click="move(index, 1)"><ArrowDown :size="16" /></button>
            </div>
          </li>
        </ol>
        <p v-if="actionError" class="wm-error" role="alert">{{ actionError }}</p>
        <div class="wm-footer">
          <button type="button" class="subtle wm-button" :disabled="busy" @click="dialog?.close()">{{ t('Отмена', 'Cancel') }}</button>
          <button type="submit" class="primary wm-button" :disabled="busy || !site.can('files.share')">
            {{ busy ? t('Создаем…', 'Creating…') : t('Создать ссылку', 'Create link') }}
          </button>
        </div>
      </form>

      <section v-else class="wm-content">
        <div class="wm-list-toolbar">
          <p>{{ t('Вставьте готовую ссылку в WaterMedia. Плейлист воспроизводится как один поток.', 'Paste a ready link into WaterMedia. The playlist plays as one stream.') }}</p>
          <button type="button" class="wm-icon" :disabled="busy || loading" :aria-label="t('Обновить', 'Refresh')"
            :title="t('Обновить', 'Refresh')" @click="refresh"><RefreshCw :size="16" /></button>
        </div>
        <p v-if="actionError || listError" class="wm-error" role="alert">{{ actionError || listError }}</p>
        <p v-else-if="loading && !playlists.length" role="status">{{ t('Загружаем плейлисты…', 'Loading playlists…') }}</p>
        <div v-else-if="!playlists.length" class="wm-empty">
          <ListVideo :size="30" aria-hidden="true" />
          <p>{{ t('Пока нет плейлистов', 'No playlists yet') }}</p>
          <small v-if="site.can('files.share')">{{ t('Выберите от 2 до 20 видео на диске и нажмите «Создать плейлист».', 'Select 2 to 20 videos on your drive and choose Create playlist.') }}</small>
        </div>
        <ul v-if="playlists.length" class="wm-list">
          <li v-for="playlist in playlists" :key="playlist.id" class="wm-row">
            <div class="wm-row-head">
              <div class="wm-row-name">
                <strong><DriveFileName :name="playlist.files[0]?.name ?? t('Плейлист', 'Playlist')" file /></strong>
                <small><time :datetime="playlist.createdAt">{{ formatDate.format(new Date(playlist.createdAt)) }}</time></small>
              </div>
              <span class="wm-status" :class="playlist.state" :role="createdId === playlist.id ? 'status' : undefined">{{ stateLabel(playlist.state) }}</span>
            </div>
            <details class="wm-tracks">
              <summary>{{ t('Видео', 'Videos') }} <span>{{ playlist.files.length }}</span></summary>
              <ol><li v-for="file in playlist.files" :key="file.id">{{ file.name }}</li></ol>
            </details>
            <div v-if="playlist.url && playlist.state === 'ready'" class="wm-link">
              <input :value="playlist.url" type="url" readonly :aria-label="t('Ссылка на плейлист WaterMedia', 'WaterMedia playlist link')" @focus="($event.target as HTMLInputElement).select()">
              <button type="button" class="secondary wm-button" @click="copy(playlist, $event)">
                <component :is="copiedId === playlist.id ? Check : Copy" :size="16" aria-hidden="true" />
                {{ copiedId === playlist.id ? t('Скопировано', 'Copied') : t('Копировать', 'Copy') }}
              </button>
            </div>
            <p v-else-if="playlist.state === 'error' && playlist.error" class="wm-error">{{ playlist.error }}</p>
            <p v-else-if="playlist.id === createdId && pending(playlist)">{{ t('Ссылка появится после подготовки. Можно закрыть это окно.', 'The link will appear when preparation finishes. You can close this window.') }}</p>
            <div v-if="confirming === playlist.id" class="wm-revoke-confirm">
              <p>{{ t('По этой ссылке больше нельзя будет открыть плейлист.', 'This link will no longer open the playlist.') }}</p>
              <button type="button" class="subtle wm-button" :disabled="busy" @click="confirming = ''">{{ t('Отмена', 'Cancel') }}</button>
              <button type="button" class="wm-button wm-danger" :disabled="busy" @click="revoke(playlist)">{{ t('Отозвать', 'Revoke') }}</button>
            </div>
            <button v-else type="button" class="wm-revoke wm-button" :disabled="busy" @click="confirming = playlist.id">
              <Link2Off :size="15" aria-hidden="true" />{{ t('Отозвать ссылку', 'Revoke link') }}
            </button>
          </li>
        </ul>
      </section>
    </dialog>
  </Teleport>
</template>

<style scoped>
.wm-playlists{box-sizing:border-box;width:min(590px,calc(100% - 24px));max-width:none;max-height:calc(100dvh - 28px);padding:0;border-radius:14px;overflow:auto;overscroll-behavior:contain}
.wm-header{position:sticky;inset-block-start:0;z-index:1;display:flex;align-items:center;gap:12px;padding:10px 12px 10px 18px;border-bottom:1px solid var(--line);background:var(--well)}
.wm-header>svg,.wm-empty>svg{flex:none;color:var(--accent-text)}
.wm-header h2{flex:1;margin:0;font-size:1.04rem;font-weight:630;overflow-wrap:anywhere}
.wm-content{display:grid;min-width:0;gap:14px;padding:16px 18px 18px}
.wm-content p{margin:0;color:var(--dim);font-size:.875rem;line-height:1.45;overflow-wrap:anywhere}
.wm-icon,.wm-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;border-radius:7px;cursor:pointer;font-size:.86rem}
.wm-icon{min-width:38px;padding:0;color:var(--dim);border:0;background:transparent}
.wm-icon:hover:enabled,.wm-revoke:hover:enabled{color:var(--text);background:var(--control-hover)}
.wm-icon:disabled,.wm-button:disabled{opacity:.42;cursor:default}
.wm-button{padding:0 10px}
.wm-draft,.wm-list{display:grid;min-width:0;margin:0;padding:0;list-style:none}
.wm-draft{max-height:min(42dvh,370px);overflow:auto;border:1px solid var(--line);border-radius:8px;overscroll-behavior:contain}
.wm-draft li{display:grid;grid-template-columns:2ch auto minmax(0,1fr) auto;align-items:center;gap:8px;padding:4px 8px 4px 10px;min-height:46px;color:var(--text);font-size:.875rem}
.wm-draft li+li{border-top:1px solid var(--line)}
.wm-draft li>svg,.wm-order{color:var(--dim)}
.wm-order{font-size:.8rem;font-variant-numeric:tabular-nums;text-align:center}
.wm-order-actions,.wm-footer,.wm-list-toolbar,.wm-row-head,.wm-revoke-confirm{display:flex;align-items:center;gap:6px;min-width:0}
.wm-footer{justify-content:flex-end;flex-wrap:wrap}
.wm-list-toolbar,.wm-row-head{justify-content:space-between;gap:10px}
.wm-empty{display:grid;justify-items:center;gap:8px;padding:26px 12px;border:1px dashed var(--line);border-radius:9px;text-align:center;color:var(--dim)}
.wm-empty p{color:var(--text);font-weight:550}
.wm-list{gap:10px}
.wm-row{display:grid;gap:10px;min-width:0;padding:12px;border:1px solid var(--line);border-radius:9px;background:var(--surface)}
.wm-row-name{display:grid;gap:4px;min-width:0}
.wm-row-name strong{min-width:0;font-size:.9rem;font-weight:600}
.wm-row-name small{color:var(--dim);font-variant-numeric:tabular-nums}
.wm-status{flex:none;padding:4px 7px;border-radius:6px;color:var(--dim);background:var(--control-bg);font-size:.76rem}
.wm-status.ready{color:var(--accent-text);background:var(--accent-soft)}
.wm-status.error,.wm-content .wm-error,.wm-danger{color:var(--error)}
.wm-status.error,.wm-danger{background:var(--error-bg)}
.wm-danger:hover:enabled{box-shadow:inset 0 0 0 1px var(--error-line)}
.wm-tracks{color:var(--dim);font-size:.85rem}
.wm-tracks summary{width:fit-content;cursor:pointer}
.wm-tracks ol{margin:6px 0 0;padding-inline-start:25px;overflow-wrap:anywhere}
.wm-tracks li+li{margin-top:4px}
.wm-link{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;min-width:0}
.wm-link input{min-width:0;width:100%;padding:0 9px;border:1px solid var(--line);border-radius:7px;background:var(--well);color:var(--text);font-size:.85rem;text-overflow:ellipsis}
.wm-link input:focus-visible,.wm-tracks summary:focus-visible{outline:2px solid var(--accent-text);outline-offset:2px}
.wm-revoke{justify-self:end;color:var(--dim);background:transparent}
.wm-revoke-confirm{flex-wrap:wrap;justify-content:flex-end}
.wm-revoke-confirm p{margin-inline-end:auto}
@media(max-width:520px){
 .wm-header{padding-inline:10px}
 .wm-content{padding:12px}
 .wm-icon,.wm-button{min-height:44px}
 .wm-icon{min-width:44px}
 .wm-draft li{gap:6px;padding-inline:6px}
 .wm-order-actions{gap:0}
 .wm-link input{font-size:16px}
}
</style>
