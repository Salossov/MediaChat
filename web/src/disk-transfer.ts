import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { ApiError, errorText, queueDrivePreview } from './api'
import { cancelDiskUpload, diskUploadKey, uploadToDisk, type UploadProgress } from './disk-upload'
import { useSite } from './store'
import type { Locale } from './preferences'

export type DiskTransferStatus =
  | 'queued'
  | 'uploading'
  | 'retrying'
  | 'finishing'
  | 'paused'
  | 'error'
  | 'completed'

export interface DiskTransferItem {
  id: string
  file: File
  name: string
  size: number
  userId: string
  folderId: string | null
  shared: boolean
  status: DiskTransferStatus
  confirmed: number
  sent: number
  speedBps: number
  etaSeconds: number | null
  error: string
  cancelling: boolean
}

export interface DiskTransferEnqueueOptions {
  folderId: string | null
  shared: boolean
}

export interface DiskTransferCompletion {
  userId: string
  shared: boolean
}

const SPEED_SAMPLE_MIN_MS = 250
const PROGRESS_EMIT_MIN_MS = 80
const SPEED_EMA_PREV = 0.65

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function makeItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function formatTransferBytes(bytes: number, locale: Locale = 'ru'): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  const unit = safe >= 1024 ** 3 ? 3 : safe >= 1024 ** 2 ? 2 : safe >= 1024 ? 1 : 0
  const units = locale === 'en' ? ['B', 'KiB', 'MiB', 'GiB'] : ['Б', 'КиБ', 'МиБ', 'ГиБ']
  const formatted = new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'ru-RU', {
    maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(safe / 1024 ** unit)
  return `${formatted} ${units[unit]}`
}

export function formatTransferSpeed(bytesPerSec: number, locale: Locale = 'ru'): string {
  const suffix = locale === 'en' ? '/s' : '/с'
  return `${formatTransferBytes(bytesPerSec, locale)}${suffix}`
}

export function formatTransferEta(seconds: number | null, locale: Locale = 'ru'): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.ceil(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (locale === 'en') {
    if (h > 0) return `${h}h ${m}m left`
    if (m > 0) return `${m}m ${s}s left`
    return `${s}s left`
  }
  if (h > 0) return `~${h} ч ${m} мин`
  if (m > 0) return `~${m} мин ${s} с`
  return `~${s} с`
}

