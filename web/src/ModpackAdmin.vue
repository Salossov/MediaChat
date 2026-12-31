<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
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
  Folder,
  FolderOpen,
  FolderUp,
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
import {
  NEOFORGE_DEFAULT_VERSION,
  buildFolderTree,
  buildNeoForgeVersionOptions,
  collectFolderPaths,
  detectTargetPath,
  findFolderNode,
  flattenVisibleTree,
  normalizePackPath,
  parentFolderOf,
  providerLabel,
  resolveTrackingStatus,
  validatePackPath,
  type CurseForgeMetaSummary,
  type PackTreeRow,
  type PlatformMatchSummary,
  type PlatformProvider,
  type TrackingStatus,
} from './modpackTree'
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
  title?: string
  iconUrl?: string
  kind: 'mod' | 'config' | 'resourcepack' | 'shader' | 'other'
  source: 'upload' | 'modrinth' | 'manual'
  sourceUrl?: string
  modrinthUrl?: string
  url?: string
  projectId?: string
  versionId?: string
  version?: string
  versionNumber?: string
  trackingStatus?: TrackingStatus
  trackingMessage?: string
  platform?: PlatformProvider
  platformMatch?: PlatformMatchSummary
  curseforge?: CurseForgeMetaSummary
  sha256: string
  sha512: string
  size: number
  updatedAt: string
  updateAvailable?: Update
}
type ProviderStatus = {
  modrinth: { configured: boolean }
  curseforge: { configured: boolean; reason?: string; message?: string }
}
type PlatformStatus = {
  running: boolean
  queuedCount: number
  lastRunAt: string | null
  lastChecked: number
  lastVerified: number
  lastMatched: number
  lastUpdated: number
  lastError: string | null
  providers: ProviderStatus
}
type PlatformVersionOption = {
  provider: PlatformProvider
  projectId: string
  versionId: string
  version: string
  versionType: 'release' | 'beta' | 'alpha' | 'unknown'
  filename: string
  datePublished?: string | null
  size?: number | null
  sha512: string | null
  downloadable: boolean
  unavailableReason?: string
  current: boolean
}
type ItemVersionsResponse = {
  matched: boolean
  provider: PlatformProvider | null
  projectId: string | null
  currentVersionId: string | null
  currentVersion: string | null
  currentSha256: string
  versions: PlatformVersionOption[]
  providers: ProviderStatus
  warning?: string
}
type ChannelSummary = {
  channel: Channel
  activeReleaseId: string | null
  version: string | null
  name?: string | null
  neoForgeVersion?: string | null
  revision: number | null
  fileCount: number
  totalSize: number
  note: string
  updatedAt: string | null
  updatedBy: string | null
  updatedByName: string | null
  isCurrentDraft: boolean
  installedCount?: number
}
type ReleaseSummary = {
  id: string
  channel: Channel
  channels?: Channel[]
  version: string
  name?: string | null
  neoForgeVersion?: string | null
  revision: number
  note: string
  fileCount: number
  totalSize: number
  createdAt: string
  createdBy: string | null
  createdByName: string | null
  active: boolean
  promotedAt?: string | null
  promotedByName?: string | null
  installedCount?: number
}
type DiffChange = 'added' | 'removed' | 'changed'
type DiffEntry = {
  path: string
  kind: string
  change: DiffChange
  title?: string
  version?: string
  oldSha256?: string
  newSha256?: string
  oldSize?: number
  newSize?: number
  oldVersion?: string
  newVersion?: string
  oldTitle?: string
  newTitle?: string
}
type ReleaseDiff = {
  release: {
    id: string
    channel: Channel
    channels: Channel[]
    version: string
    name?: string | null
    neoForgeVersion?: string | null
    revision: number
    note: string
    fileCount: number
    totalSize: number
    createdAt: string
    createdByName: string | null
  }
  stable: {
    id: string
    version: string
    name?: string | null
    neoForgeVersion?: string | null
    revision: number
    createdAt: string
  } | null
  summary: { added: number; removed: number; changed: number; unchanged: number }
  entries: DiffEntry[]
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
  name?: string
  version: string
  neoForgeVersion?: string | null
  availableNeoForgeVersions?: string[]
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
type PendingUpload = { file: File; path: string; relativePath?: string }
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
const mode = ref<'publish' | 'import' | 'modrinth' | 'upload' | 'group' | 'version'>()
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
const folderInput = ref<HTMLInputElement>()
const localFile = ref<File>()
const filePath = ref('')
const pendingUploads = ref<PendingUpload[]>([])
const uploadPrefix = ref('')
const selectedVersions = ref<Record<string, string>>({})
const uploadProgress = ref<number | null>(null)
const uploadLoaded = ref<number | null>(null)
const uploadTotal = ref<number | null>(null)
const uploadSpeedBps = ref<number | null>(null)
const uploadStage = ref<'idle' | 'uploading' | 'processing'>('idle')
let activeUploadXhr: XMLHttpRequest | null = null
const publishChannel = ref<Channel>('stable')
const releaseNote = ref('')
const releaseFilter = ref<'all' | Channel>('all')
const confirmRollbackId = ref('')
const confirmPromoteId = ref('')
const confirmDeleteItemId = ref('')
const diffData = ref<ReleaseDiff | null>(null)
const diffLoading = ref(false)
const diffError = ref('')
let diffRequestSeq = 0
const pickerPlayerId = ref('')
const fallbackPlayers = ref<PlayerHit[]>([])
const savedVersion = ref('')
const packNameDraft = ref('')
const savedPackName = ref('')
const neoForgeDraft = ref(NEOFORGE_DEFAULT_VERSION)
const savedNeoForge = ref(NEOFORGE_DEFAULT_VERSION)
const brokenIcons = ref<Record<string, boolean>>({})
const activeFolder = ref('')
const uploadFolderPath = ref('')
const expandedFolders = ref<Set<string>>(new Set())
const treeEl = ref<HTMLElement>()
const versionTarget = ref<Item>()
const versionLoading = ref(false)
const versionData = ref<ItemVersionsResponse | null>(null)
const versionChoiceId = ref('')
const versionError = ref('')
const platformStatus = ref<PlatformStatus | null>(null)
const platformTriggering = ref(false)
let platformPollTimer: ReturnType<typeof setTimeout> | null = null
let unmounted = false

const mods = computed(() => draft.value?.items.filter(item => item.kind === 'mod') ?? [])
const files = computed(() => draft.value?.items.filter(item => item.kind !== 'mod') ?? [])
const groups = computed(() => draft.value?.optionalGroups ?? [])
const groupByMod = computed(() => new Map(groups.value.flatMap(group => group.modIds.map(id => [id, group] as const))))
const optionalCount = computed(() => mods.value.filter(item => groupByMod.value.has(item.id)).length)
const selectable = (item: Item) => item.kind === 'mod' && /\.jar$/i.test(item.path) && item.path.toLowerCase() !== 'mods/mediachat.jar'
const groupCandidates = computed(() => {
  const term = groupQuery.value.trim().toLocaleLowerCase('ru')
  return mods.value.filter(item =>
    selectable(item) &&
    `${item.title ?? ''} ${item.filename}`.toLocaleLowerCase('ru').includes(term)
  )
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
    return !term || `${item.title ?? ''} ${item.version ?? ''} ${item.path} ${item.filename} ${item.source}`.toLocaleLowerCase('ru').includes(term)
  })
  if (sort.value === 'name') rows.sort((a, b) => (a.title || a.filename).localeCompare(b.title || b.filename, 'ru', { numeric: true }))
  if (sort.value === 'recent') rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  if (sort.value === 'size') rows.sort((a, b) => b.size - a.size)
  return rows
})

const pageSize = 100
const pageCount = computed(() => Math.max(1, Math.ceil(visible.value.length / pageSize)))
const pageItems = computed(() => visible.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
const updates = computed(() => draft.value?.items.filter(item => item.updateAvailable).length ?? 0)
const neoForgeOptions = computed(() =>
  buildNeoForgeVersionOptions(savedNeoForge.value, draft.value?.availableNeoForgeVersions)
)
const packNameDirty = computed(() => packNameDraft.value.trim() !== savedPackName.value)
const neoForgeDirty = computed(() => {
  const next = neoForgeDraft.value.trim()
  return Boolean(next) && next !== savedNeoForge.value
})

function modDisplayName(item: Item) {
  return item.title || item.filename
}

function modMetaLine(item: Item) {
  const parts: string[] = []
  if (item.title) parts.push(item.filename)
  else parts.push(item.path)
  if (item.version) parts.push(item.version)
  return parts.join(' · ')
}

function safeIconSrc(raw?: string | null) {
  if (!raw) return ''
  if (raw.startsWith('/api/pack/admin/icons/')) return raw
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'https:' && parsed.hostname === 'cdn.modrinth.com') return parsed.href
  } catch {}
  return ''
}

