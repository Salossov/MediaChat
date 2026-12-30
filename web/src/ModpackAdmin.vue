<script setup lang="ts">
import { computed, nextTick, ref, watch, onMounted } from 'vue'
import {
  Archive,
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  FilePlus2,
  FileText,
  FolderOpen,
  GitBranch,
  History,
  Layers3,
  LoaderCircle,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings2,
  Trash2,
  Upload,
  UserMinus,
  Users,
  X,
} from 'lucide-vue-next'
import EntityPicker from './EntityPicker.vue'
import './modpack.css'

type PackPlayerProp = { id: string; name: string; email?: string; avatarUrl?: string | null }
const props = withDefaults(defineProps<{
  players?: PackPlayerProp[]
}>(), {
  players: () => [],
})

type Channel = 'stable' | 'test'
type OptionalGroup = { id: string; name: string; modIds: string[] }
type Issue = { severity: 'error' | 'warning'; path: string; message: string }
type Update = { versionId: string; version: string; sha512: string; downloadUrl: string }
type Item = {
  id: string
  path: string
  filename: string
  kind: 'mod' | 'config' | 'resourcepack' | 'shader' | 'other'
  source: 'upload' | 'modrinth' | 'manual'
  sourceUrl?: string
  modrinthUrl?: string
  url?: string
  projectId?: string
  versionId?: string
  sha256: string
  sha512: string
  size: number
  updatedAt: string
  updateAvailable?: Update
}
type ChannelSummary = {
  channel: Channel
  activeReleaseId: string | null
  version: string | null
  revision: number | null
  fileCount: number
  totalSize: number
  note: string
  updatedAt: string | null
  updatedBy: string | null
  updatedByName: string | null
  isCurrentDraft: boolean
}
type ReleaseSummary = {
  id: string
  channel: Channel
  version: string
  revision: number
  note: string
  fileCount: number
  totalSize: number
  createdAt: string
  createdBy: string | null
  createdByName: string | null
  active: boolean
}
type AccessEntry = {
  userId: string
  name: string
  email: string
  linked: boolean
  channel: Channel
  updatedAt: string
  updatedBy: string | null
}
type PlayerHit = { id: string; name: string; email: string; linked: boolean; channel: Channel }
type Draft = {
  version: string
  revision: number
  status: 'draft' | 'published'
  items: Item[]
  optionalGroups?: OptionalGroup[]
  issues: Issue[]
  bundled?: boolean
  channels?: { stable: ChannelSummary; test: ChannelSummary }
  releases?: ReleaseSummary[]
  testAccess?: AccessEntry[]
}
type SearchVersion = { versionId: string; version: string; sha512: string; downloadUrl: string }
type SearchHit = { projectId: string; title: string; description: string; iconUrl?: string; downloads: number; versions: SearchVersion[] }

const draft = ref<Draft>()
const loading = ref(true)
const busy = ref(false)
const status = ref('')
const error = ref('')
const notice = ref('')
const query = ref('')
const remoteQuery = ref('')
const tab = ref<'mods' | 'optional' | 'files' | 'history'>('mods')
const settingsOpen = ref(true)
const sort = ref<'default' | 'name' | 'recent' | 'size'>('default')
const dialog = ref<HTMLDialogElement>()
const mode = ref<'publish' | 'import' | 'modrinth' | 'upload' | 'group'>()
const groupEditor = ref<OptionalGroup>()
const groupQuery = ref('')
const confirmDeleteGroupId = ref('')
const staleDraft = ref(false)
const archive = ref<File>()
const dragging = ref(false)
const filter = ref('all')
const page = ref(0)
const replace = ref(false)
const results = ref<SearchHit[]>([])
const searching = ref(false)
const adding = ref('')
const importInput = ref<HTMLInputElement>()
const fileInput = ref<HTMLInputElement>()
const localFile = ref<File>()
const filePath = ref('')
const selectedVersions = ref<Record<string, string>>({})
const uploadProgress = ref<number | null>(null)
const publishChannel = ref<Channel>('stable')
const releaseNote = ref('')
const releaseFilter = ref<'all' | Channel>('all')
const confirmRollbackId = ref('')
const confirmDeleteItemId = ref('')
const pickerPlayerId = ref('')
const fallbackPlayers = ref<PlayerHit[]>([])
const savedVersion = ref('')

const mods = computed(() => draft.value?.items.filter(item => item.kind === 'mod') ?? [])
const files = computed(() => draft.value?.items.filter(item => item.kind !== 'mod') ?? [])
const groups = computed(() => draft.value?.optionalGroups ?? [])
const groupByMod = computed(() => new Map(groups.value.flatMap(group => group.modIds.map(id => [id, group] as const))))
const optionalCount = computed(() => mods.value.filter(item => groupByMod.value.has(item.id)).length)
const selectable = (item: Item) => item.kind === 'mod' && /\.jar$/i.test(item.path) && item.path.toLowerCase() !== 'mods/mediachat.jar'
const groupCandidates = computed(() => {
  const term = groupQuery.value.trim().toLocaleLowerCase('ru')
  return mods.value.filter(item => selectable(item) && item.filename.toLocaleLowerCase('ru').includes(term))
})
const tabs = computed(() => [
  { id: 'mods', label: 'Моды', icon: Layers3, count: mods.value.length },
  { id: 'optional', label: 'Необязательные моды', icon: Puzzle, count: optionalCount.value },
  { id: 'files', label: 'Файлы', icon: FolderOpen, count: files.value.length },
  { id: 'history', label: 'История', icon: History, count: draft.value?.releases?.length ?? 0 },
] as const)
const items = computed(() => tab.value === 'mods' ? mods.value : files.value)
const visible = computed(() => {
  const term = query.value.trim().toLocaleLowerCase('ru')
  const rows = items.value.filter(item => {
    if (filter.value !== 'all' && item.kind !== filter.value) return false
    return !term || `${item.path} ${item.filename} ${item.source}`.toLocaleLowerCase('ru').includes(term)
  })
  if (sort.value === 'name') rows.sort((a, b) => a.filename.localeCompare(b.filename, 'ru', { numeric: true }))
  if (sort.value === 'recent') rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  if (sort.value === 'size') rows.sort((a, b) => b.size - a.size)
  return rows
})