function isAbortLike(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

export const useDiskTransfers = defineStore('disk-transfers', () => {
  const site = useSite()
  const items = ref<DiskTransferItem[]>([])
  const panelOpen = ref(false)
  const completedVersion = ref(0)
  const lastCompleted = ref<DiskTransferCompletion | null>(null)

  let sessionEpoch = 0
  let currentUserId: string | null = null
  let sessionController = new AbortController()
  let activeItemId: string | null = null
  let activeController: AbortController | null = null
  let pumpPromise: Promise<void> | null = null
  let activeRunPromise: Promise<void> | null = null

  function resetSession(nextUserId: string | null) {
    sessionEpoch++
    currentUserId = nextUserId
    const previousSession = sessionController
    const previousActive = activeController
    sessionController = new AbortController()
    activeController = null
    activeItemId = null
    pumpPromise = null
    activeRunPromise = null
    previousActive?.abort()
    previousSession.abort()
    items.value = []
    panelOpen.value = false
    lastCompleted.value = null
  }

  // Synchronously abort and detach all in-flight work before any new session token can be used.
  watch(
    () => (site.online ? site.user?.id ?? null : null),
    (userId) => {
      if (userId !== currentUserId) {
        resetSession(userId)
      }
    },
    { immediate: true, flush: 'sync' },
  )

  const activeItem = computed(
    () => items.value.find(item => item.status === 'uploading' || item.status === 'retrying' || item.status === 'finishing') ?? null,
  )
  const errorCount = computed(() => items.value.filter(item => item.status === 'error').length)
  const completedCount = computed(() => items.value.filter(item => item.status === 'completed').length)
  const hasItems = computed(() => items.value.length > 0)
  const hasPending = computed(() => items.value.some(item => item.status !== 'completed'))
  const showFloating = computed(() => site.online && !!site.user && hasItems.value && !panelOpen.value)
  const totalBytes = computed(() => items.value.reduce((sum, item) => sum + item.size, 0))
  const loadedBytes = computed(() =>
    items.value.reduce((sum, item) => {
      if (item.status === 'completed') return sum + item.size
      if (item.status === 'uploading' || item.status === 'finishing') {
        return sum + Math.min(item.size, Math.max(item.confirmed, item.sent))
      }
      return sum + Math.min(item.size, item.confirmed)
    }, 0),
  )
  const percent = computed(() => {
    if (totalBytes.value <= 0) {
      return items.value.length > 0 && completedCount.value === items.value.length ? 100 : 0
    }
    return Math.min(100, Math.floor((loadedBytes.value / totalBytes.value) * 100))
  })
  const totalSpeedBps = computed(() => activeItem.value?.speedBps ?? 0)
  const summaryState = computed<'idle' | 'uploading' | 'retrying' | 'finishing' | 'paused' | 'error' | 'completed'>(() => {
    if (!items.value.length) return 'idle'
    if (activeItem.value) return activeItem.value.status === 'retrying' ? 'retrying' : activeItem.value.status === 'finishing' ? 'finishing' : 'uploading'
    if (items.value.some(item => item.status === 'queued')) return 'uploading'
    if (errorCount.value > 0) return 'error'
    if (items.value.some(item => item.status === 'paused')) return 'paused'
    return 'completed'
  })

  function findItem(id: string): DiskTransferItem | undefined {
    return items.value.find(item => item.id === id)
  }

  function isSessionValid(epoch: number, userId: string): boolean {
    return epoch === sessionEpoch && currentUserId === userId && site.online && site.user?.id === userId
  }

  function openPanel() {
    if (!site.online || !site.user || !items.value.length) return
    panelOpen.value = true
  }

  function minimizePanel() {
    panelOpen.value = false
  }

  function enqueue(incoming: File[], options: DiskTransferEnqueueOptions) {
    const userId = site.user?.id
    if (!site.online || !userId || !incoming.length) return
    if (userId !== currentUserId) resetSession(userId)

    const scope = {
      userId,
      folderId: options.shared ? null : options.folderId,
      shared: options.shared,
    }
    const pending = new Set(items.value.filter(item => item.status !== 'completed').map(item => diskUploadKey(item.file, item)))
    for (const file of incoming) {
      const key = diskUploadKey(file, scope)
      if (pending.has(key)) continue
      pending.add(key)
      items.value.push({
        ...scope,
        id: makeItemId(),
        file,
        name: file.name,
        size: file.size,
        status: 'queued',
        confirmed: 0,
        sent: 0,
        speedBps: 0,
        etaSeconds: null,
        error: '',
        cancelling: false,
      })
    }
    panelOpen.value = true
    kickPump()
  }

  function kickPump() {
    if (pumpPromise) return
    const pump = runQueue().finally(() => {
      if (pumpPromise !== pump) return
      pumpPromise = null
      // Catch items queued right as the previous loop exited.
      if (items.value.some(item => item.status === 'queued' && !item.cancelling) && currentUserId && site.online) {
        kickPump()
      }
    })
    pumpPromise = pump
  }

  async function runQueue() {
    const epoch = sessionEpoch
    const userId = currentUserId
    if (!userId) return

    while (isSessionValid(epoch, userId)) {
      const next = items.value.find(item => item.status === 'queued' && !item.cancelling)
      if (!next) break

      const controller = new AbortController()
      activeItemId = next.id
      activeController = controller

      const run = runSingleItem(next, epoch, userId, controller)
      activeRunPromise = run
      await run
      if (activeRunPromise === run) activeRunPromise = null
      if (activeController === controller) {
        activeController = null
        activeItemId = null
      }
    }
  }

  async function runSingleItem(
    item: DiskTransferItem,
    epoch: number,
    userId: string,
    controller: AbortController,
  ) {
    const isActive = () => isSessionValid(epoch, userId) && !controller.signal.aborted
    item.status = 'uploading'
    item.error = ''
    item.speedBps = 0
    item.etaSeconds = null

    let sampleBytes = -1
    let sampleTime = nowMs()
    let smoothedSpeed = 0
    let lastEmitTime = 0
    let lastPhase: UploadProgress['phase'] | null = null

    const onProgress = (value: UploadProgress) => {
      if (!isActive()) return
      const now = nowMs()
      const phaseChanged = value.phase !== lastPhase
      const isFinal = value.sent >= value.total && value.total > 0

      item.confirmed = value.confirmed

      if (value.phase === 'retry' || value.phase === 'finish') {
        item.status = value.phase === 'retry' ? 'retrying' : 'finishing'
        item.sent = value.phase === 'finish' ? Math.max(value.confirmed, value.sent) : value.confirmed
        item.speedBps = 0
        item.etaSeconds = null
        sampleBytes = -1
        smoothedSpeed = 0
        lastPhase = value.phase
        lastEmitTime = now
        return
      }

      if (!phaseChanged && !isFinal && now - lastEmitTime < PROGRESS_EMIT_MIN_MS) {
        return
      }

      item.status = 'uploading'
      item.sent = Math.max(value.confirmed, value.sent)

      if (sampleBytes < 0 || item.sent < sampleBytes) {
        sampleBytes = item.sent
        sampleTime = now
      } else {
        const elapsedMs = now - sampleTime
        if (elapsedMs >= SPEED_SAMPLE_MIN_MS) {
          const delta = item.sent - sampleBytes
          const instant = delta / (elapsedMs / 1000)
          if (instant >= 0 && Number.isFinite(instant)) {
            smoothedSpeed = smoothedSpeed <= 0 ? instant : smoothedSpeed * SPEED_EMA_PREV + instant * (1 - SPEED_EMA_PREV)
          }
          sampleBytes = item.sent
          sampleTime = now
        }
      }

      item.speedBps = smoothedSpeed > 1 ? smoothedSpeed : 0
      const remaining = Math.max(0, value.total - item.sent)
      item.etaSeconds = item.speedBps > 0 && remaining > 0 ? Math.ceil(remaining / item.speedBps) : null
      lastPhase = value.phase
      lastEmitTime = now
    }

    try {
      const uploaded = await uploadToDisk(item.file, {
        userId: item.userId,
        folderId: item.folderId,
        shared: item.shared,
        signal: controller.signal,
        isActive,
        progress: onProgress,
      })
      if (!isSessionValid(epoch, userId) || controller.signal.aborted) return

      queueDrivePreview(uploaded, item.file, sessionController.signal)
      item.status = 'completed'
      item.confirmed = item.size
      item.sent = item.size
      item.speedBps = 0
      item.etaSeconds = null
      item.error = ''

      lastCompleted.value = {
        userId: item.userId,
        shared: item.shared,
      }
      completedVersion.value++
    } catch (error) {
      if (!isSessionValid(epoch, userId)) return
      if (controller.signal.aborted || isAbortLike(error)) {
        item.speedBps = 0
        item.etaSeconds = null
        item.sent = item.confirmed
        return
      }
      item.status = 'error'
      item.speedBps = 0
      item.etaSeconds = null
      item.sent = item.confirmed
      item.error = errorText(error)

      // Avoid hammering unauthorized requests across every remaining queued file.
      if (error instanceof ApiError && error.status === 401) {
        for (const other of items.value) {
          if (other.id !== item.id && other.status === 'queued') {
            other.status = 'paused'
          }
        }
      }
    }
  }

  function pauseItem(id: string) {
    const item = findItem(id)
    if (!item || item.cancelling || item.status === 'finishing' || item.status === 'completed' || item.status === 'paused' || item.status === 'error') {
      return
    }
    item.status = 'paused'
    item.speedBps = 0
    item.etaSeconds = null
    item.sent = item.confirmed
    if (activeItemId === item.id) {
      activeController?.abort()
    }
  }

  function resumeItem(id: string) {
    const item = findItem(id)
    if (!item || item.cancelling || (item.status !== 'paused' && item.status !== 'error')) return
    if (item.userId !== currentUserId) return
    item.status = 'queued'
    item.error = ''
    item.speedBps = 0
    item.etaSeconds = null
    kickPump()
  }

  function pauseAll() {
    for (const item of items.value) {
      if (!item.cancelling && (item.status === 'queued' || item.status === 'uploading' || item.status === 'retrying')) {
        item.status = 'paused'
        item.speedBps = 0
        item.etaSeconds = null
        item.sent = item.confirmed
      }
    }
    if (activeItemId) {
      const current = findItem(activeItemId)
      if (current && current.status !== 'finishing') {
        activeController?.abort()
      }
    }
  }

  function resumeAll() {
    let changed = false
    for (const item of items.value) {
      if (!item.cancelling && item.userId === currentUserId && (item.status === 'paused' || item.status === 'error')) {
        item.status = 'queued'
        item.error = ''
        item.speedBps = 0
        item.etaSeconds = null
        changed = true
      }
    }
    if (changed) kickPump()
  }

  function removeItem(id: string) {
    const idx = items.value.findIndex(item => item.id === id)
    if (idx === -1) return
    const item = items.value[idx]!
    if (item.status !== 'completed') return
    items.value.splice(idx, 1)
    if (!items.value.length) panelOpen.value = false
  }

  function clearCompleted() {
    items.value = items.value.filter(item => item.status !== 'completed')
    if (!items.value.length) panelOpen.value = false
  }

  async function cancelItem(id: string) {
    const item = findItem(id)
    if (!item || item.cancelling || item.status === 'finishing') return
    if (item.status === 'completed') {
      removeItem(id)
      return
    }

    const epoch = sessionEpoch
    const userId = currentUserId
    const signal = sessionController.signal
    if (!userId || !isSessionValid(epoch, userId)) return

    item.cancelling = true
    item.error = ''
    item.speedBps = 0
    item.etaSeconds = null

    const wasActive = activeItemId === item.id
    if (wasActive) {
      const pendingRun = activeRunPromise
      activeController?.abort()
      if (pendingRun) {
        await pendingRun.catch(() => {})
      }
      if (!isSessionValid(epoch, userId)) return
    }

    try {
      await cancelDiskUpload(item.file, {
        userId: item.userId,
        folderId: item.folderId,
        shared: item.shared,
        signal,
        isActive: () => isSessionValid(epoch, userId),
      })
      if (!isSessionValid(epoch, userId)) return
      const idx = items.value.findIndex(entry => entry.id === item.id)
      if (idx !== -1) items.value.splice(idx, 1)
      if (!items.value.length) panelOpen.value = false
    } catch (error) {
      if (!isSessionValid(epoch, userId) || isAbortLike(error)) return
      item.cancelling = false
      item.status = 'error'
      item.error = errorText(error)
    }
  }

  return {
    items,
    panelOpen,
    completedVersion,
    lastCompleted,
    errorCount,
    completedCount,
    hasItems,
    hasPending,
    showFloating,
    totalBytes,
    loadedBytes,
    percent,
    totalSpeedBps,
    summaryState,
    openPanel,
    minimizePanel,
    enqueue,
    pauseItem,
    resumeItem,
    pauseAll,
    resumeAll,
    cancelItem,
    removeItem,
    clearCompleted,
  }
})