function modIconUrl(item: Item) {
  const src = safeIconSrc(item.iconUrl)
  if (!src || brokenIcons.value[item.id + ':' + src]) return ''
  return src
}

function searchIconUrl(hit: SearchHit) {
  const src = safeIconSrc(hit.iconUrl)
  if (!src || brokenIcons.value['hit:' + hit.projectId + ':' + src]) return ''
  return src
}

function onModIconError(key: string) {
  brokenIcons.value[key] = true
}
const allFileRoots = computed(() => buildFolderTree(files.value, { sort: sort.value }))
const fileFolderTree = computed(() => buildFolderTree(visible.value, { sort: sort.value }))
const isFilteringFiles = computed(() => Boolean(query.value.trim()) || filter.value !== 'all')
const scopedFileRoots = computed(() => {
  if (!activeFolder.value) return fileFolderTree.value
  const found = findFolderNode(fileFolderTree.value, activeFolder.value)
  return found ? [found] : []
})
const fileTreeRows = computed(() =>
  flattenVisibleTree(scopedFileRoots.value, expandedFolders.value, {
    forceExpandAll: isFilteringFiles.value,
    baseDepth: activeFolder.value ? Math.max(0, activeFolder.value.split('/').length - 1) : 0,
  })
)
const folderBreadcrumbs = computed(() => {
  if (!activeFolder.value) return []
  const parts = activeFolder.value.split('/')
  return parts.map((name, index) => ({
    name,
    path: parts.slice(0, index + 1).join('/'),
  }))
})
const allTreeFolderPaths = computed(() => collectFolderPaths(fileFolderTree.value))
const pendingUploadRows = computed(() =>
  pendingUploads.value.map(entry => {
    const base = normalizePackPath(uploadPrefix.value)
    const rawPath = base && entry.relativePath
      ? normalizePackPath(`${base}/${entry.relativePath}`)
      : base && !entry.relativePath
        ? normalizePackPath(`${base}/${entry.file.name}`)
        : entry.path
    return {
      ...entry,
      resolvedPath: rawPath,
      check: validatePackPath(rawPath),
    }
  })
)
const pendingUploadTotalSize = computed(() => pendingUploads.value.reduce((sum, entry) => sum + entry.file.size, 0))
const selectedVersionOption = computed(() =>
  versionData.value?.versions.find(v => v.versionId === versionChoiceId.value) ?? null
)
const canApplySelectedVersion = computed(() => {
  const option = selectedVersionOption.value
  return Boolean(option && option.downloadable && !option.current)
})
const stableChannel = computed(() => draft.value?.channels?.stable ?? null)
const testChannel = computed(() => draft.value?.channels?.test ?? null)
const testActiveReleaseId = computed(() => testChannel.value?.activeReleaseId ?? null)
const stableActiveReleaseId = computed(() => stableChannel.value?.activeReleaseId ?? null)
const canPromoteTest = computed(() => Boolean(testActiveReleaseId.value && testActiveReleaseId.value !== stableActiveReleaseId.value))
const filteredReleases = computed(() =>
  (draft.value?.releases ?? []).filter(item => releaseFilter.value === 'all' || (item.channels?.length ? item.channels : [item.channel]).includes(releaseFilter.value as Channel))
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
  confirmPromoteId.value = ''
  confirmDeleteGroupId.value = ''
  dragging.value = false
  page.value = 0
})
watch([tab, testActiveReleaseId, stableActiveReleaseId], ([nextTab]) => {
  if (nextTab === 'history') {
    void refreshDiff()
  } else {
    diffRequestSeq++
    diffLoading.value = false
  }
}, { immediate: true })
watch([query, filter, sort, page], () => { confirmDeleteItemId.value = '' })
watch([query, filter, sort], () => {
  page.value = 0
})
watch(remoteQuery, () => { results.value = [] })
watch(allFileRoots, roots => {
  if (activeFolder.value && !findFolderNode(roots, activeFolder.value)) {
    activeFolder.value = ''
  }
  if (uploadFolderPath.value && !findFolderNode(roots, uploadFolderPath.value)) {
    uploadFolderPath.value = activeFolder.value
  }
}, { immediate: true })
watch(pageCount, n => {
  page.value = Math.min(page.value, n - 1)
})

const pluralFiles = (count: number) => {
  const mod100 = count % 100
  const mod10 = count % 10
  if (mod100 >= 11 && mod100 <= 14) return `${count} файлов`
  if (mod10 === 1) return `${count} файл`
  if (mod10 >= 2 && mod10 <= 4) return `${count} файла`
  return `${count} файлов`
}

const pluralPlayers = (count: number) => {
  const mod100 = count % 100
  const mod10 = count % 10
  if (mod100 >= 11 && mod100 <= 14) return `${count} игроков`
  if (mod10 === 1) return `${count} игрок`
  if (mod10 >= 2 && mod10 <= 4) return `${count} игрока`
  return `${count} игроков`
}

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
    if (
      response.status === 409 &&
      (route === '/api/pack/admin/optional-groups' ||
        route === '/api/pack/admin/loader' ||
        route === '/api/pack/admin/name' ||
        route.endsWith('/version'))
    ) {
      staleDraft.value = true
    }
    throw Error(typeof body.error === 'string' ? body.error : `Ошибка запроса (${response.status})`)
  }
  return body as T
}

function resetUploadState() {
  uploadProgress.value = null
  uploadLoaded.value = null
  uploadTotal.value = null
  uploadSpeedBps.value = null
  uploadStage.value = 'idle'
  activeUploadXhr = null
}

function abortUpload() {
  activeUploadXhr?.abort()
}

function upload<T>(
  route: string,
  payload: FormData | File,
  options: { method?: 'POST' | 'PUT'; headers?: Record<string, string>; totalBytes?: number; processingLabel?: string } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    activeUploadXhr = xhr
    const startedAt = performance.now()
    const totalHint = options.totalBytes ?? (payload instanceof File ? payload.size : 0)
    uploadStage.value = 'uploading'
    uploadLoaded.value = 0
    uploadTotal.value = totalHint > 0 ? totalHint : null
    uploadProgress.value = 0
    uploadSpeedBps.value = null

    xhr.open(options.method ?? 'POST', route)
    xhr.withCredentials = true
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) xhr.setRequestHeader(key, value)
    }
    xhr.upload.onloadstart = () => {
      uploadStage.value = 'uploading'
      uploadLoaded.value = 0
      if (totalHint > 0) uploadTotal.value = totalHint
      uploadProgress.value = 0
    }
    xhr.upload.onprogress = event => {
      const total = event.lengthComputable && event.total > 0 ? event.total : totalHint
      uploadLoaded.value = event.loaded
      uploadTotal.value = total > 0 ? total : null
      if (total > 0) {
        uploadProgress.value = Math.min(100, Math.floor((event.loaded / total) * 100))
      }
      const elapsedSec = (performance.now() - startedAt) / 1000
      if (elapsedSec > 0.25) {
        uploadSpeedBps.value = event.loaded / elapsedSec
      }
    }
    xhr.upload.onload = () => {
      uploadProgress.value = 100
      uploadStage.value = 'processing'
      if (uploadTotal.value !== null) uploadLoaded.value = uploadTotal.value
      if (options.processingLabel) status.value = options.processingLabel
    }
    xhr.onabort = () => {
      activeUploadXhr = null
      reject(Error('Загрузка отменена'))
    }
    xhr.onerror = () => {
      activeUploadXhr = null
      reject(Error('Не удалось передать файл'))
    }
    xhr.onload = () => {
      activeUploadXhr = null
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
    xhr.send(payload)
  })
}