const pageSize = 100
const pageCount = computed(() => Math.max(1, Math.ceil(visible.value.length / pageSize)))
const pageItems = computed(() => visible.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
const updates = computed(() => draft.value?.items.filter(item => item.updateAvailable).length ?? 0)
const stableChannel = computed(() => draft.value?.channels?.stable ?? null)
const testChannel = computed(() => draft.value?.channels?.test ?? null)
const filteredReleases = computed(() =>
  (draft.value?.releases ?? []).filter(item => releaseFilter.value === 'all' || item.channel === releaseFilter.value)
)
const testAccess = computed(() => draft.value?.testAccess ?? [])
const testUserIds = computed(() => new Set(testAccess.value.map(item => item.userId)))
const skinById = computed(() => new Map(props.players.map(player => [player.id, player.avatarUrl ?? null])))
const playerPickerOptions = computed(() => {
  const source: PackPlayerProp[] = props.players.length
    ? props.players
    : fallbackPlayers.value.map(player => ({
        id: player.id,
        name: player.name,
        email: player.email,
        avatarUrl: skinById.value.get(player.id) ?? null,
      }))
  return source
    .filter(player => !testUserIds.value.has(player.id))
    .map(player => ({
      value: player.id,
      label: player.name,
      detail: player.email || undefined,
      avatarUrl: player.avatarUrl ?? null,
    }))
})

watch(tab, () => {
  query.value = ''
  filter.value = 'all'
  confirmRollbackId.value = ''
  confirmDeleteGroupId.value = ''
  dragging.value = false
  page.value = 0
})
watch([query, filter, sort, page], () => { confirmDeleteItemId.value = '' })
watch([query, filter, sort], () => {
  page.value = 0
})
watch(remoteQuery, () => { results.value = [] })
watch(pageCount, n => {
  page.value = Math.min(page.value, n - 1)
})

const bytes = (value: number) => {
  if (value < 1024) return `${value} Б`
  const units = ['КиБ', 'МиБ', 'ГиБ', 'ТиБ']
  let amount = value / 1024
  let index = 0
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024
    index++
  }
  return `${amount.toLocaleString('ru', { maximumFractionDigits: 1 })} ${units[index]}`
}

const formatDate = (value: string | null) => {
  if (!value) return 'Нет данных'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
}

async function request<T>(route: string, init: RequestInit = {}): Promise<T> {
  const headers = init.body instanceof FormData ? init.headers : { 'Content-Type': 'application/json', ...init.headers }
  const response = await fetch(route, { ...init, credentials: 'same-origin', headers })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    if (response.status === 409 && route === '/api/pack/admin/optional-groups') staleDraft.value = true
    throw Error(typeof body.error === 'string' ? body.error : `Ошибка запроса (${response.status})`)
  }
  return body as T
}

function upload<T>(route: string, form: FormData): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', route)
    xhr.withCredentials = true
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) uploadProgress.value = Math.floor((event.loaded / event.total) * 100)
    }
    xhr.onerror = () => reject(Error('Не удалось передать архив'))
    xhr.onload = () => {
      let body: Record<string, unknown>
      try {
        body = JSON.parse(xhr.responseText || '{}')
      } catch {
        reject(Error('Сервер вернул некорректный ответ'))
        return
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(Error(typeof body.error === 'string' ? body.error : `Ошибка запроса (${xhr.status})`))
      } else {
        resolve(body as T)
      }
    }
    xhr.send(form)
  })
}

async function load(options: { preserveVersion?: boolean; quiet?: boolean } = {}) {
  if (!options.quiet) loading.value = true
  error.value = ''
  try {
    const editedVersion = options.preserveVersion && draft.value && draft.value.version !== savedVersion.value
      ? draft.value.version
      : null
    const next = await request<Draft>('/api/pack/admin')
    savedVersion.value = next.version
    if (editedVersion !== null) next.version = editedVersion
    draft.value = next
    staleDraft.value = false
    if (!props.players.length) {
      const data = await request<{ players: PlayerHit[] }>('/api/pack/admin/players').catch(() => ({ players: [] }))
      fallbackPlayers.value = data.players
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Не удалось загрузить черновик'
  } finally {
    loading.value = false
  }
}

async function action<T>(label: string, operation: () => Promise<T>): Promise<T | null> {
  if (busy.value) return null
  busy.value = true
  status.value = label
  error.value = ''
  notice.value = ''
  try {
    return await operation()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка операции'
    return null
  } finally {
    busy.value = false
    status.value = ''
  }
}

async function openDialog(view: NonNullable<typeof mode.value>) {
  mode.value = view
  error.value = ''
  notice.value = ''
  await nextTick()
  if (dialog.value && !dialog.value.open) dialog.value.showModal()
}

function closeOnBackdrop(event: MouseEvent) {
  if (busy.value || !dialog.value || event.target !== dialog.value) return
  const rect = dialog.value.getBoundingClientRect()
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
    closeDialog()
  }
}

function closeDialog() {
  dialog.value?.close()
  mode.value = undefined
  localFile.value = archive.value = undefined
  replace.value = false
  error.value = ''
}

function acceptDraft(next: Draft) {
  const edited = draft.value?.version !== savedVersion.value
  const version = draft.value?.version
  savedVersion.value = next.version
  if (edited && version !== undefined) next.version = version
  draft.value = next
}

function editGroup(group?: OptionalGroup) {
  groupEditor.value = group ? { ...group, modIds: [...group.modIds] } : { id: crypto.randomUUID(), name: '', modIds: [] }
  groupQuery.value = ''
  confirmDeleteGroupId.value = ''
  void openDialog('group')
}

async function saveGroups(nextGroups: OptionalGroup[]) {
  const next = await action('Сохранение групп…', () => request<Draft>('/api/pack/admin/optional-groups', {
    method: 'POST',
    body: JSON.stringify({ revision: draft.value?.revision, groups: nextGroups }),
  }))
  if (!next) return
  acceptDraft(next)
  if (mode.value === 'group') closeDialog()
  confirmDeleteGroupId.value = ''
  notice.value = 'Группы модов сохранены'
}

async function saveGroup() {
  const group = groupEditor.value
  if (!group) return
  const name = group.name.trim()
  if (!name || groups.value.some(g => g.id !== group.id && g.name.toLocaleLowerCase('ru') === name.toLocaleLowerCase('ru'))) {
    error.value = 'Укажите уникальное название группы'
    return
  }
  const updated = { ...group, name }
  const exists = groups.value.some(g => g.id === group.id)
  await saveGroups(exists ? groups.value.map(g => g.id === group.id ? updated : g) : [...groups.value, updated])
}

async function assignMod(item: Item, event?: Event) {
  const select = event?.target as HTMLSelectElement | undefined
  const id = select?.value
  if (select) select.value = groupByMod.value.get(item.id)?.id ?? ''
  await saveGroups(groups.value.map(group => ({
    ...group,
    modIds: group.id === id ? [...group.modIds, item.id] : group.modIds.filter(modId => modId !== item.id),
  })))
}

function chooseArchive(event: Event) {
  const input = event.target as HTMLInputElement
  archive.value = input.files?.[0]
  input.value = ''
}

async function importArchive() {
  if (!archive.value) return
  const form = new FormData()
  form.append('file', archive.value)
  form.append('mode', replace.value ? 'replace' : 'merge')
  uploadProgress.value = 0
  const next = await action('Импорт сборки…', () => upload<Draft & { imported?: number }>('/api/pack/admin/import', form))
  uploadProgress.value = null
  if (next) {
    acceptDraft(next)
    closeDialog()
    query.value = ''
    filter.value = 'all'
    page.value = 0
    if (!mods.value.length && files.value.length) tab.value = 'files'
    notice.value = typeof next.imported === 'number'
      ? `Импортировано файлов: ${next.imported}`
      : 'Архив импортирован'
  }
}

function uploadLocal(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) previewFile(file)
}

function dropFile(event: DragEvent) {
  dragging.value = false
  if (busy.value || !event.dataTransfer?.files.length) return
  if (event.dataTransfer.files.length > 1) {
    error.value = 'Добавляйте по одному файлу'
    return
  }
  previewFile(event.dataTransfer.files[0]!)
}

function previewFile(file: File) {
  localFile.value = file
  const zipPath = filter.value === 'shader' ? 'shaderpacks/' : 'resourcepacks/'
  filePath.value = (/\.jar$/i.test(file.name) ? 'mods/' : /\.zip$/i.test(file.name) ? zipPath : 'config/') + file.name
  void openDialog('upload')
}

async function addLocal() {
  if (!localFile.value) return
  const clean = filePath.value.replaceAll('\\', '/').replace(/^\/+/, '')
  const parts = clean.split('/')
  const component = /^[\p{L}\p{N}_+.,() \[\]-]+$/u
  const safe = parts.every(part => part && part !== '.' && part !== '..' && component.test(part))
  const valid =
    safe &&
    ((parts[0] === 'mods' && parts.length === 2 && /\.jar$/i.test(clean)) ||
      ((parts[0] === 'config' || parts[0] === 'defaultconfigs') &&
        parts.length >= 2 &&
        /\.(toml|json|cfg|properties|yml|yaml|txt)$/i.test(clean)) ||
      ((parts[0] === 'resourcepacks' || parts[0] === 'shaderpacks') && parts.length === 2 && /\.zip$/i.test(clean)))
  if (!valid) {
    error.value = 'Путь должен указывать на mods/*.jar, config/, defaultconfigs/, resourcepacks/*.zip или shaderpacks/*.zip'
    return
  }
  const form = new FormData()
  form.append('file', localFile.value)
  form.append('path', clean)
  uploadProgress.value = 0
  const next = await action('Загрузка файла…', () => upload<Draft>('/api/pack/admin/item', form))
  uploadProgress.value = null
  if (next) {
    acceptDraft(next)
    closeDialog()
    tab.value = parts[0] === 'mods' ? 'mods' : 'files'
    query.value = ''
    filter.value = 'all'
    page.value = 0
    notice.value = 'Файл добавлен'
  }
}

async function searchModrinth() {
  const term = remoteQuery.value.trim()
  if (term.length < 2) {
    error.value = 'Введите от двух символов'
    return
  }
  searching.value = true
  error.value = ''
  try {
    const data = await request<{ hits: SearchHit[] }>('/api/pack/admin/search?q=' + encodeURIComponent(term))
    if (term !== remoteQuery.value.trim() || mode.value !== 'modrinth') return
    results.value = data.hits
    if (!results.value.length) error.value = 'Совместимых модов не найдено'
    for (const hit of results.value) selectedVersions.value[hit.projectId] = hit.versions[0]?.versionId ?? ''
  } catch (e) {
    if (mode.value === 'modrinth') error.value = e instanceof Error ? e.message : 'Поиск Modrinth не удался'
  } finally {
    searching.value = false
  }
}