async function load(options: { preserveVersion?: boolean; quiet?: boolean } = {}) {
  if (!options.quiet) loading.value = true
  error.value = ''
  try {
    const editedVersion = options.preserveVersion && draft.value && draft.value.version !== savedVersion.value
      ? draft.value.version
      : null
    const editedName = options.preserveVersion && packNameDraft.value.trim() !== savedPackName.value
      ? packNameDraft.value
      : null
    const editedNeoForge = options.preserveVersion && neoForgeDraft.value.trim() !== savedNeoForge.value
      ? neoForgeDraft.value
      : null
    const next = await request<Draft>('/api/pack/admin')
    savedVersion.value = next.version
    savedPackName.value = (next.name ?? '').trim()
    savedNeoForge.value = next.neoForgeVersion?.trim() || NEOFORGE_DEFAULT_VERSION
    if (editedVersion !== null) next.version = editedVersion
    packNameDraft.value = editedName !== null ? editedName : savedPackName.value
    neoForgeDraft.value = editedNeoForge !== null ? editedNeoForge : savedNeoForge.value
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

function stopPlatformPolling() {
  if (platformPollTimer !== null) {
    clearTimeout(platformPollTimer)
    platformPollTimer = null
  }
}

function schedulePlatformPoll() {
  stopPlatformPolling()
  if (unmounted) return
  platformPollTimer = setTimeout(() => {
    void refreshPlatformStatus(true)
  }, 2000)
}

async function refreshPlatformStatus(fromPoll = false) {
  const wasRunning = Boolean(platformStatus.value?.running)
  try {
    const next = await request<PlatformStatus>('/api/pack/admin/platform/status')
    if (unmounted) return
    platformStatus.value = next
    if (next.running) {
      schedulePlatformPoll()
    } else {
      stopPlatformPolling()
      if (wasRunning && fromPoll) {
        await load({ preserveVersion: true, quiet: true })
        notice.value = next.lastError
          ? `Распознавание завершено с ошибкой: ${next.lastError}`
          : `Распознавание завершено: совпадений ${next.lastMatched}, проверено ${next.lastVerified}, обновлений ${next.lastUpdated}`
      }
    }
  } catch {
    stopPlatformPolling()
  }
}

async function triggerPlatformEnrich() {
  if (platformTriggering.value || busy.value) return
  platformTriggering.value = true
  error.value = ''
  try {
    const next = await request<PlatformStatus>('/api/pack/admin/platform/enrich', {
      method: 'POST',
      body: '{}',
    })
    platformStatus.value = next
    if (next.running) {
      schedulePlatformPoll()
    } else {
      void refreshPlatformStatus(true)
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Не удалось запустить распознавание'
  } finally {
    platformTriggering.value = false
  }
}

function closeDialog() {
  dialog.value?.close()
  mode.value = undefined
  localFile.value = archive.value = undefined
  pendingUploads.value = []
  uploadPrefix.value = ''
  versionTarget.value = undefined
  versionData.value = null
  versionChoiceId.value = ''
  versionError.value = ''
  versionLoading.value = false
  replace.value = false
  error.value = ''
}

function acceptDraft(next: Draft) {
  const edited = draft.value?.version !== savedVersion.value
  const version = draft.value?.version
  const editedName = packNameDraft.value.trim() !== savedPackName.value
  const editedLoader = neoForgeDraft.value.trim() !== savedNeoForge.value
  savedVersion.value = next.version
  savedPackName.value = (next.name ?? '').trim()
  savedNeoForge.value = next.neoForgeVersion?.trim() || NEOFORGE_DEFAULT_VERSION
  if (edited && version !== undefined) next.version = version
  if (!editedName) packNameDraft.value = savedPackName.value
  if (!editedLoader) neoForgeDraft.value = savedNeoForge.value
  draft.value = next
}

function toggleFolder(folderPath: string) {
  uploadFolderPath.value = folderPath
  const next = new Set(expandedFolders.value)
  if (next.has(folderPath)) next.delete(folderPath)
  else next.add(folderPath)
  expandedFolders.value = next
}

function expandAllFolders() {
  expandedFolders.value = new Set(allTreeFolderPaths.value)
}

function collapseAllFolders() {
  expandedFolders.value = new Set()
}

function openFolder(folderPath: string) {
  activeFolder.value = folderPath
  uploadFolderPath.value = folderPath
  if (folderPath) {
    const next = new Set(expandedFolders.value)
    const parts = folderPath.split('/')
    for (let i = 1; i <= parts.length; i++) next.add(parts.slice(0, i).join('/'))
    expandedFolders.value = next
  }
}

function focusTreeTarget(target?: HTMLElement | null) {
  target?.focus()
}

function onTreeKeydown(event: KeyboardEvent, row: PackTreeRow<Item>) {
  const container = treeEl.value
  if (!container) return
  if (row.type === 'file' && event.target !== event.currentTarget) return
  const key = event.key
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') {
    return
  }

  const focusables = Array.from(container.querySelectorAll<HTMLElement>('[data-tree-row]'))
  const current = event.currentTarget as HTMLElement
  const index = focusables.indexOf(current)
  if (index === -1) return

  if (key === 'ArrowDown') {
    event.preventDefault()
    focusTreeTarget(focusables[Math.min(focusables.length - 1, index + 1)])
    return
  }
  if (key === 'ArrowUp') {
    event.preventDefault()
    focusTreeTarget(focusables[Math.max(0, index - 1)])
    return
  }
  if (key === 'Home') {
    event.preventDefault()
    focusTreeTarget(focusables[0])
    return
  }
  if (key === 'End') {
    event.preventDefault()
    focusTreeTarget(focusables[focusables.length - 1])
    return
  }
  if (row.type === 'folder' && key === 'ArrowRight') {
    event.preventDefault()
    if (!isFilteringFiles.value && !row.expanded) {
      toggleFolder(row.node.path)
    } else {
      focusTreeTarget(focusables[index + 1])
    }
    return
  }
  if (key === 'ArrowLeft') {
    event.preventDefault()
    if (row.type === 'folder' && row.expanded && !isFilteringFiles.value) {
      toggleFolder(row.node.path)
      return
    }
    const parentPath = row.type === 'folder' ? parentFolderOf(row.node.path) : row.folderPath
    if (!parentPath) return
    const parentEl = focusables.find(el => el.dataset.treeFolderPath === parentPath)
    focusTreeTarget(parentEl)
  }
}

async function savePackName() {
  if (!draft.value) return
  const nextName = packNameDraft.value.trim()
  if (nextName.length > 80) {
    error.value = 'Название сборки не должно превышать 80 символов'
    return
  }
  const next = await action('Сохранение названия сборки…', () =>
    request<Draft>('/api/pack/admin/name', {
      method: 'POST',
      body: JSON.stringify({ revision: draft.value?.revision, name: nextName }),
    })
  )
  if (!next) return
  savedPackName.value = (next.name ?? '').trim()
  packNameDraft.value = savedPackName.value
  acceptDraft(next)
  notice.value = savedPackName.value ? `Название сборки: ${savedPackName.value}` : 'Название сборки очищено'
}

async function saveNeoForge() {
  if (!draft.value) return
  const nextVersion = neoForgeDraft.value.trim()
  if (!nextVersion || !/^[0-9A-Za-z._+-]{1,64}$/.test(nextVersion)) {
    error.value = 'Укажите корректную версию NeoForge, например 21.1.268'
    return
  }
  const next = await action('Сохранение версии NeoForge…', () =>
    request<Draft>('/api/pack/admin/loader', {
      method: 'POST',
      body: JSON.stringify({ revision: draft.value?.revision, neoForgeVersion: nextVersion }),
    })
  )
  if (!next) return
  savedNeoForge.value = next.neoForgeVersion?.trim() || nextVersion
  neoForgeDraft.value = savedNeoForge.value
  acceptDraft(next)
  notice.value = `Рекомендуемая версия NeoForge: ${savedNeoForge.value}`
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

const MAX_ARCHIVE_BYTES = 2 * 1024 ** 3

function chooseArchive(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file && file.size > MAX_ARCHIVE_BYTES) {
    archive.value = undefined
    error.value = 'Архив превышает лимит 2 ГиБ'
    return
  }
  error.value = ''
  archive.value = file
}

async function importArchive() {
  if (!archive.value) return
  const file = archive.value
  if (file.size > MAX_ARCHIVE_BYTES) {
    error.value = 'Архив превышает лимит 2 ГиБ'
    return
  }
  const importMode = replace.value ? 'replace' : 'merge'
  const route = `/api/pack/admin/import?mode=${importMode}`
  const next = await action('Передача архива…', () =>
    upload<Draft & { imported?: number }>(route, file, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      totalBytes: file.size,
      processingLabel: 'Распаковка и проверка архива на сервере…',
    })
  )
  resetUploadState()
  if (next) {
    acceptDraft(next)
    closeDialog()
    query.value = ''
    filter.value = 'all'
    openFolder('')
    page.value = 0
    if (!mods.value.length && files.value.length) tab.value = 'files'
    notice.value = typeof next.imported === 'number'
      ? `Импортировано файлов: ${next.imported}`
      : 'Архив импортирован'
    void refreshPlatformStatus()
  }
}

function collectPendingUploads(fileList: Array<{ file: File; relativePath?: string }>): PendingUpload[] {
  return fileList.map(({ file, relativePath }) => ({
    file,
    relativePath,
    path: detectTargetPath(
      { name: file.name, relativePath: relativePath || (file as File & { webkitRelativePath?: string }).webkitRelativePath },
      { currentFolder: tab.value === 'files' ? uploadFolderPath.value : '', filter: filter.value },
    ),
  }))
}

async function readDroppedEntries(dataTransfer: DataTransfer): Promise<Array<{ file: File; relativePath?: string }>> {
  const items = Array.from(dataTransfer.items ?? [])
  const withEntries = items
    .map(item => (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.())
    .filter((entry): entry is FileSystemEntry => Boolean(entry))
  if (!withEntries.length) {
    return Array.from(dataTransfer.files).map(file => ({
      file,
      relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || undefined,
    }))
  }
  const out: Array<{ file: File; relativePath?: string }> = []
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      await new Promise<void>(resolve => {
        (entry as FileSystemFileEntry).file(
          file => {
            const rel = prefix ? `${prefix}/${file.name}` : file.name
            out.push({ file, relativePath: prefix ? rel : undefined })
            resolve()
          },
          () => resolve(),
        )
      })
      return
    }
    if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>(resolve => {
          reader.readEntries(entries => resolve(entries), () => resolve([]))
        })
        if (!batch.length) break
        for (const child of batch) await walk(child, nextPrefix)
      }
    }
  }
  for (const entry of withEntries) await walk(entry, '')
  return out
}