async function addMod(hit: SearchHit) {
  adding.value = hit.projectId
  const version = hit.versions.find(item => item.versionId === selectedVersions.value[hit.projectId])
  if (!version) {
    error.value = 'Выберите версию мода'
    adding.value = ''
    return
  }
  const next = await action('Добавление с Modrinth…', () =>
    request<Draft>('/api/pack/admin/item', {
      method: 'POST',
      body: JSON.stringify({
        projectId: hit.projectId,
        versionId: version.versionId,
        kind: 'mod',
        url: version.downloadUrl,
        sha512: version.sha512,
        path: draft.value?.items.find(i => i.projectId === hit.projectId)?.path || `mods/${hit.projectId}.jar`,
      }),
    })
  )
  if (next) {
    acceptDraft(next)
    closeDialog()
    notice.value = `${hit.title} добавлен`
    remoteQuery.value = ''
    query.value = ''
    results.value = []
    filter.value = 'all'
  }
  adding.value = ''
}

async function remove(item: Item) {
  const next = await action('Удаление файла…', () =>
    request<Draft>('/api/pack/admin/item/' + encodeURIComponent(item.id), { method: 'DELETE' })
  )
  confirmDeleteItemId.value = ''
  if (next) {
    acceptDraft(next)
    notice.value = `Удален файл ${item.filename}`
  }
}

async function checkUpdates() {
  const result = await action('Сверка версий и хешей…', () =>
    request<{ checked: number; verified?: number; updates: Item[] }>('/api/pack/admin/update/check', {
      method: 'POST',
      body: '{}',
    })
  )
  if (result) {
    await load({ preserveVersion: true, quiet: true })
    const verified = result.verified ?? result.checked
    notice.value =
      verified < result.checked
        ? `Проверено ${verified} из ${result.checked}, обновлений: ${result.updates.length}. Modrinth ответил не для всех модов`
        : `Проверено ${verified} из ${result.checked}, обновлений: ${result.updates.length}`
  }
}

async function update(item: Item) {
  const next = await action(`Обновление ${item.filename}…`, () =>
    request<Draft>('/api/pack/admin/item/' + encodeURIComponent(item.id) + '/update', {
      method: 'POST',
      body: '{}',
    })
  )
  if (next) acceptDraft(next)
}

async function publish() {
  if (!draft.value?.version?.trim()) {
    error.value = 'Укажите версию перед публикацией'
    return
  }
  if (draft.value.issues.some(issue => issue.severity === 'error')) {
    error.value = 'Исправьте ошибки проверки до публикации'
    return
  }
  const channel = publishChannel.value
  const version = draft.value.version.trim()
  const next = await action(`Публикация в ${channel}…`, () =>
    request<Draft>('/api/pack/admin/publish', {
      method: 'POST',
      body: JSON.stringify({ version, channel, note: releaseNote.value.trim() }),
    })
  )
  if (next) {
    savedVersion.value = next.version
    draft.value = next
    releaseNote.value = ''
    closeDialog()
    confirmRollbackId.value = ''
    notice.value = `Сборка ${version} опубликована в ${channel}`
  }
}

async function rollback(release: ReleaseSummary) {
  const next = await action(`Откат ${release.channel} на ${release.version}…`, () =>
    request<Draft>('/api/pack/admin/rollback', {
      method: 'POST',
      body: JSON.stringify({ channel: release.channel, releaseId: release.id }),
    })
  )
  confirmRollbackId.value = ''
  if (next) {
    acceptDraft(next)
    notice.value = `Канал ${release.channel} переключен на ${release.version}`
  }
}

async function onPickPlayer(userId: string) {
  if (!userId) return
  const option = playerPickerOptions.value.find(item => item.value === userId)
  pickerPlayerId.value = ''
  if (!option) return
  await setPlayerChannel(option.value, option.label, 'test')
}

async function setPlayerChannel(userId: string, name: string, channel: Channel) {
  const next = await action(channel === 'test' ? 'Выдача доступа к test…' : 'Возврат в stable…', () =>
    request<Draft>('/api/pack/admin/access', {
      method: 'POST',
      body: JSON.stringify({ userId, channel }),
    })
  )
  if (next) {
    acceptDraft(next)
    notice.value = channel === 'test' ? `${name} переведен в test` : `${name} возвращен в stable`
  }
}

onMounted(() => void load())
</script>