function uploadLocal(event: Event) {
  const input = event.target as HTMLInputElement
  const picked = Array.from(input.files ?? [])
  input.value = ''
  if (picked.length === 1) {
    previewFile(picked[0]!)
  } else if (picked.length > 1) {
    previewBatch(picked.map(file => ({
      file,
      relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || undefined,
    })))
  }
}

function uploadFolder(event: Event) {
  const input = event.target as HTMLInputElement
  const picked = Array.from(input.files ?? [])
  input.value = ''
  if (!picked.length) return
  previewBatch(picked.map(file => ({
    file,
    relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || undefined,
  })))
}

async function dropFile(event: DragEvent) {
  dragging.value = false
  if (busy.value || !event.dataTransfer) return
  const entries = await readDroppedEntries(event.dataTransfer)
  if (!entries.length) return
  if (entries.length === 1 && !entries[0]!.relativePath) {
    previewFile(entries[0]!.file)
  } else {
    previewBatch(entries)
  }
}

function previewFile(file: File) {
  localFile.value = file
  pendingUploads.value = []
  uploadPrefix.value = ''
  filePath.value = detectTargetPath(file, {
    currentFolder: tab.value === 'files' ? uploadFolderPath.value : '',
    filter: filter.value,
  })
  void openDialog('upload')
}

function previewBatch(entries: Array<{ file: File; relativePath?: string }>) {
  localFile.value = undefined
  uploadPrefix.value = ''
  pendingUploads.value = collectPendingUploads(entries)
  void openDialog('upload')
}

async function addLocal() {
  if (pendingUploads.value.length > 0) {
    const rows = pendingUploadRows.value
    const invalid = rows.find(row => !row.check.valid)
    if (invalid) {
      error.value = `${invalid.resolvedPath}: ${invalid.check.reason || 'недопустимый путь'}`
      return
    }
    let lastDraft: Draft | null = null
    let uploadedCount = 0
    const result = await action('Загрузка файлов…', async () => {
      for (const row of rows) {
        uploadedCount++
        status.value = `Загрузка ${uploadedCount} из ${rows.length}: ${row.file.name}`
        const form = new FormData()
        form.append('file', row.file)
        form.append('path', row.check.path)
        const next = await upload<Draft>('/api/pack/admin/item', form, { totalBytes: row.file.size })
        lastDraft = next
        acceptDraft(next)
      }
      return lastDraft
    })
    resetUploadState()
    if (result) {
      closeDialog()
      query.value = ''
      filter.value = 'all'
      page.value = 0
      notice.value = `Загружено файлов: ${rows.length}`
      void refreshPlatformStatus()
    }
    return
  }

  if (!localFile.value) return
  const check = validatePackPath(filePath.value)
  if (!check.valid) {
    error.value = check.reason || 'Путь должен указывать на допустимую папку сборки'
    return
  }
  const clean = check.path
  const parts = clean.split('/')
  const form = new FormData()
  form.append('file', localFile.value)
  form.append('path', clean)
  const next = await action('Загрузка файла…', () =>
    upload<Draft>('/api/pack/admin/item', form, { totalBytes: localFile.value?.size })
  )
  resetUploadState()
  if (next) {
    acceptDraft(next)
    closeDialog()
    tab.value = parts[0] === 'mods' ? 'mods' : 'files'
    query.value = ''
    filter.value = 'all'
    page.value = 0
    notice.value = 'Файл добавлен'
    if (parts[0] === 'mods') void refreshPlatformStatus()
  }
}

async function openVersionDialog(item: Item) {
  versionTarget.value = item
  versionData.value = null
  versionChoiceId.value = ''
  versionError.value = ''
  await openDialog('version')
  await loadItemVersions(item)
}

async function loadItemVersions(item: Item) {
  versionLoading.value = true
  versionError.value = ''
  try {
    const data = await request<ItemVersionsResponse>('/api/pack/admin/item/' + encodeURIComponent(item.id) + '/versions')
    if (mode.value !== 'version' || versionTarget.value?.id !== item.id) return
    versionData.value = data
    const initial =
      data.versions.find(v => v.current) ??
      data.versions.find(v => v.downloadable) ??
      data.versions[0]
    versionChoiceId.value = initial?.versionId ?? ''
    if (!data.matched) {
      versionError.value = 'Мод не привязан к Modrinth или CurseForge. Сначала запустите распознавание.'
    } else if (data.warning) {
      versionError.value = data.warning
    } else if (!data.versions.length) {
      versionError.value = 'Совместимые версии для NeoForge 1.21.1 не найдены'
    }
  } catch (e) {
    if (mode.value === 'version' && versionTarget.value?.id === item.id) {
      versionError.value = e instanceof Error ? e.message : 'Не удалось загрузить список версий'
    }
  } finally {
    versionLoading.value = false
  }
}