<template>
  <section class="pack-admin" aria-label="Управление клиентской сборкой">
    <div v-if="loading" class="pack-state" role="status">
      <LoaderCircle :size="16" class="pack-spin" aria-hidden="true" />
      Загрузка черновика…
    </div>
    <div v-else-if="error && !draft" class="pack-state pack-error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="pack-button small" @click="load()">Повторить</button>
    </div>

    <template v-else-if="draft">
      <header class="pack-head admin-heading">
        <div>
          <div class="pack-title">
            <h2>Сборка игры</h2>
            <span class="pack-state-chip" :class="draft.status">
              {{ draft.status === 'draft' ? 'Черновик' : 'Опубликована' }}
            </span>
          </div>
          <p>Версия {{ savedVersion || 'не задана' }} · Ревизия {{ draft.revision }} · Файлов {{ draft.items.length }}</p>
        </div>
        <button
          type="button"
          class="admin-button"
          :disabled="busy || !draft.items.length || staleDraft"
          :title="staleDraft ? 'Сначала обновите черновик' : !draft.items.length ? 'Добавьте хотя бы один мод или файл перед публикацией' : 'Открыть окно публикации сборки'"
          @click="openDialog('publish')"
        >
          <Send :size="15" aria-hidden="true" /> Опубликовать
        </button>
      </header>

      <input ref="importInput" type="file" hidden accept=".zip,.mrpack" @change="chooseArchive">
      <input ref="fileInput" type="file" hidden :accept="tab === 'mods' ? '.jar' : '.toml,.json,.cfg,.properties,.yml,.yaml,.txt,.zip'" @change="uploadLocal">

      <div v-if="notice" class="pack-toast" role="status">
        <Check :size="15" aria-hidden="true" />
        <span>{{ notice }}</span>
        <button type="button" aria-label="Скрыть" @click="notice = ''"><X :size="14" /></button>
      </div>
      <div v-if="error && !mode" class="pack-toast error" role="alert">
        <CircleAlert :size="15" aria-hidden="true" />
        <span>{{ error }}</span>
        <button type="button" aria-label="Скрыть" @click="error = ''"><X :size="14" /></button>
      </div>

      <section class="pack-settings" aria-label="Настройки сборки">
        <button type="button" class="pack-settings-toggle" :aria-expanded="settingsOpen" @click="settingsOpen = !settingsOpen">
          <Settings2 :size="16" aria-hidden="true" /> Настройки сборки
          <span v-if="!settingsOpen">1.21.1 · NeoForge · {{ publishChannel }}</span>
          <ChevronDown :size="16" aria-hidden="true" />
        </button>
        <div v-show="settingsOpen" class="pack-settings-grid">
          <div><span>Minecraft</span><strong>1.21.1</strong></div>
          <div><span>Загрузчик</span><strong>NeoForge</strong></div>
          <label>
            <span>Версия сборки</span>
            <input v-model.trim="draft.version" class="pack-note-input" aria-label="Версия сборки" placeholder="0.4.0" :disabled="busy">
          </label>
          <label>
            <span>Канал публикации</span>
            <select v-model="publishChannel" class="pack-channel-select" :disabled="busy">
              <option value="stable">stable</option>
              <option value="test">test</option>
            </select>
          </label>
        </div>
      </section>

      <nav class="pack-tabs" aria-label="Разделы сборки">
        <button
          v-for="view in tabs" :key="view.id" type="button" :aria-label="view.label"
          :aria-pressed="tab === view.id" @click="tab = view.id"
        >
          <component :is="view.icon" :size="15" aria-hidden="true" />
          {{ view.label }} <span>{{ view.count }}</span>
        </button>
      </nav>

      <div v-if="staleDraft && !mode" class="pack-toast error">
        <span>Черновик изменился. Загрузите актуальную версию перед сохранением.</span>
        <button type="button" :disabled="busy" @click="load({ preserveVersion: true })">Обновить</button>
      </div>

      <section v-if="draft.issues.length" class="pack-issues" aria-label="Проверка сборки">
        <div class="pack-section-title">
          <h3>Проверка сборки</h3>
          <span>{{ draft.issues.length }}</span>
        </div>
        <article v-for="(issue, index) in draft.issues" :key="index" class="pack-issue" :class="issue.severity">
          <CircleAlert :size="15" aria-hidden="true" />
          <code>{{ issue.path }}</code>
          <span>{{ issue.message }}</span>
        </article>
      </section>

      <section v-if="tab === 'history'" class="pack-channels" aria-label="Каналы релизов и доступ">
        <div class="pack-section-title">
          <h3>Каналы релизов</h3>
        </div>

        <div class="pack-channel-grid">
          <article
            v-for="ch in [stableChannel, testChannel].filter((c): c is ChannelSummary => !!c)"
            :key="ch.channel"
            class="pack-channel-card"
            :class="[ch.channel, { selected: publishChannel === ch.channel }]"
          >
            <div class="pack-channel-head">
              <span class="pack-channel-badge" :class="ch.channel">
                <GitBranch :size="13" aria-hidden="true" />
                {{ ch.channel }}
              </span>
              <span class="pack-channel-status">
                {{ ch.version ? (ch.isCurrentDraft ? 'Текущий черновик' : 'Активен') : 'Пусто' }}
              </span>
            </div>
            <strong class="pack-channel-version">
              {{ ch.version || (ch.channel === 'test' ? 'Используется stable' : 'Нет релиза') }}
            </strong>
            <p v-if="ch.note" class="pack-channel-note">{{ ch.note }}</p>
            <div v-if="ch.version" class="pack-channel-meta">
              <span>{{ ch.fileCount }} файлов · {{ bytes(ch.totalSize) }}</span>
              <span>Ревизия {{ ch.revision }} · {{ formatDate(ch.updatedAt) }}</span>
              <span v-if="ch.updatedByName">{{ ch.updatedByName }}</span>
            </div>
            <button
              type="button"
              class="pack-button quiet small"
              :disabled="publishChannel === ch.channel"
              @click="publishChannel = ch.channel"
            >
              {{ publishChannel === ch.channel ? 'Выбран' : 'Выбрать' }}
            </button>
          </article>
        </div>

        <div class="pack-channel-subgrid">
          <div class="pack-releases-box">
            <div class="pack-section-title">
              <div class="pack-inline-title">
                <History :size="15" aria-hidden="true" />
                <h3>История релизов</h3>
                <span>{{ filteredReleases.length }}</span>
              </div>
              <select v-model="releaseFilter" class="pack-channel-select" aria-label="Фильтр релизов">
                <option value="all">Все каналы</option>
                <option value="stable">stable</option>
                <option value="test">test</option>
              </select>
            </div>
            <div v-if="!filteredReleases.length" class="pack-empty compact">Релизы не публиковались</div>
            <div v-else class="pack-release-list">
              <article v-for="rel in filteredReleases" :key="rel.id" class="pack-release-row" :class="{ active: rel.active }">
                <div class="pack-release-main">
                  <div class="pack-release-title">
                    <span class="pack-channel-badge" :class="rel.channel">{{ rel.channel }}</span>
                    <strong>{{ rel.version }}</strong>
                    <span v-if="rel.active" class="pack-active-pill">Активен</span>
                  </div>
                  <div class="pack-release-meta">
                    <span>{{ rel.fileCount }} файлов · {{ bytes(rel.totalSize) }}</span>
                    <span>{{ formatDate(rel.createdAt) }}</span>
                    <span v-if="rel.createdByName">{{ rel.createdByName }}</span>
                  </div>
                  <p v-if="rel.note" class="pack-release-note">{{ rel.note }}</p>
                </div>
                <div v-if="!rel.active" class="pack-release-actions">
                  <template v-if="confirmRollbackId === rel.id">
                    <button type="button" class="pack-button small publish" :disabled="busy" @click="rollback(rel)">
                      Подтвердить
                    </button>
                    <button type="button" class="pack-button quiet small" :disabled="busy" @click="confirmRollbackId = ''">
                      Отмена
                    </button>
                  </template>
                  <button v-else type="button" class="pack-button quiet small" :disabled="busy" @click="confirmRollbackId = rel.id">
                    <RotateCcw :size="13" aria-hidden="true" />
                    Откатить
                  </button>
                </div>
              </article>
            </div>
          </div>

          <div class="pack-access-box">
            <div class="pack-section-title">
              <div class="pack-inline-title">
                <Users :size="15" aria-hidden="true" />
                <h3>Доступ к test</h3>
                <span>{{ testAccess.length }}</span>
              </div>
            </div>

            <div class="pack-player-picker">
              <EntityPicker
                id="pack-test-player"
                v-model="pickerPlayerId"
                :options="playerPickerOptions"
                placeholder="Добавить игрока по нику или почте"
                :disabled="busy || !playerPickerOptions.length"
                @change="onPickPlayer"
              />
            </div>

            <div class="pack-access-list">
              <div v-if="!testAccess.length" class="pack-empty compact">Все игроки получают stable</div>
              <article v-for="entry in testAccess" :key="entry.userId" class="pack-access-row active">
                <div>
                  <strong>{{ entry.name }}</strong>
                  <span>{{ entry.email }} · {{ formatDate(entry.updatedAt) }}</span>
                </div>
                <button
                  type="button"
                  class="pack-button quiet small"
                  :disabled="busy"
                  @click="setPlayerChannel(entry.userId, entry.name, 'stable')"
                >
                  <UserMinus :size="13" aria-hidden="true" />
                  В stable
                </button>
              </article>
            </div>
          </div>
        </div>
      </section>

      <section v-else-if="tab === 'optional'" class="pack-files" aria-label="Группы необязательных модов">
        <header class="pack-panel-head">
          <div>
            <h3>Группы модов</h3>
            <p>Игрок выбирает группы или отдельные моды. Клиент добавляет обязательные зависимости выбранных модов.</p>
          </div>
          <button type="button" class="admin-button" :disabled="busy || staleDraft" title="Открыть окно создания группы необязательных модов" @click="editGroup()">
            <Plus :size="15" aria-hidden="true" /> Создать группу
          </button>
        </header>
        <div v-if="!groups.length" class="pack-empty">Групп пока нет. Все моды обязательны.</div>
        <article v-for="group in groups" :key="group.id" class="pack-group">
          <div class="pack-group-title">
            <div>
              <h4>{{ group.name }}</h4>
              <p>Модов в группе {{ group.modIds.length }}</p>
            </div>
            <div class="pack-actions">
              <button type="button" class="pack-button small" :disabled="busy || staleDraft" title="Открыть окно редактирования группы" @click="editGroup(group)">Изменить</button>
              <button type="button" class="pack-icon-button danger" :aria-label="'Удалить группу ' + group.name" :disabled="busy || staleDraft" @click="confirmDeleteGroupId = group.id">
                <Trash2 :size="15" aria-hidden="true" />
              </button>
            </div>
          </div>
          <div v-if="confirmDeleteGroupId === group.id" class="pack-actions">
            <span>Удалить группу и сделать ее моды обязательными?</span>
            <button type="button" class="pack-button small danger" :disabled="busy" @click="saveGroups(groups.filter(g => g.id !== group.id))">Удалить группу</button>
            <button type="button" class="pack-button small" :disabled="busy" @click="confirmDeleteGroupId = ''">Отмена</button>
          </div>
          <div v-for="item in mods.filter(mod => groupByMod.get(mod.id)?.id === group.id)" :key="item.id" class="pack-group-row">
            <Layers3 :size="15" aria-hidden="true" />
            <span>{{ item.filename }}</span>
            <button type="button" class="pack-button quiet small" :disabled="busy || staleDraft" @click="assignMod(item)">
              Сделать обязательным
            </button>
          </div>
        </article>
      </section>

      <section v-else class="pack-files" :aria-label="tab === 'mods' ? 'Моды черновика' : 'Файлы черновика сборки'">
        <header class="pack-panel-head">
          <div>
            <h3>{{ tab === 'mods' ? 'Моды сборки' : 'Файлы сборки' }}</h3>
            <p v-if="tab === 'mods'">Обязательных {{ mods.length - optionalCount }} · Необязательных {{ optionalCount }} · Обновлений {{ updates }}</p>
            <p v-else>Настройки, ресурспаки и шейдеры</p>
          </div>
          <div v-if="tab === 'mods'" class="pack-actions">
            <button type="button" class="pack-button quiet small" :disabled="busy || !mods.length" title="Проверить обновления модов на Modrinth" @click="checkUpdates">
              <RefreshCw :size="14" aria-hidden="true" /> Проверить обновления
            </button>
            <button type="button" class="pack-button small" :disabled="busy" title="Открыть окно импорта архива ZIP или .mrpack" @click="openDialog('import')">
              <Archive :size="14" aria-hidden="true" /> Импорт сборки
            </button>
            <button type="button" class="admin-button" :disabled="busy" title="Открыть окно поиска и добавления модов с Modrinth" @click="openDialog('modrinth')">
              <Plus :size="15" aria-hidden="true" /> Modrinth
            </button>
          </div>
        </header>

        <div class="pack-file-tools">
          <label class="pack-search">
            <Search :size="15" aria-hidden="true" />
            <input v-model="query" type="search" :placeholder="tab === 'mods' ? 'Найти мод в сборке' : 'Найти файл по имени или пути'" aria-label="Поиск в сборке">
          </label>
          <select v-if="tab === 'files'" v-model="filter" aria-label="Фильтр файлов">
            <option value="all">Все типы</option>
            <option value="config">Настройки</option>
            <option value="resourcepack">Ресурспаки</option>
            <option value="shader">Шейдеры</option>
            <option value="other">Другое</option>
          </select>
          <select v-model="sort" aria-label="Сортировка">
            <option value="default">По умолчанию</option>
            <option value="name">По названию</option>
            <option value="recent">Сначала новые</option>
            <option value="size">По размеру</option>
          </select>
          <span class="admin-count">{{ visible.length }} из {{ items.length }}</span>
        </div>

        <button
          type="button" class="pack-drop" :class="{ dragging }" :disabled="busy" aria-label="Добавить файл"
          @click="fileInput?.click()" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="dropFile"
        >
          <FilePlus2 :size="19" aria-hidden="true" />
          <span><strong>Добавить файл</strong> или перетащить {{ tab === 'mods' ? 'JAR' : 'конфиг или ZIP' }} сюда</span>
        </button>

        <div class="pack-list-head" :class="{ mods: tab === 'mods' }">
          <span>Файл и путь</span>
          <span>Источник и хеш</span>
          <span>Размер</span>
          <span v-if="tab === 'mods'">Установка</span>
          <span>Действия</span>
        </div>

        <div v-if="!pageItems.length" class="pack-empty">
          <FolderOpen :size="18" aria-hidden="true" />
          <span>{{ query || filter !== 'all' ? 'Ничего не найдено' : tab === 'mods' ? 'В сборке пока нет модов' : 'В сборке пока нет файлов' }}</span>
        </div>

        <article v-for="item in pageItems" :key="item.id" class="pack-file" :class="{ mods: tab === 'mods' }">
          <div class="pack-file-name">
            <span class="pack-file-icon">
              <FileText v-if="item.kind === 'config'" :size="15" aria-hidden="true" />
              <Layers3 v-else :size="15" aria-hidden="true" />
            </span>
            <div>
              <strong :title="item.path">{{ item.filename }}</strong>
              <code :title="item.path">{{ item.path }}</code>
            </div>
          </div>
          <div class="pack-source">
            <a v-if="item.modrinthUrl || item.sourceUrl" :href="item.modrinthUrl || item.sourceUrl" target="_blank" rel="noopener noreferrer">
              {{ item.source === 'modrinth' ? 'Modrinth' : 'Источник' }}
            </a>
            <span v-else>{{ item.source === 'modrinth' ? 'Modrinth' : item.source === 'upload' ? 'Загрузка' : 'Вручную' }}</span>
            <code :title="item.sha512">SHA-512 {{ item.sha512.slice(0, 12) }}</code>
          </div>
          <span class="pack-size">{{ bytes(item.size) }}</span>
          <select
            v-if="tab === 'mods'" class="pack-channel-select pack-install"
            :value="groupByMod.get(item.id)?.id ?? ''" :aria-label="'Установка ' + item.filename"
            :disabled="busy || staleDraft || !selectable(item)" @change="assignMod(item, $event)"
          >
            <option value="">Обязательный</option>
            <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
          </select>
          <div class="pack-file-actions">
            <button
              v-if="item.updateAvailable && confirmDeleteItemId !== item.id"
              type="button"
              class="pack-button small update"
              :disabled="busy"
              :title="'Обновить до ' + item.updateAvailable.version"
              @click="update(item)"
            >
              <ArrowDownToLine :size="14" aria-hidden="true" />
              Обновить
            </button>
            <span v-else-if="confirmDeleteItemId !== item.id" class="pack-current">{{ item.modrinthUrl ? 'Зеркало' : 'На сервере' }}</span>
            <template v-if="confirmDeleteItemId === item.id">
              <button
                type="button"
                class="pack-button small danger"
                :disabled="busy"
                @click="remove(item)"
              >
                Удалить
              </button>
              <button
                type="button"
                class="pack-button quiet small"
                :disabled="busy"
                @click="confirmDeleteItemId = ''"
              >
                Отмена
              </button>
            </template>
            <button
              v-else
              type="button"
              class="pack-icon-button danger"
              :aria-label="'Удалить ' + item.filename"
              :disabled="busy"
              @click="confirmDeleteItemId = item.id"
            >
              <Trash2 :size="15" />
            </button>
          </div>
        </article>

        <footer v-if="pageCount > 1" class="pack-pagination">
          <span>{{ pageItems.length }} из {{ visible.length }} · стр. {{ page + 1 }}/{{ pageCount }}</span>
          <div>
            <button type="button" class="pack-icon-button" aria-label="Предыдущая страница" :disabled="page === 0" @click="page--">
              <ChevronLeft :size="16" />
            </button>
            <button type="button" class="pack-icon-button" aria-label="Следующая страница" :disabled="page + 1 >= pageCount" @click="page++">
              <ChevronRight :size="16" />
            </button>
          </div>
        </footer>
      </section>

      <dialog ref="dialog" class="pack-dialog" :data-mode="mode" aria-labelledby="pack-dialog-title" @cancel.prevent="!busy && closeDialog()" @click="closeOnBackdrop">
        <header class="pack-section-title">
          <h3 id="pack-dialog-title">{{ mode === 'modrinth' ? 'Добавить мод с Modrinth' : mode === 'publish' ? 'Публикация сборки' : mode === 'import' ? 'Импорт сборки' : mode === 'group' ? 'Группа модов' : 'Добавить файл' }}</h3>
          <button type="button" class="pack-icon-button" :disabled="busy" aria-label="Закрыть окно" @click="closeDialog()">
            <X :size="16" />
          </button>
        </header>
        <div v-if="error" class="pack-toast error" role="alert">{{ error }}</div>
        <div v-if="busy" class="pack-dialog-status" role="status">
          <LoaderCircle :size="15" class="pack-spin" aria-hidden="true" />
          {{ status }} {{ uploadProgress === null ? '' : uploadProgress + '%' }}
        </div>

        <form v-if="mode === 'publish'" class="pack-form" @submit.prevent="publish">
          <p>Модов {{ mods.length }} · Файлов {{ files.length }} · Групп {{ groups.length }}</p>
          <label>Версия сборки
            <input v-model.trim="draft.version" class="pack-note-input" required :disabled="busy">
          </label>
          <label>Канал публикации
            <select v-model="publishChannel" class="pack-channel-select" :disabled="busy">
              <option value="stable">stable</option>
              <option value="test">test</option>
            </select>
          </label>
          <label>Заметка к релизу
            <input v-model="releaseNote" class="pack-note-input" maxlength="240" placeholder="Что изменилось" :disabled="busy">
          </label>
          <p v-if="draft.bundled">MediaChat.jar добавится при публикации.</p>
          <button type="submit" class="admin-button" :disabled="busy || staleDraft">
            <Send :size="15" aria-hidden="true" /> Опубликовать в {{ publishChannel }}
          </button>
        </form>

        <form v-else-if="mode === 'import'" class="pack-form" @submit.prevent="importArchive">
          <button type="button" class="pack-drop" :disabled="busy" @click="importInput?.click()">
            <Archive :size="18" aria-hidden="true" /> {{ archive?.name || 'Выбрать ZIP или .mrpack' }}
          </button>
          <label class="pack-replace">
            <input v-model="replace" type="checkbox" :disabled="busy">
            Заменить черновик
          </label>
          <p>{{ replace ? 'Текущие файлы черновика будут заменены содержимым архива.' : 'Файлы из архива добавятся в текущий черновик.' }}</p>
          <button type="submit" class="admin-button" :disabled="busy || !archive">Импортировать</button>
        </form>

        <form v-else-if="mode === 'upload' && localFile" class="pack-form" @submit.prevent="addLocal">
          <p>{{ localFile.name }} · {{ bytes(localFile.size) }}</p>
          <label>Путь
            <input v-model.trim="filePath" class="pack-note-input" required :disabled="busy" placeholder="mods/example.jar">
          </label>
          <p v-if="/\.zip$/i.test(localFile.name)">Для ресурспаков укажите resourcepacks/, для шейдеров – shaderpacks/.</p>
          <p v-else-if="! /\.jar$/i.test(localFile.name)">Используйте папку config/ или defaultconfigs/.</p>
          <button type="submit" class="admin-button" :disabled="busy">
            <Upload :size="14" aria-hidden="true" /> Добавить
          </button>
        </form>

        <form v-else-if="mode === 'group' && groupEditor" class="pack-form" @submit.prevent="saveGroup">
          <label>Название группы
            <input v-model="groupEditor.name" class="pack-note-input" required maxlength="80" :disabled="busy" autofocus>
          </label>
          <label class="pack-search">
            <Search :size="15" aria-hidden="true" />
            <input v-model="groupQuery" type="search" aria-label="Поиск модов группы" placeholder="Найти мод">
          </label>
          <div class="pack-group-choices">
            <p v-if="!groupCandidates.length">{{ groupQuery ? 'Ничего не найдено' : 'Нет модов для выбора' }}</p>
            <label v-for="item in groupCandidates" :key="item.id">
              <input v-model="groupEditor.modIds" type="checkbox" :value="item.id" :aria-label="'Включить ' + item.filename"
                :disabled="busy || (groupByMod.has(item.id) && groupByMod.get(item.id)?.id !== groupEditor.id)">
              <span>{{ item.filename }}</span>
              <span v-if="groupByMod.has(item.id) && groupByMod.get(item.id)?.id !== groupEditor.id">{{ groupByMod.get(item.id)?.name }}</span>
            </label>
          </div>
          <footer class="pack-section-title">
            <span>Выбрано {{ groupEditor.modIds.length }}</span>
            <button type="submit" class="admin-button" :disabled="busy || staleDraft || !groupEditor.name.trim()">Сохранить группу</button>
          </footer>
        </form>

        <template v-else-if="mode === 'modrinth'">
          <form class="pack-file-tools" @submit.prevent="searchModrinth">
            <label class="pack-search">
              <Search :size="15" aria-hidden="true" />
              <input v-model="remoteQuery" type="search" aria-label="Поиск на Modrinth" autofocus placeholder="Название мода" :disabled="busy">
            </label>
            <button type="submit" class="admin-button" :disabled="busy || searching || remoteQuery.trim().length < 2">
              {{ searching ? 'Поиск…' : 'Найти' }}
            </button>
          </form>
          <div v-if="results.length" class="pack-results">
            <h3>Результаты Modrinth</h3>
            <article v-for="hit in results" :key="hit.projectId">
              <Layers3 :size="18" aria-hidden="true" />
              <div>
                <strong>{{ hit.title }}</strong>
                <span>{{ hit.description }} · {{ hit.downloads.toLocaleString('ru') }} загрузок</span>
              </div>
              <select v-model="selectedVersions[hit.projectId]" :aria-label="'Версия мода ' + hit.title">
                <option v-for="version in hit.versions" :key="version.versionId" :value="version.versionId">
                  {{ version.version }}
                </option>
              </select>
              <button type="button" class="pack-button small" :disabled="busy || !!adding || !hit.versions.length" @click="addMod(hit)">
                <Plus :size="14" aria-hidden="true" />
                {{ adding === hit.projectId ? 'Добавление…' : 'Добавить' }}
              </button>
            </article>
          </div>
        </template>
      </dialog>

      <div v-if="busy && !mode" class="pack-progress" role="status">
        <span v-if="uploadProgress === null" class="pack-progress-bar"></span>
        <span v-else class="pack-progress-fill" :style="{ width: uploadProgress + '%' }"></span>
        <LoaderCircle :size="15" class="pack-spin" aria-hidden="true" />
        <span>{{ status }}</span>
        <strong v-if="uploadProgress !== null">{{ uploadProgress }}%</strong>
      </div>
    </template>
  </section>
</template>