async function applyExactVersion() {
  const item = versionTarget.value
  const data = versionData.value
  const option = selectedVersionOption.value
  if (!item || !data || !option || !draft.value) {
    versionError.value = 'Выберите версию мода'
    return
  }
  if (!option.downloadable || option.current) {
    versionError.value = option.unavailableReason || 'Выбрана недоступная или текущая версия'
    return
  }
  const payload: Record<string, unknown> = {
    provider: option.provider,
    versionId: option.versionId,
    expectedSha256: data.currentSha256 || item.sha256,
    expectedRevision: draft.value.revision,
  }
  if (option.sha512) payload.sha512 = option.sha512

  const next = await action(`Применение версии ${option.version}…`, () =>
    request<Draft & { previous?: Item }>('/api/pack/admin/item/' + encodeURIComponent(item.id) + '/version', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  )
  if (next) {
    acceptDraft(next)
    closeDialog()
    notice.value = `Версия ${option.version} применена для ${item.filename}`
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
        title: hit.title,
        version: version.version,
        iconUrl: hit.iconUrl,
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
  const nextName = packNameDraft.value.trim()
  const next = await action(`Публикация в ${channel}…`, () =>
    request<Draft>('/api/pack/admin/publish', {
      method: 'POST',
      body: JSON.stringify({ version, name: nextName, channel, note: releaseNote.value.trim() }),
    })
  )
  if (next) {
    savedVersion.value = next.version
    savedPackName.value = (next.name ?? '').trim()
    packNameDraft.value = savedPackName.value
    draft.value = next
    releaseNote.value = ''
    closeDialog()
    confirmRollbackId.value = ''
    notice.value = `Сборка ${nextName ? nextName + ' ' : ''}${version} опубликована в ${channel}`
  }
}

async function refreshDiff() {
  const releaseId = testActiveReleaseId.value
  const seq = ++diffRequestSeq
  if (!releaseId) {
    diffData.value = null
    diffError.value = ''
    diffLoading.value = false
    return
  }
  diffLoading.value = true
  diffError.value = ''
  diffData.value = null
  try {
    const data = await request<ReleaseDiff>('/api/pack/admin/releases/' + encodeURIComponent(releaseId) + '/diff')
    if (seq !== diffRequestSeq || testActiveReleaseId.value !== releaseId) return
    diffData.value = data
  } catch (e) {
    if (seq !== diffRequestSeq) return
    diffData.value = null
    diffError.value = e instanceof Error ? e.message : 'Не удалось сравнить релизы'
  } finally {
    if (seq === diffRequestSeq) diffLoading.value = false
  }
}

function rollbackChannelsFor(release: ReleaseSummary): Channel[] {
  const channels = release.channels?.length ? release.channels : [release.channel]
  return channels.filter(channel => (channel === 'stable' ? stableActiveReleaseId.value : testActiveReleaseId.value) !== release.id)
}

async function promoteTest(releaseId: string) {
  if (!releaseId) return
  const release = draft.value?.releases?.find(item => item.id === releaseId)
  const next = await action(`Продвижение ${release?.version ?? 'релиза'} в stable…`, () =>
    request<Draft>('/api/pack/admin/promote', {
      method: 'POST',
      body: JSON.stringify({ releaseId }),
    })
  )
  confirmPromoteId.value = ''
  if (next) {
    acceptDraft(next)
    notice.value = release?.version
      ? `Релиз ${release.version} продвинут в stable без изменений`
      : 'Релиз продвинут в stable без изменений'
  }
}

async function rollback(release: ReleaseSummary, channel: Channel) {
  const next = await action(`Откат ${channel} на ${release.version}…`, () =>
    request<Draft>('/api/pack/admin/rollback', {
      method: 'POST',
      body: JSON.stringify({ channel, releaseId: release.id }),
    })
  )
  confirmRollbackId.value = ''
  if (next) {
    acceptDraft(next)
    notice.value = `Канал ${channel} переключен на ${release.version}`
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

onMounted(() => {
  void load().then(() => {
    if (!unmounted && draft.value) void refreshPlatformStatus()
  })
})
onBeforeUnmount(() => {
  unmounted = true
  stopPlatformPolling()
})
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
            <h2>{{ savedPackName || 'Сборка игры' }}</h2>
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
      <input
        ref="fileInput"
        type="file"
        hidden
        :multiple="tab === 'files'"
        :accept="tab === 'mods' ? '.jar' : '.toml,.json,.json5,.cfg,.conf,.ini,.properties,.yml,.yaml,.txt,.snbt,.js,.ts,.zip,.mcmeta,.png,.ogg,.wav,.lang'"
        @change="uploadLocal"
      >
      <input ref="folderInput" type="file" hidden webkitdirectory multiple @change="uploadFolder">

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
          <span v-if="!settingsOpen">{{ savedPackName ? savedPackName + ' · ' : '' }}1.21.1 · NeoForge {{ savedNeoForge }} · {{ publishChannel }}</span>
          <ChevronDown :size="16" aria-hidden="true" />
        </button>
        <div v-show="settingsOpen" class="pack-settings-grid">
          <label class="pack-loader-field">
            <span>Название сборки</span>
            <div class="pack-loader-control">
              <input
                v-model="packNameDraft"
                class="pack-note-input"
                maxlength="80"
                aria-label="Название сборки"
                placeholder="MediaChat Pack"
                :disabled="busy || staleDraft"
                @keydown.enter.prevent="savePackName"
              >
              <button
                v-if="packNameDirty"
                type="button"
                class="pack-button small"
                :disabled="busy || staleDraft"
                @click="savePackName"
              >
                Сохранить
              </button>
            </div>
          </label>
          <div><span>Minecraft</span><strong>1.21.1</strong></div>
          <label class="pack-loader-field">
            <span>NeoForge</span>
            <div class="pack-loader-control">
              <input
                v-model.trim="neoForgeDraft"
                list="pack-neoforge-versions"
                class="pack-note-input"
                aria-label="Версия NeoForge"
                placeholder="21.1.268"
                :disabled="busy || staleDraft"
                @keydown.enter.prevent="saveNeoForge"
              >
              <button
                v-if="neoForgeDirty"
                type="button"
                class="pack-button small"
                :disabled="busy || staleDraft"
                @click="saveNeoForge"
              >
                Сохранить
              </button>
            </div>
            <datalist id="pack-neoforge-versions">
              <option v-for="ver in neoForgeOptions" :key="ver" :value="ver" />
            </datalist>
          </label>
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
            <span v-if="ch.name" class="pack-channel-name">{{ ch.name }}</span>
            <p v-if="ch.note" class="pack-channel-note">{{ ch.note }}</p>
            <div v-if="ch.version" class="pack-channel-meta">
              <span>{{ ch.fileCount }} файлов · {{ bytes(ch.totalSize) }}<template v-if="ch.neoForgeVersion"> · NeoForge {{ ch.neoForgeVersion }}</template></span>
              <span>Ревизия {{ ch.revision }} · {{ formatDate(ch.updatedAt) }}</span>
              <span v-if="ch.updatedByName">{{ ch.updatedByName }}</span>
              <span>Установили: {{ ch.installedCount ?? 0 }} {{ pluralPlayers(ch.installedCount ?? 0) }}</span>
            </div>
            <div class="pack-actions pack-channel-actions">
              <button
                type="button"
                class="pack-button quiet small"
                :disabled="publishChannel === ch.channel"
                @click="publishChannel = ch.channel"
              >
                {{ publishChannel === ch.channel ? 'Выбран' : 'Выбрать' }}
              </button>
              <template v-if="ch.channel === 'test' && ch.activeReleaseId && ch.activeReleaseId !== stableActiveReleaseId">
                <template v-if="confirmPromoteId === ch.activeReleaseId">
                  <button type="button" class="pack-button small publish" :disabled="busy" @click="promoteTest(ch.activeReleaseId)">
                    Подтвердить
                  </button>
                  <button type="button" class="pack-button quiet small" :disabled="busy" @click="confirmPromoteId = ''">
                    Отмена
                  </button>
                </template>
                <button v-else type="button" class="pack-button small" :disabled="busy" @click="confirmPromoteId = ch.activeReleaseId">
                  <Send :size="13" aria-hidden="true" /> Продвинуть в stable
                </button>
              </template>
            </div>
            <p v-if="ch.channel === 'test' && ch.activeReleaseId && confirmPromoteId === ch.activeReleaseId" class="pack-promote-note">
              В stable перейдет этот же неизменяемый релиз test. Откат stable останется доступен в истории.
            </p>
          </article>
        </div>

        <section v-if="testActiveReleaseId" class="pack-diff" aria-label="Отличия test от stable">
          <div class="pack-section-title">
            <div class="pack-inline-title">
              <GitBranch :size="15" aria-hidden="true" />
              <h3>Отличия test от stable</h3>
              <span v-if="diffData">+{{ diffData.summary.added }} / −{{ diffData.summary.removed }} / ~{{ diffData.summary.changed }}</span>
            </div>
            <button type="button" class="pack-button quiet small" :disabled="diffLoading" @click="refreshDiff()">
              <RefreshCw :size="13" :class="{ 'pack-spin': diffLoading }" aria-hidden="true" /> Обновить
            </button>
          </div>
          <div v-if="diffLoading && !diffData" class="pack-dialog-status" role="status">
            <LoaderCircle :size="15" class="pack-spin" aria-hidden="true" />
            <span>Сравнение с stable…</span>
          </div>
          <p v-else-if="diffError" class="pack-warn-note">{{ diffError }}</p>
          <template v-else-if="diffData">
            <p v-if="!diffData.stable" class="pack-dialog-status">stable еще не опубликован: показаны все файлы test.</p>
            <div v-if="!diffData.entries.length" class="pack-empty compact">Файлы test совпадают с stable</div>
            <template v-else>
              <div class="pack-diff-summary">
                <span class="pack-tracking-badge ok">Добавлено {{ diffData.summary.added }}</span>
                <span class="pack-tracking-badge danger">Удалено {{ diffData.summary.removed }}</span>
                <span class="pack-tracking-badge warn">Изменено {{ diffData.summary.changed }}</span>
                <span class="pack-tracking-badge muted">Без изменений {{ diffData.summary.unchanged }}</span>
              </div>
              <div class="pack-diff-list">
                <article v-for="entry in diffData.entries" :key="entry.change + ':' + entry.path" class="pack-diff-row" :class="entry.change">
                  <span class="pack-diff-change">
                    {{ entry.change === 'added' ? 'Добавлен' : entry.change === 'removed' ? 'Удалён' : 'Изменён' }}
                  </span>
                  <div class="pack-diff-main">
                    <strong :title="entry.path">{{ entry.title || entry.newTitle || entry.oldTitle || entry.path.split('/').pop() || entry.path }}</strong>
                    <code :title="entry.path">{{ entry.path }}</code>
                    <span class="pack-diff-meta">
                      <template v-if="entry.change === 'changed'">
                        {{ entry.oldVersion || (entry.oldSha256 ? entry.oldSha256.slice(0, 8) : '—') }} → {{ entry.newVersion || (entry.newSha256 ? entry.newSha256.slice(0, 8) : '—') }}
                        <template v-if="entry.oldSize !== undefined && entry.newSize !== undefined"> · {{ bytes(entry.oldSize) }} → {{ bytes(entry.newSize) }}</template>
                      </template>
                      <template v-else-if="entry.change === 'added'">
                        {{ entry.version || (entry.newSha256 ? entry.newSha256.slice(0, 8) : '—') }}<template v-if="entry.newSize !== undefined"> · {{ bytes(entry.newSize) }}</template>
                      </template>
                      <template v-else>
                        {{ entry.version || (entry.oldSha256 ? entry.oldSha256.slice(0, 8) : '—') }}<template v-if="entry.oldSize !== undefined"> · {{ bytes(entry.oldSize) }}</template>
                      </template>
                    </span>
                  </div>
                </article>
              </div>
            </template>
          </template>
        </section>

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
                    <span v-for="channel in (rel.channels?.length ? rel.channels : [rel.channel])" :key="channel" class="pack-channel-badge" :class="channel">{{ channel }}</span>
                    <strong v-if="rel.name">{{ rel.name }}</strong>
                    <strong>{{ rel.version }}</strong>
                    <span v-if="rel.active" class="pack-active-pill">Активен</span>
                  </div>
                  <div class="pack-release-meta">
                    <span>{{ rel.fileCount }} файлов · {{ bytes(rel.totalSize) }}<template v-if="rel.neoForgeVersion"> · NeoForge {{ rel.neoForgeVersion }}</template></span>
                    <span>{{ formatDate(rel.createdAt) }}</span>
                    <span v-if="rel.createdByName">{{ rel.createdByName }}</span>
                    <span>Установили: {{ rel.installedCount ?? 0 }} {{ pluralPlayers(rel.installedCount ?? 0) }}</span>
                    <span v-if="rel.promotedAt">Продвинут в stable {{ formatDate(rel.promotedAt) }}<template v-if="rel.promotedByName"> · {{ rel.promotedByName }}</template></span>
                  </div>
                  <p v-if="rel.note" class="pack-release-note">{{ rel.note }}</p>
                </div>
                <div v-if="rollbackChannelsFor(rel).length" class="pack-release-actions">
                  <template v-for="channel in rollbackChannelsFor(rel)" :key="rel.id + ':' + channel">
                    <template v-if="confirmRollbackId === rel.id + ':' + channel">
                      <button type="button" class="pack-button small publish" :disabled="busy" @click="rollback(rel, channel)">
                        Подтвердить
                      </button>
                      <button type="button" class="pack-button quiet small" :disabled="busy" @click="confirmRollbackId = ''">
                        Отмена
                      </button>
                    </template>
                    <button v-else type="button" class="pack-button quiet small" :disabled="busy" @click="confirmRollbackId = rel.id + ':' + channel">
                      <RotateCcw :size="13" aria-hidden="true" />
                      Откатить {{ channel }}
                    </button>
                  </template>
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
            <span class="pack-file-icon pack-file-icon-sm">
              <img
                v-if="modIconUrl(item)"
                :src="modIconUrl(item)"
                alt=""
                class="pack-mod-icon"
                loading="lazy"
                decoding="async"
                referrerpolicy="no-referrer"
                @error="onModIconError(item.id + ':' + safeIconSrc(item.iconUrl))"
              >
              <Layers3 v-else :size="14" aria-hidden="true" />
            </span>
            <span>{{ modDisplayName(item) }}</span>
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
            <p v-else>Папки config, defaultconfigs, kubejs, tacz, resourcepacks и shaderpacks</p>
          </div>
          <div v-if="tab === 'mods'" class="pack-actions">
            <button
              type="button"
              class="pack-button quiet small"
              :disabled="busy || platformTriggering || Boolean(platformStatus?.running) || !mods.length"
              title="Запустить фоновое распознавание модов через Modrinth и CurseForge"
              @click="triggerPlatformEnrich"
            >
              <LoaderCircle v-if="platformStatus?.running || platformTriggering" :size="14" class="pack-spin" aria-hidden="true" />
              <RefreshCw v-else :size="14" aria-hidden="true" />
              {{ platformStatus?.running ? 'Распознавание…' : 'Распознать' }}
            </button>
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
          <div v-else class="pack-actions">
            <button type="button" class="pack-button small" :disabled="busy" title="Загрузить папку с сохранением путей" @click="folderInput?.click()">
              <FolderUp :size="14" aria-hidden="true" /> Загрузить папку
            </button>
          </div>
        </header>

        <div v-if="tab === 'mods' && platformStatus && (platformStatus.running || platformStatus.lastRunAt || platformStatus.lastError || !platformStatus.providers.curseforge.configured)" class="pack-platform-bar" :class="{ running: platformStatus.running, error: !platformStatus.running && Boolean(platformStatus.lastError) }" role="status">
          <div class="pack-platform-bar-main">
            <LoaderCircle v-if="platformStatus.running" :size="14" class="pack-spin" aria-hidden="true" />
            <strong v-if="platformStatus.running">
              Распознавание модов<template v-if="platformStatus.queuedCount"> (в очереди {{ platformStatus.queuedCount }})</template>…
            </strong>
            <span v-else-if="platformStatus.lastError">
              Ошибка распознавания: {{ platformStatus.lastError }}
            </span>
            <span v-else-if="platformStatus.lastRunAt">
              Последняя проверка {{ formatDate(platformStatus.lastRunAt) }}: проверено {{ platformStatus.lastVerified }} из {{ platformStatus.lastChecked }}, совпадений {{ platformStatus.lastMatched }}, обновлений {{ platformStatus.lastUpdated }}
            </span>
            <span v-else>
              Modrinth подключен
            </span>
          </div>
          <span v-if="!platformStatus.providers.curseforge.configured" class="pack-platform-note">
            CurseForge: ключ API не настроен
          </span>
        </div>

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

        <div v-if="tab === 'files' && allFileRoots.length" class="pack-folder-nav" aria-label="Навигация по папкам">
          <div class="pack-folder-pills">
            <button
              type="button"
              class="pack-folder-pill"
              :class="{ active: !activeFolder }"
              @click="openFolder('')"
            >
              Все папки <span>{{ files.length }}</span>
            </button>
            <button
              v-for="root in allFileRoots"
              :key="root.path"
              type="button"
              class="pack-folder-pill"
              :class="{ active: activeFolder === root.path || activeFolder.startsWith(root.path + '/') }"
              @click="openFolder(root.path)"
            >
              <Folder :size="13" aria-hidden="true" />
              {{ root.name }} <span>{{ root.fileCount }}</span>
            </button>
          </div>
          <div v-if="!isFilteringFiles" class="pack-folder-nav-actions">
            <button type="button" class="pack-button quiet small" @click="expandAllFolders">Развернуть все</button>
            <button type="button" class="pack-button quiet small" @click="collapseAllFolders">Свернуть все</button>
          </div>
        </div>

        <nav v-if="tab === 'files' && folderBreadcrumbs.length" class="pack-breadcrumbs" aria-label="Текущий путь">
          <button type="button" @click="openFolder('')">Сборка</button>
          <template v-for="crumb in folderBreadcrumbs" :key="crumb.path">
            <ChevronRight :size="13" aria-hidden="true" />
            <button type="button" :aria-current="crumb.path === activeFolder ? 'location' : undefined" @click="openFolder(crumb.path)">
              {{ crumb.name }}
            </button>
          </template>
        </nav>

        <button
          type="button" class="pack-drop" :class="{ dragging }" :disabled="busy" aria-label="Добавить файл"
          @click="fileInput?.click()" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="dropFile"
        >
          <FilePlus2 :size="19" aria-hidden="true" />
          <span v-if="tab === 'mods'"><strong>Добавить файл</strong> или перетащить JAR сюда</span>
          <span v-else><strong>Добавить файл</strong> или перетащить файлы и папки{{ uploadFolderPath ? ' в ' + uploadFolderPath + '/' : '' }}</span>
        </button>

        <div v-if="tab === 'mods'" class="pack-list-head mods">
          <span>Файл и путь</span>
          <span>Распознавание и хеш</span>
          <span>Размер</span>
          <span>Установка</span>
          <span>Действия</span>
        </div>

        <template v-if="tab === 'files'">
          <div v-if="!fileTreeRows.length" class="pack-empty">
            <FolderOpen :size="18" aria-hidden="true" />
            <span>{{ query || filter !== 'all' ? 'Ничего не найдено' : 'В сборке пока нет файлов' }}</span>
          </div>

          <div v-else ref="treeEl" class="pack-tree" role="group" aria-label="Дерево файлов сборки">
            <div class="pack-tree-head" aria-hidden="true">
              <span>Файл и путь</span>
              <span>Источник и хеш</span>
              <span class="pack-size-head">Размер</span>
              <span class="pack-actions-head">Действия</span>
            </div>

            <template v-for="row in fileTreeRows" :key="row.key">
              <button
                v-if="row.type === 'folder'"
                type="button"
                class="pack-folder-row"
                :class="{ 'is-root': row.depth === 0, 'is-expanded': row.expanded || isFilteringFiles, 'is-filter-locked': isFilteringFiles }"
                :style="{ '--tree-depth': row.depth }"
                data-tree-row
                :data-tree-folder-path="row.node.path"
                :data-depth="row.depth"
                :aria-expanded="isFilteringFiles ? true : row.expanded"
                :aria-disabled="isFilteringFiles || undefined"
                :aria-label="(row.expanded || isFilteringFiles ? 'Папка открыта: ' : 'Развернуть папку ') + row.node.path + ', ' + pluralFiles(row.node.fileCount) + ', ' + bytes(row.node.totalSize)"
                @click="!isFilteringFiles && toggleFolder(row.node.path)"
                @keydown="onTreeKeydown($event, row)"
              >
                <div class="pack-folder-main">
                  <span v-if="row.depth > 0" class="pack-tree-guides" aria-hidden="true">
                    <span v-for="(cont, gi) in row.guides" :key="gi" class="pack-tree-guide" :class="{ continue: cont }" />
                    <span class="pack-tree-branch" :class="{ last: row.isLast }" />
                  </span>
                  <span class="pack-folder-chevron" aria-hidden="true">
                    <ChevronDown v-if="row.expanded || isFilteringFiles" :size="14" />
                    <ChevronRight v-else :size="14" />
                  </span>
                  <span class="pack-folder-icon" aria-hidden="true">
                    <FolderOpen v-if="row.expanded || isFilteringFiles" :size="15" />
                    <Folder v-else :size="15" />
                  </span>
                  <strong class="pack-folder-name" :title="row.node.path">{{ row.node.name }}/</strong>
                  <span class="pack-folder-meta">{{ pluralFiles(row.node.fileCount) }}</span>
                </div>
                <span class="pack-size">{{ bytes(row.node.totalSize) }}</span>
                <span class="pack-folder-spacer" aria-hidden="true" />
              </button>

              <article
                v-else
                class="pack-tree-file"
                :style="{ '--tree-depth': row.depth }"
                data-tree-row
                :data-depth="row.depth"
                tabindex="-1"
                @keydown="onTreeKeydown($event, row)"
              >
                <div class="pack-file-name">
                  <span v-if="row.depth > 0" class="pack-tree-guides" aria-hidden="true">
                    <span v-for="(cont, gi) in row.guides" :key="gi" class="pack-tree-guide" :class="{ continue: cont }" />
                    <span class="pack-tree-branch" :class="{ last: row.isLast }" />
                  </span>
                  <span class="pack-tree-file-icon" aria-hidden="true">
                    <FileText v-if="row.item.kind === 'config'" :size="15" />
                    <Layers3 v-else :size="15" />
                  </span>
                  <div class="pack-file-text">
                    <strong :title="row.item.path">{{ row.item.filename }}</strong>
                    <code :title="row.item.path">{{ row.item.path }}</code>
                  </div>
                </div>
                <div class="pack-source">
                  <a v-if="row.item.modrinthUrl || row.item.sourceUrl" :href="row.item.modrinthUrl || row.item.sourceUrl" target="_blank" rel="noopener noreferrer">
                    {{ row.item.source === 'modrinth' ? 'Modrinth' : 'Источник' }}
                  </a>
                  <span v-else>{{ row.item.source === 'modrinth' ? 'Modrinth' : row.item.source === 'upload' ? 'Загрузка' : 'Вручную' }}</span>
                  <code :title="row.item.sha512">SHA-512 {{ row.item.sha512.slice(0, 12) }}</code>
                </div>
                <span class="pack-size">{{ bytes(row.item.size) }}</span>
                <div class="pack-file-actions">
                  <button
                    v-if="row.item.updateAvailable && confirmDeleteItemId !== row.item.id"
                    type="button"
                    class="pack-button small update"
                    :disabled="busy"
                    :title="'Обновить до ' + row.item.updateAvailable.version"
                    @click="update(row.item)"
                  >
                    <ArrowDownToLine :size="14" aria-hidden="true" />
                    Обновить
                  </button>
                  <span v-else-if="confirmDeleteItemId !== row.item.id" class="pack-current">{{ row.item.modrinthUrl ? 'Зеркало' : 'На сервере' }}</span>
                  <template v-if="confirmDeleteItemId === row.item.id">
                    <button
                      type="button"
                      class="pack-button small danger"
                      :disabled="busy"
                      @click="remove(row.item)"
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
                    :aria-label="'Удалить ' + row.item.filename"
                    :disabled="busy"
                    @click="confirmDeleteItemId = row.item.id"
                  >
                    <Trash2 :size="15" />
                  </button>
                </div>
              </article>
            </template>
          </div>
        </template>

        <template v-else>
          <div v-if="!pageItems.length" class="pack-empty">
            <FolderOpen :size="18" aria-hidden="true" />
            <span>{{ query || filter !== 'all' ? 'Ничего не найдено' : 'В сборке пока нет модов' }}</span>
          </div>

          <article v-for="item in pageItems" :key="item.id" class="pack-file mods">
            <div class="pack-file-name">
              <span class="pack-file-icon">
                <img
                  v-if="modIconUrl(item)"
                  :src="modIconUrl(item)"
                  alt=""
                  class="pack-mod-icon"
                  loading="lazy"
                  decoding="async"
                  referrerpolicy="no-referrer"
                  @error="onModIconError(item.id + ':' + safeIconSrc(item.iconUrl))"
                >
                <Layers3 v-else :size="15" aria-hidden="true" />
              </span>
              <div>
                <strong :title="modDisplayName(item)">{{ modDisplayName(item) }}</strong>
                <code :title="item.path">{{ modMetaLine(item) }}</code>
              </div>
            </div>
            <div class="pack-source">
              <div class="pack-source-line">
                <span
                  class="pack-tracking-badge"
                  :class="resolveTrackingStatus(item).tone"
                  :title="item.trackingMessage || undefined"
                >
                  {{ resolveTrackingStatus(item).label }}
                </span>
                <a v-if="item.modrinthUrl || item.sourceUrl" :href="item.modrinthUrl || item.sourceUrl" target="_blank" rel="noopener noreferrer">
                  {{ item.source === 'modrinth' ? 'Modrinth' : 'Источник' }}
                </a>
              </div>
              <code :title="item.sha512">SHA-512 {{ item.sha512.slice(0, 12) }}</code>
            </div>
            <span class="pack-size">{{ bytes(item.size) }}</span>
            <select
              class="pack-channel-select pack-install"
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
              <button
                v-else-if="confirmDeleteItemId !== item.id && selectable(item)"
                type="button"
                class="pack-button quiet small"
                :disabled="busy"
                :title="'Выбрать точную версию ' + item.filename"
                @click="openVersionDialog(item)"
              >
                Версия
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
        </template>
      </section>

      <dialog ref="dialog" class="pack-dialog" :data-mode="mode" aria-labelledby="pack-dialog-title" @cancel.prevent="!busy && closeDialog()" @click="closeOnBackdrop">
        <header class="pack-section-title">
          <h3 id="pack-dialog-title">{{ mode === 'modrinth' ? 'Добавить мод с Modrinth' : mode === 'publish' ? 'Публикация сборки' : mode === 'import' ? 'Импорт сборки' : mode === 'group' ? 'Группа модов' : mode === 'version' ? 'Выбор версии мода' : 'Добавить файл' }}</h3>
          <button type="button" class="pack-icon-button" :disabled="busy" aria-label="Закрыть окно" @click="closeDialog()">
            <X :size="16" />
          </button>
        </header>
        <div v-if="error" class="pack-toast error" role="alert">{{ error }}</div>
        <div v-if="busy" class="pack-upload-status" role="status">
          <div class="pack-dialog-status">
            <LoaderCircle :size="15" class="pack-spin" aria-hidden="true" />
            <span>{{ status }} {{ uploadProgress === null ? '' : uploadProgress + '%' }}</span>
            <button v-if="uploadStage === 'uploading'" type="button" class="pack-button quiet small" @click="abortUpload">
              Отменить
            </button>
          </div>
          <progress
            v-if="uploadStage !== 'idle'"
            class="pack-native-progress"
            :max="uploadStage === 'uploading' ? 100 : undefined"
            :value="uploadStage === 'uploading' ? (uploadProgress ?? 0) : undefined"
            aria-label="Ход загрузки"
          />
          <p v-if="uploadStage === 'uploading' && uploadLoaded !== null && uploadTotal !== null" class="pack-upload-meta">
            {{ bytes(uploadLoaded) }} из {{ bytes(uploadTotal) }}<template v-if="uploadSpeedBps"> · {{ bytes(uploadSpeedBps) }}/с</template>
          </p>
          <p v-else-if="uploadStage === 'processing'" class="pack-upload-meta">
            Файл передан. Идет обработка на сервере.
          </p>
        </div>

        <form v-if="mode === 'publish'" class="pack-form" @submit.prevent="publish">
          <p>Модов {{ mods.length }} · Файлов {{ files.length }} · Групп {{ groups.length }} · NeoForge {{ savedNeoForge }}</p>
          <p v-if="neoForgeDirty" class="pack-warn-note">Есть несохраненное изменение версии NeoForge. Сначала нажмите «Сохранить» в настройках.</p>
          <label>Название сборки
            <input v-model="packNameDraft" class="pack-note-input" maxlength="80" placeholder="MediaChat Pack" :disabled="busy">
          </label>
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
            <Archive :size="18" aria-hidden="true" />
            <span>{{ archive ? `${archive.name} (${bytes(archive.size)})` : 'Выбрать ZIP или .mrpack' }}</span>
          </button>
          <label class="pack-replace">
            <input v-model="replace" type="checkbox" :disabled="busy">
            Заменить черновик
          </label>
          <p>{{ replace ? 'Текущие файлы черновика будут заменены содержимым архива.' : 'Файлы из архива добавятся в текущий черновик.' }} Максимум 2 ГиБ.</p>
          <button type="submit" class="admin-button" :disabled="busy || !archive">Импортировать</button>
        </form>

        <form v-else-if="mode === 'upload' && pendingUploads.length > 0" class="pack-form" @submit.prevent="addLocal">
          <p>Файлов {{ pendingUploads.length }} · {{ bytes(pendingUploadTotalSize) }}</p>
          <label>Базовая папка (необязательно)
            <input v-model.trim="uploadPrefix" class="pack-note-input" :disabled="busy" placeholder="config/mymod или kubejs/server_scripts">
          </label>
          <div class="pack-upload-preview">
            <div v-for="(entry, index) in pendingUploadRows" :key="index" class="pack-upload-preview-row" :class="{ invalid: !entry.check.valid }">
              <code :title="entry.resolvedPath">{{ entry.resolvedPath }}</code>
              <span>{{ bytes(entry.file.size) }}</span>
              <span v-if="!entry.check.valid" class="pack-upload-error">{{ entry.check.reason }}</span>
            </div>
          </div>
          <button type="submit" class="admin-button" :disabled="busy">
            <Upload :size="14" aria-hidden="true" /> Загрузить все
          </button>
        </form>

        <form v-else-if="mode === 'upload' && localFile" class="pack-form" @submit.prevent="addLocal">
          <p>{{ localFile.name }} · {{ bytes(localFile.size) }}</p>
          <label>Путь
            <input v-model.trim="filePath" class="pack-note-input" required :disabled="busy" placeholder="mods/example.jar">
          </label>
          <p v-if="/\.zip$/i.test(localFile.name)">Для ресурспаков укажите resourcepacks/, для шейдеров – shaderpacks/.</p>
          <p v-else-if="! /\.jar$/i.test(localFile.name)">Используйте папку config/, defaultconfigs/, kubejs/ или tacz/.</p>
          <button type="submit" class="admin-button" :disabled="busy">
            <Upload :size="14" aria-hidden="true" /> Добавить
          </button>
        </form>

        <div v-else-if="mode === 'version' && versionTarget" class="pack-form">
          <div class="pack-version-summary">
            <div class="pack-version-title">
              <span class="pack-file-icon">
                <img
                  v-if="modIconUrl(versionTarget)"
                  :src="modIconUrl(versionTarget)"
                  alt=""
                  class="pack-mod-icon"
                  loading="lazy"
                  decoding="async"
                  referrerpolicy="no-referrer"
                  @error="onModIconError(versionTarget.id + ':' + safeIconSrc(versionTarget.iconUrl))"
                >
                <Layers3 v-else :size="15" aria-hidden="true" />
              </span>
              <div class="pack-version-names">
                <strong>{{ modDisplayName(versionTarget) }}</strong>
                <code>{{ versionTarget.title ? versionTarget.filename + ' · ' + versionTarget.path : versionTarget.path }}</code>
              </div>
            </div>
            <div class="pack-source-line">
              <span class="pack-tracking-badge" :class="resolveTrackingStatus(versionTarget).tone">
                {{ resolveTrackingStatus(versionTarget).label }}
              </span>
              <code :title="versionTarget.sha512">SHA-512 {{ versionTarget.sha512.slice(0, 12) }}</code>
              <code v-if="versionData?.provider || versionTarget.platformMatch?.provider">
                {{ providerLabel(versionData?.provider ?? versionTarget.platformMatch?.provider) }}
              </code>
              <code v-if="versionData?.projectId || versionTarget.projectId">
                project {{ versionData?.projectId ?? versionTarget.projectId }}
              </code>
              <code v-if="versionData?.currentVersion || versionTarget.platformMatch?.version">
                {{ versionData?.currentVersion ?? versionTarget.platformMatch?.version }}
              </code>
            </div>
          </div>
          <div v-if="versionLoading" class="pack-dialog-status" role="status">
            <LoaderCircle :size="15" class="pack-spin" aria-hidden="true" />
            <span>Загрузка доступных версий…</span>
          </div>
          <p v-else-if="versionError" class="pack-warn-note">{{ versionError }}</p>
          <p v-if="!versionLoading && versionData && !versionData.providers.curseforge.configured" class="pack-upload-meta">
            CurseForge не настроен на сервере; показаны только доступные данные Modrinth.
          </p>
          <label v-if="!versionLoading && versionData?.versions.length">Точная версия ({{ providerLabel(versionData.provider) || 'платформа' }})
            <select v-model="versionChoiceId" class="pack-channel-select" :disabled="busy">
              <option
                v-for="opt in versionData.versions"
                :key="opt.versionId"
                :value="opt.versionId"
                :disabled="!opt.downloadable"
              >
                {{ opt.version }} · {{ opt.versionType }} · {{ opt.filename }}<template v-if="opt.current"> (текущая)</template><template v-else-if="!opt.downloadable"> (недоступна{{ opt.unavailableReason ? ': ' + opt.unavailableReason : '' }})</template>
              </option>
            </select>
          </label>
          <div v-if="!versionLoading && selectedVersionOption" class="pack-version-detail">
            <code>{{ selectedVersionOption.filename }}</code>
            <code v-if="selectedVersionOption.sha512" :title="selectedVersionOption.sha512">SHA-512 {{ selectedVersionOption.sha512.slice(0, 12) }}</code>
            <span v-if="selectedVersionOption.unavailableReason" class="pack-warn-note">{{ selectedVersionOption.unavailableReason }}</span>
          </div>
          <div class="pack-section-title">
            <button type="button" class="pack-button quiet small" :disabled="busy || versionLoading" @click="loadItemVersions(versionTarget)">
              <RefreshCw :size="14" aria-hidden="true" /> Обновить список
            </button>
            <button type="button" class="admin-button" :disabled="busy || versionLoading || !canApplySelectedVersion" @click="applyExactVersion">
              Применить версию
            </button>
          </div>
        </div>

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
              <input v-model="groupEditor.modIds" type="checkbox" :value="item.id" :aria-label="'Включить ' + modDisplayName(item)"
                :disabled="busy || (groupByMod.has(item.id) && groupByMod.get(item.id)?.id !== groupEditor.id)">
              <span>{{ modDisplayName(item) }}</span>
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
              <span class="pack-file-icon pack-result-thumb">
                <img
                  v-if="searchIconUrl(hit)"
                  :src="searchIconUrl(hit)"
                  alt=""
                  class="pack-mod-icon"
                  loading="lazy"
                  decoding="async"
                  referrerpolicy="no-referrer"
                  @error="onModIconError('hit:' + hit.projectId + ':' + safeIconSrc(hit.iconUrl))"
                >
                <Layers3 v-else :size="18" aria-hidden="true" />
              </span>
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
