import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import { errorText } from './api'
import {
  canonicalMessageKey,
  canonicalSenderClientKey,
  createClientId,
  messengerApi,
  type ChatChannel,
  type ChatConnectionState,
  type ChatCreateGroupInput,
  type ChatGroupDetails,
  type ChatGroupMember,
  type ChatGroupRequest,
  type ChatGroupSummary,
  type ChatJoinGroupResponse,
  type ChatMessage,
  type ChatPack,
  type ChatPacksResponse,
  type ChatPlayer,
  type ChatReaction,
  type ChatReadPosition,
  type ChatSendInput,
  type ChatSendMedia,
  type ChatServerStatus,
  type ChatUpdateGroupPatch,
  type ChatUploadedMedia,
  type ChatUser,
  type MessengerApi,
  type MessengerMessage,
} from './messengerApi'

const SNAPSHOT_PAGE_SIZE = 60
const DEFAULT_CHAT_MEDIA_MAX_BYTES = 20 * 1024 * 1024
const DEFAULT_SSE_URL = '/api/chat/events'
const DEFAULT_DEBOUNCE_MS = 80
const DEFAULT_FALLBACK_POLL_MS = 15_000
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5
const DEFAULT_RECONNECT_DELAYS_MS = [5_000, 15_000, 30_000, 60_000]

export interface EventSourceLike {
  readonly readyState: number
  onopen: ((ev: Event) => unknown) | null
  onerror: ((ev: Event) => unknown) | null
  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void
  removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void
  close(): void
}

export interface UseMessengerOptions {
  autoStart?: boolean
  autoConnect?: boolean
  api?: MessengerApi
  sseUrl?: string
  eventSourceFactory?: ((url: string) => EventSourceLike | null) | null
  clientIdFactory?: () => string
  refreshDebounceMs?: number
  fallbackPollMs?: number
  maxReconnectAttempts?: number
  reconnectDelaysMs?: number[]
  now?: () => string
}

function defaultEventSourceFactory(url: string): EventSourceLike | null {
  if (typeof EventSource === 'undefined') return null
  return new EventSource(url, { withCredentials: true }) as unknown as EventSourceLike
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

function compareConfirmedMessages(a: MessengerMessage, b: MessengerMessage): number {
  const ta = parseTimestampMs(a.createdAt)
  const tb = parseTimestampMs(b.createdAt)
  if (ta !== tb) return ta - tb
  if (a.createdAt < b.createdAt) return -1
  if (a.createdAt > b.createdAt) return 1
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

function toSentMessage(message: ChatMessage): MessengerMessage {
  return {
    ...message,
    key: canonicalMessageKey(message),
    status: 'sent',
  }
}

export function mergeConfirmedMessages(
  existing: readonly MessengerMessage[],
  incoming: readonly ChatMessage[],
  options?: { preferExisting?: boolean }
): MessengerMessage[] {
  const preferExisting = Boolean(options?.preferExisting)
  const records: MessengerMessage[] = []
  const byId = new Map<string, number>()
  const bySC = new Map<string, number>()
  const deleted = new Set<number>()

  const upsert = (msg: ChatMessage, incomingWins: boolean) => {
    const next = toSentMessage(msg)
    const sc = msg.senderId && msg.clientId ? canonicalSenderClientKey(msg.senderId, msg.clientId) : null
    const idIdx = msg.id ? byId.get(msg.id) : undefined
    const scIdx = sc ? bySC.get(sc) : undefined

    if (idIdx !== undefined && scIdx !== undefined && idIdx !== scIdx) {
      const keepIdx = Math.min(idIdx, scIdx)
      const dropIdx = Math.max(idIdx, scIdx)
      deleted.add(dropIdx)
      records[keepIdx] = incomingWins ? next : records[keepIdx]
      const merged = records[keepIdx]
      if (merged.id) byId.set(merged.id, keepIdx)
      const mergedSc = merged.senderId && merged.clientId
        ? canonicalSenderClientKey(merged.senderId, merged.clientId)
        : null
      if (mergedSc) bySC.set(mergedSc, keepIdx)
      return
    }

    const matchIdx = idIdx ?? scIdx
    if (matchIdx !== undefined) {
      if (incomingWins) {
        records[matchIdx] = next
      }
      if (next.id) byId.set(next.id, matchIdx)
      if (sc) bySC.set(sc, matchIdx)
      return
    }

    const idx = records.length
    records.push(next)
    if (next.id) byId.set(next.id, idx)
    if (sc) bySC.set(sc, idx)
  }

  for (const msg of existing) {
    if (msg.status !== 'sent') continue
    upsert(msg, true)
  }
  for (const msg of incoming) {
    upsert(msg, !preferExisting)
  }

  return records.filter((_, idx) => !deleted.has(idx)).sort(compareConfirmedMessages)
}

function previewSendMedia(media: ChatSendMedia | null | undefined): ChatMessage['parsedMedia'] {
  if (!media) return null
  if (media.kind === 'sticker') return { kind: 'sticker', code: media.code }
  if (media.kind === 'link') return { kind: 'link', url: media.url, name: media.name || 'Медиа' }
  return null
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

export function useMessenger(options: UseMessengerOptions = {}) {
  const api = options.api ?? messengerApi
  const sseUrl = options.sseUrl ?? DEFAULT_SSE_URL
  const createEventSource = options.eventSourceFactory === undefined
    ? defaultEventSourceFactory
    : options.eventSourceFactory
  const makeClientId = options.clientIdFactory ?? createClientId
  const debounceMs = options.refreshDebounceMs ?? DEFAULT_DEBOUNCE_MS
  const fallbackPollMs = options.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS
  const maxReconnectAttempts = options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS
  const reconnectDelaysMs = options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS
  const nowIso = options.now ?? (() => new Date().toISOString())

  const user = ref<ChatUser | null>(null)
  const serverStatus = ref<ChatServerStatus>('legacy')
  const activeServerId = ref<string | null>(null)
  const chatMediaMaxBytes = ref(DEFAULT_CHAT_MEDIA_MAX_BYTES)
  const channels = ref<ChatChannel[]>([])
  const activeChannelId = ref<string | null>(null)
  const messagesByChannel = ref<Record<string, MessengerMessage[]>>({})
  const drafts = ref<Record<string, string>>({})
  const loading = ref(false)
  const status = ref('')
  const error = ref('')
  const connection = ref<ChatConnectionState>('idle')
  const hasOlderByChannel = ref<Record<string, boolean>>({})
  const sendingChannelIds = ref<string[]>([])
  const loadingOlderChannelIds = ref<string[]>([])

  const packs = ref<ChatPack[]>([])
  const canViewPacks = ref(false)
  const canAddPacks = ref(false)
  const packsLoading = ref(false)

  const players = ref<ChatPlayer[]>([])
  const playersLoading = ref(false)

  const groups = ref<ChatGroupSummary[]>([])
  const groupsLoading = ref(false)
  const groupDetails = ref<ChatGroupDetails | null>(null)

  const activeChannel = computed<ChatChannel | null>(() => {
    const id = activeChannelId.value
    if (!id) return null
    return channels.value.find(c => c.id === id) ?? null
  })

  const messages = computed<MessengerMessage[]>(() => {
    const id = activeChannelId.value
    return id ? (messagesByChannel.value[id] ?? []) : []
  })

  const hasOlder = computed<boolean>(() => {
    const id = activeChannelId.value
    return id ? Boolean(hasOlderByChannel.value[id]) : false
  })

  const loadingOlder = computed<boolean>(() => {
    const id = activeChannelId.value
    return id ? loadingOlderChannelIds.value.includes(id) : false
  })
  const newerCursorByChannel = ref<Record<string, string>>({})
  const hasNewer = computed(() => Boolean(newerCursorByChannel.value[activeChannelId.value ?? '']))

  const sending = computed<boolean>(() => {
    const id = activeChannelId.value
    return id ? sendingChannelIds.value.includes(id) : false
  })

  // Internal non-reactive synchronization state (synchronous locks & sequence guards).
  const serverMessages = new Map<string, MessengerMessage[]>()
  const pendingMessages = new Map<string, Map<string, MessengerMessage>>()
  const pendingOrder = new Map<string, number>()
  const oldestCursorByChannel = new Map<string, string | null>()
  const paginatedChannels = new Set<string>()
  const sendingChannels = new Set<string>()
  const retryingKeys = new Set<string>()
  const loadingOlderChannels = new Set<string>()
  const historySeqByChannel = new Map<string, number>()
  const reactionSeqByMessage = new Map<string, number>()
  const readSeqByChannel = new Map<string, number>()
  const loadingAroundChannels = new Set<string>()

  let pendingOrderSeq = 0
  let sessionGen = 0
  let snapshotSeq = 0
  let latestAppliedSnapshotSeq = 0
  let searchSeq = 0
  let packsSeq = 0
  let groupsSeq = 0
  let groupDetailsSeq = 0
  let hasLoadedOnce = false
  let stopped = false

  let refreshPromise: Promise<boolean> | null = null
  let refreshQueued = false
  let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let fallbackTimer: ReturnType<typeof setInterval> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let sse: EventSourceLike | null = null
  let lastEventId: string | null = null
  let sseConsecutiveErrors = 0
  let sseReconnectAttempts = 0
  let visibilityBound = false

  let onReadyListener: ((ev: MessageEvent<string>) => void) | null = null
  let onChatListener: ((ev: MessageEvent<string>) => void) | null = null
  let mergedServerChannels: string | null = null
  let onProfileListener: ((ev: MessageEvent<string>) => void) | null = null

  function syncReactiveLocks() {
    sendingChannelIds.value = Array.from(sendingChannels)
    loadingOlderChannelIds.value = Array.from(loadingOlderChannels)
  }

  function clearError() {
    error.value = ''
    status.value = ''
  }

  function reportError(err: unknown) {
    const msg = errorText(err)
    error.value = msg
    status.value = msg
  }

  function getOrCreatePendingMap(channelId: string): Map<string, MessengerMessage> {
    let map = pendingMessages.get(channelId)
    if (!map) {
      map = new Map()
      pendingMessages.set(channelId, map)
    }
    return map
  }

  function recomputeChannel(channelId: string) {
    const confirmed = serverMessages.get(channelId) ?? []
    const pendingMap = pendingMessages.get(channelId)

    const confirmedIds = new Set<string>()
    const confirmedSC = new Set<string>()
    for (const msg of confirmed) {
      if (msg.id) confirmedIds.add(msg.id)
      if (msg.senderId && msg.clientId) {
        confirmedSC.add(canonicalSenderClientKey(msg.senderId, msg.clientId))
      }
    }

    const remainingPending: MessengerMessage[] = []
    if (pendingMap && pendingMap.size > 0) {
      const activeUserId = user.value?.id ?? ''
      for (const [clientId, item] of pendingMap) {
        const effectiveSenderId = item.senderId || activeUserId
        const sc = effectiveSenderId && item.clientId
          ? canonicalSenderClientKey(effectiveSenderId, item.clientId)
          : null
        const matchedById = Boolean(item.id && confirmedIds.has(item.id))
        const matchedBySC = Boolean(sc && confirmedSC.has(sc))
        if (matchedById || matchedBySC) {
          pendingMap.delete(clientId)
          pendingOrder.delete(channelId + '\0' + clientId)
          continue
        }
        remainingPending.push(item)
      }
      if (pendingMap.size === 0) pendingMessages.delete(channelId)
    }

    remainingPending.sort((a, b) => {
      const oa = pendingOrder.get(channelId + '\0' + a.clientId) ?? 0
      const ob = pendingOrder.get(channelId + '\0' + b.clientId) ?? 0
      return oa - ob
    })

    messagesByChannel.value = {
      ...messagesByChannel.value,
      [channelId]: [...confirmed, ...remainingPending],
    }
  }

  function mergeIntoChannel(
    channelId: string,
    incoming: readonly ChatMessage[],
    options?: { preferExisting?: boolean }
  ) {
    const existing = serverMessages.get(channelId) ?? []
    const merged = mergeConfirmedMessages(existing, incoming, options)
    serverMessages.set(channelId, merged)
    recomputeChannel(channelId)
    return merged
  }

  function mergeLatest(channelId: string, incoming: readonly ChatMessage[]) {
    if (!newerCursorByChannel.value[channelId]) return mergeIntoChannel(channelId, incoming)
    const current = serverMessages.get(channelId) ?? []
    const ids = new Set(current.map(message => message.id))
    return mergeIntoChannel(channelId, incoming.filter(message => ids.has(message.id)))
  }

  function setNewerCursor(channelId: string, cursor?: string) {
    const next = { ...newerCursorByChannel.value }
    if (cursor) next[channelId] = cursor
    else delete next[channelId]
    newerCursorByChannel.value = next
  }

  function clearAllData() {
    mergedServerChannels = null
    user.value = null
    serverStatus.value = 'legacy'
    activeServerId.value = null
    chatMediaMaxBytes.value = DEFAULT_CHAT_MEDIA_MAX_BYTES
    channels.value = []
    activeChannelId.value = null
    messagesByChannel.value = {}
    drafts.value = {}
    hasOlderByChannel.value = {}
    newerCursorByChannel.value = {}
    packs.value = []
    canViewPacks.value = false
    canAddPacks.value = false
    players.value = []
    groups.value = []
    groupDetails.value = null
    loading.value = false
    packsLoading.value = false
    playersLoading.value = false
    groupsLoading.value = false
    clearError()

    serverMessages.clear()
    pendingMessages.clear()
    pendingOrder.clear()
    oldestCursorByChannel.clear()
    paginatedChannels.clear()
    sendingChannels.clear()
    retryingKeys.clear()
    loadingOlderChannels.clear()
    historySeqByChannel.clear()
    reactionSeqByMessage.clear()
    readSeqByChannel.clear()
    loadingAroundChannels.clear()
    latestAppliedSnapshotSeq = 0
    hasLoadedOnce = false
    lastEventId = null
    syncReactiveLocks()
  }

  function reset() {
    sessionGen += 1
    snapshotSeq += 1
    searchSeq += 1
    packsSeq += 1
    groupsSeq += 1
    groupDetailsSeq += 1
    clearAllData()
  }

  function ensureActiveChannel(list: readonly ChatChannel[]) {
    if (activeChannelId.value && list.some(c => c.id === activeChannelId.value)) return
    const global = list.find(c => c.kind === 'global')
    activeChannelId.value = global?.id ?? list[0]?.id ?? null
  }

  function applySnapshot(
    snap: Awaited<ReturnType<MessengerApi['snapshot']>>,
    reqSeq: number,
    reqSessionGen: number
  ) {
    if (stopped || reqSessionGen !== sessionGen) return
    if (reqSeq < latestAppliedSnapshotSeq) return
    latestAppliedSnapshotSeq = reqSeq

    const switchedAccount = Boolean(user.value && user.value.id !== snap.user.id)
    if (switchedAccount) {
      // Account switched in another tab/cookie: wipe old session state completely.
      sessionGen += 1
      clearAllData()
      latestAppliedSnapshotSeq = reqSeq
      if (sse && !stopped) openSse()
    }

    user.value = snap.user
    serverStatus.value = snap.serverStatus
    activeServerId.value = snap.activeServerId
    if (typeof snap.chatMediaMaxBytes === 'number' && Number.isSafeInteger(snap.chatMediaMaxBytes) && snap.chatMediaMaxBytes > 0) {
      chatMediaMaxBytes.value = snap.chatMediaMaxBytes
    }

    const nextChannels = snap.channels.map(entry => entry.channel)
    const validIds = new Set(nextChannels.map(c => c.id))

    const nextMessagesByChannel: Record<string, MessengerMessage[]> = { ...messagesByChannel.value }
    const nextHasOlder: Record<string, boolean> = { ...hasOlderByChannel.value }
    const mergeKey = JSON.stringify(snap.mergedServerChannelIds ?? [])
    if (mergedServerChannels !== null && mergeKey !== mergedServerChannels) {
      serverMessages.delete('global')
      oldestCursorByChannel.delete('global')
      paginatedChannels.delete('global')
      historySeqByChannel.set('global', (historySeqByChannel.get('global') ?? 0) + 1)
      setNewerCursor('global')
      delete nextMessagesByChannel.global
      delete nextHasOlder.global
    }
    mergedServerChannels = mergeKey

    for (const id of Array.from(serverMessages.keys())) {
      if (!validIds.has(id)) {
        serverMessages.delete(id)
        pendingMessages.delete(id)
        oldestCursorByChannel.delete(id)
        paginatedChannels.delete(id)
        historySeqByChannel.delete(id)
        setNewerCursor(id)
        delete nextMessagesByChannel[id]
        delete nextHasOlder[id]
      }
    }

    messagesByChannel.value = nextMessagesByChannel
    hasOlderByChannel.value = nextHasOlder
    channels.value = nextChannels

    for (const entry of snap.channels) {
      const chId = entry.channel.id
      const hadHistory = paginatedChannels.has(chId)
      const merged = mergeLatest(chId, entry.messages)
      if (!hadHistory) {
        if (entry.messages.length >= SNAPSHOT_PAGE_SIZE) {
          if (hasOlderByChannel.value[chId] !== false) {
            hasOlderByChannel.value = { ...hasOlderByChannel.value, [chId]: true }
          }
        } else if (hasOlderByChannel.value[chId] === undefined) {
          hasOlderByChannel.value = { ...hasOlderByChannel.value, [chId]: false }
        }
        if (!oldestCursorByChannel.has(chId) && merged.length > 0) {
          oldestCursorByChannel.set(chId, merged[0].id || null)
        }
      }
    }

    ensureActiveChannel(nextChannels)
    hasLoadedOnce = true
  }

  async function runRefresh(): Promise<boolean> {
    const reqSessionGen = sessionGen
    const reqSeq = ++snapshotSeq
    if (!hasLoadedOnce) loading.value = true
    try {
      const snap = await api.snapshot()
      if (stopped || reqSessionGen !== sessionGen) return false
      applySnapshot(snap, reqSeq, reqSessionGen)
      return true
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) {
        reportError(err)
      }
      return false
    } finally {
      if (reqSessionGen === sessionGen) {
        loading.value = false
      }
    }
  }

  function refresh(): Promise<boolean> {
    if (stopped) return Promise.resolve(false)
    if (refreshPromise) {
      refreshQueued = true
      return refreshPromise
    }
    refreshPromise = (async () => {
      let ok = false
      try {
        do {
          refreshQueued = false
          ok = await runRefresh()
        } while (refreshQueued && !stopped)
      } finally {
        refreshPromise = null
      }
      return ok
    })()
    return refreshPromise
  }

  function scheduleRefresh(delayMs = debounceMs) {
    if (stopped || refreshDebounceTimer !== null) return
    refreshDebounceTimer = setTimeout(() => {
      refreshDebounceTimer = null
      if (!stopped) void refresh()
    }, delayMs)
  }

  function clearDebounceTimer() {
    if (refreshDebounceTimer !== null) {
      clearTimeout(refreshDebounceTimer)
      refreshDebounceTimer = null
    }
  }

  function clearFallbackTimer() {
    if (fallbackTimer !== null) {
      clearInterval(fallbackTimer)
      fallbackTimer = null
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  function closeEventSource() {
    if (sse) {
      if (onReadyListener) sse.removeEventListener('ready', onReadyListener)
      if (onChatListener) sse.removeEventListener('chat', onChatListener)
      if (onProfileListener) sse.removeEventListener('profile', onProfileListener)
      sse.onopen = null
      sse.onerror = null
      sse.close()
      sse = null
    }
    onReadyListener = null
    onChatListener = null
    onProfileListener = null
  }

  function startFallbackPolling() {
    if (stopped || fallbackTimer !== null || fallbackPollMs <= 0) return
    connection.value = 'fallback'
    fallbackTimer = setInterval(() => {
      if (stopped || isDocumentHidden()) return
      void refresh()
    }, fallbackPollMs)
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null || sseReconnectAttempts >= maxReconnectAttempts) return
    if (!createEventSource) return
    const idx = Math.min(sseReconnectAttempts, reconnectDelaysMs.length - 1)
    const delay = reconnectDelaysMs[idx] ?? 15_000
    sseReconnectAttempts += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!stopped) openSse()
    }, delay)
  }

  function recordEventId(ev: MessageEvent<string>, payload: { epoch?: unknown; seq?: unknown } | null) {
    if (ev.lastEventId) {
      lastEventId = ev.lastEventId
      return
    }
    if (payload && typeof payload.epoch === 'string' && typeof payload.seq === 'number') {
      lastEventId = `${payload.epoch}:${payload.seq}`
    }
  }

  function parseEventData(raw: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  function openSse() {
    if (stopped) return
    closeEventSource()
    clearReconnectTimer()

    if (!createEventSource) {
      startFallbackPolling()
      return
    }

    const url = lastEventId
      ? `${sseUrl}${sseUrl.includes('?') ? '&' : '?'}since=${encodeURIComponent(lastEventId)}`
      : sseUrl

    let source: EventSourceLike | null
    try {
      source = createEventSource(url)
    } catch {
      startFallbackPolling()
      scheduleReconnect()
      return
    }

    if (!source) {
      startFallbackPolling()
      return
    }

    sse = source
    if (connection.value !== 'fallback') connection.value = 'connecting'

    source.onopen = () => {
      if (stopped || sse !== source) return
      sseConsecutiveErrors = 0
      sseReconnectAttempts = 0
      clearFallbackTimer()
      clearReconnectTimer()
      connection.value = 'live'
    }

    onReadyListener = (ev: MessageEvent<string>) => {
      if (stopped || sse !== source) return
      const payload = parseEventData(ev.data)
      recordEventId(ev, payload)
      if (payload?.resync === true && hasLoadedOnce) {
        scheduleRefresh(Math.min(debounceMs, 40))
      }
    }

    onChatListener = (ev: MessageEvent<string>) => {
      if (stopped || sse !== source) return
      const payload = parseEventData(ev.data)
      if (payload && payload.type !== undefined && payload.type !== 'chat') return
      recordEventId(ev, payload)
      scheduleRefresh(debounceMs)
    }

    onProfileListener = (ev: MessageEvent<string>) => {
      if (stopped || sse !== source) return
      const payload = parseEventData(ev.data)
      if (payload && payload.type !== undefined && payload.type !== 'profile') return
      if (payload && payload.userId !== undefined && typeof payload.userId !== 'string') return
      recordEventId(ev, payload)
      scheduleRefresh(debounceMs)
    }

    source.addEventListener('ready', onReadyListener)
    source.addEventListener('chat', onChatListener)
    source.addEventListener('profile', onProfileListener)

    source.onerror = () => {
      if (stopped || sse !== source) return
      sseConsecutiveErrors += 1
      // ReadyState 2 = CLOSED (e.g. 404/405/network fatal); also back off after repeated CONNECTING failures.
      if (source.readyState === 2 || sseConsecutiveErrors >= 2) {
        closeEventSource()
        startFallbackPolling()
        scheduleReconnect()
      } else {
        startFallbackPolling()
      }
    }
  }

  function onVisibilityChange() {
    if (stopped || isDocumentHidden()) return
    if (connection.value === 'fallback' || connection.value === 'live') {
      void refresh()
    }
  }

  function bindVisibilityListener() {
    if (visibilityBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    document.addEventListener('visibilitychange', onVisibilityChange)
    visibilityBound = true
  }

  function unbindVisibilityListener() {
    if (!visibilityBound || typeof document === 'undefined' || typeof document.removeEventListener !== 'function') return
    document.removeEventListener('visibilitychange', onVisibilityChange)
    visibilityBound = false
  }

  async function start() {
    stopped = false
    bindVisibilityListener()
    const ok = refresh()
    if (options.autoConnect !== false) {
      openSse()
    }
    await ok
  }

  function stop() {
    stopped = true
    sessionGen += 1
    clearDebounceTimer()
    clearFallbackTimer()
    clearReconnectTimer()
    closeEventSource()
    unbindVisibilityListener()
    connection.value = 'closed'
  }

  function select(channelId: string) {
    activeChannelId.value = channelId
    clearError()
  }

  function setDraft(channelId: string, value: string) {
    drafts.value = { ...drafts.value, [channelId]: value }
  }

  function findPending(clientIdOrKey: string, channelId?: string): { channelId: string; entry: MessengerMessage } | null {
    const checkChannel = (id: string) => {
      const map = pendingMessages.get(id)
      if (!map) return null
      const direct = map.get(clientIdOrKey)
      if (direct) return { channelId: id, entry: direct }
      for (const entry of map.values()) {
        if (entry.key === clientIdOrKey || (entry.id && entry.id === clientIdOrKey)) {
          return { channelId: id, entry }
        }
      }
      return null
    }
    if (channelId) return checkChannel(channelId)
    if (activeChannelId.value) {
      const inActive = checkChannel(activeChannelId.value)
      if (inActive) return inActive
    }
    for (const id of pendingMessages.keys()) {
      const found = checkChannel(id)
      if (found) return found
    }
    return null
  }

  function discardPending(clientIdOrKey: string, channelId?: string) {
    const found = findPending(clientIdOrKey, channelId)
    if (!found) return
    const map = pendingMessages.get(found.channelId)
    if (!map) return
    map.delete(found.entry.clientId)
    pendingOrder.delete(found.channelId + '\0' + found.entry.clientId)
    if (map.size === 0) pendingMessages.delete(found.channelId)
    recomputeChannel(found.channelId)
  }

  async function send(
    input?: string | { channelId?: string; text?: string; media?: ChatSendMedia | null; replyToId?: string | null }
  ): Promise<MessengerMessage | null> {
    if (stopped) return null
    const targetChannelId = (typeof input === 'object' ? input?.channelId : undefined) ?? activeChannelId.value
    if (!targetChannelId) return null

    // Synchronous lock prevents double-submit before the first await.
    if (sendingChannels.has(targetChannelId)) return null

    const usedDraft = typeof input === 'string'
      ? false
      : (input?.text === undefined)
    const rawText = typeof input === 'string'
      ? input
      : (input?.text !== undefined ? input.text : (drafts.value[targetChannelId] ?? ''))
    const media = typeof input === 'object' ? (input?.media ?? null) : null
    const replyToId = typeof input === 'object' && input?.replyToId ? input.replyToId : null

    if (rawText.length === 0 && !media) return null

    sendingChannels.add(targetChannelId)
    syncReactiveLocks()
    clearError()

    const reqSessionGen = sessionGen
    const clientId = makeClientId()
    const me = user.value
    const senderId = me?.id ?? ''
    const senderName = me?.name ?? ''
    const key = senderId ? canonicalSenderClientKey(senderId, clientId) : 'client:' + clientId
    let replyPreview: MessengerMessage['reply'] = null
    if (replyToId) {
      const confirmedTarget = (serverMessages.get(targetChannelId) ?? []).find(m => m.id === replyToId)
      const pendingTarget = pendingMessages.get(targetChannelId)?.get(replyToId)
      const target = confirmedTarget ?? pendingTarget
      if (target) {
        replyPreview = {
          id: replyToId,
          senderName: target.senderName,
          senderMinecraftName: target.senderMinecraftName || target.senderName,
          senderChatNameStyle: target.senderChatNameStyle ?? 'minecraft',
          text: target.text.slice(0, 200),
        }
      }
    }

    const pending: MessengerMessage = {
      id: '',
      key,
      channelId: targetChannelId,
      senderId,
      senderName,
      senderMinecraftName: me?.minecraftName || senderName,
      senderChatNameStyle: me?.chatNameStyle ?? 'minecraft',
      senderHandle: me?.handle || senderName,
      clientId,
      text: rawText,
      media: null,
      parsedMedia: previewSendMedia(media),
      createdAt: nowIso(),
      senderAvatarUrl: me?.avatarUrl ?? null,
      senderSkinUrl: me?.look?.skin ?? null,
      senderProfileId: null,
      reactions: [],
      replyToId,
      reply: replyPreview,
      status: 'sending',
      pendingMedia: media,
    }

    pendingOrderSeq += 1
    pendingOrder.set(targetChannelId + '\0' + clientId, pendingOrderSeq)
    getOrCreatePendingMap(targetChannelId).set(clientId, pending)
    recomputeChannel(targetChannelId)

    if (usedDraft && (drafts.value[targetChannelId] ?? '') === rawText) {
      drafts.value = { ...drafts.value, [targetChannelId]: '' }
    }

    try {
      const payload: ChatSendInput = {
        channelId: targetChannelId,
        text: rawText,
        clientId,
        media,
        ...(replyToId ? { replyToId } : {}),
      }
      const { message } = await api.send(payload)
      if (stopped || reqSessionGen !== sessionGen) return null
      const pendingMap = pendingMessages.get(targetChannelId)
      if (pendingMap?.has(clientId)) {
        pendingMap.delete(clientId)
        pendingOrder.delete(targetChannelId + '\0' + clientId)
        if (pendingMap.size === 0) pendingMessages.delete(targetChannelId)
      }
      const merged = mergeLatest(targetChannelId, [message])
      return merged.find(m => m.id === message.id) ?? toSentMessage(message)
    } catch (err) {
      if (stopped || reqSessionGen !== sessionGen) return null
      const map = pendingMessages.get(targetChannelId)
      const current = map?.get(clientId)
      if (current && current.status === 'sending') {
        const msg = errorText(err)
        map!.set(clientId, { ...current, status: 'failed', error: msg })
        recomputeChannel(targetChannelId)
        reportError(err)
      }
      return null
    } finally {
      if (reqSessionGen === sessionGen) {
        sendingChannels.delete(targetChannelId)
        syncReactiveLocks()
      }
    }
  }

  async function retry(clientIdOrKey: string, channelId?: string): Promise<MessengerMessage | null> {
    if (stopped) return null
    const found = findPending(clientIdOrKey, channelId)
    if (!found || found.entry.status !== 'failed') return null

    const targetChannelId = found.channelId
    const entry = found.entry
    const lockKey = targetChannelId + '\0' + entry.clientId

    // Synchronous lock prevents duplicate retry submits.
    if (retryingKeys.has(lockKey)) return null
    retryingKeys.add(lockKey)

    const reqSessionGen = sessionGen
    clearError()

    const map = getOrCreatePendingMap(targetChannelId)
    map.set(entry.clientId, { ...entry, status: 'sending', error: undefined })
    recomputeChannel(targetChannelId)

    try {
      // Strictly reuse the original clientId and payload so backend deduplicates idempotently.
      const { message } = await api.send({
        channelId: targetChannelId,
        text: entry.text,
        clientId: entry.clientId,
        media: entry.pendingMedia ?? null,
        ...(entry.replyToId ? { replyToId: entry.replyToId } : {}),
      })
      if (stopped || reqSessionGen !== sessionGen) return null
      const pendingMap = pendingMessages.get(targetChannelId)
      if (pendingMap?.has(entry.clientId)) {
        pendingMap.delete(entry.clientId)
        pendingOrder.delete(targetChannelId + '\0' + entry.clientId)
        if (pendingMap.size === 0) pendingMessages.delete(targetChannelId)
      }
      const merged = mergeLatest(targetChannelId, [message])
      return merged.find(m => m.id === message.id) ?? toSentMessage(message)
    } catch (err) {
      if (stopped || reqSessionGen !== sessionGen) return null
      const current = pendingMessages.get(targetChannelId)?.get(entry.clientId)
      if (current && current.status === 'sending') {
        const msg = errorText(err)
        pendingMessages.get(targetChannelId)!.set(entry.clientId, { ...current, status: 'failed', error: msg })
        recomputeChannel(targetChannelId)
        reportError(err)
      }
      return null
    } finally {
      if (reqSessionGen === sessionGen) {
        retryingKeys.delete(lockKey)
      }
    }
  }

  async function loadOlder(channelId?: string): Promise<boolean> {
    if (stopped) return false
    const targetChannelId = channelId ?? activeChannelId.value
    if (!targetChannelId) return false
    if (loadingOlderChannels.has(targetChannelId)) return false
    if (hasOlderByChannel.value[targetChannelId] === false) return false

    const confirmed = serverMessages.get(targetChannelId) ?? []
    const cursor = oldestCursorByChannel.get(targetChannelId) ?? confirmed[0]?.id ?? null
    if (!cursor) {
      hasOlderByChannel.value = { ...hasOlderByChannel.value, [targetChannelId]: false }
      return false
    }

    loadingOlderChannels.add(targetChannelId)
    syncReactiveLocks()

    const reqSessionGen = sessionGen
    const seq = (historySeqByChannel.get(targetChannelId) ?? 0) + 1
    historySeqByChannel.set(targetChannelId, seq)

    try {
      const beforeCount = confirmed.length
      const page = await api.history(targetChannelId, cursor)
      if (stopped || reqSessionGen !== sessionGen) return false
      if (historySeqByChannel.get(targetChannelId) !== seq) return false

      paginatedChannels.add(targetChannelId)
      const merged = mergeIntoChannel(targetChannelId, page.messages, { preferExisting: true })
      const cursorStalled = page.hasMore && (!page.nextBefore || page.nextBefore === cursor)
      const nextHasOlder = cursorStalled ? false : Boolean(page.hasMore)
      const nextCursor = page.nextBefore ?? merged[0]?.id ?? null

      oldestCursorByChannel.set(targetChannelId, nextCursor)
      hasOlderByChannel.value = { ...hasOlderByChannel.value, [targetChannelId]: nextHasOlder }
      return merged.length > beforeCount || nextHasOlder
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) {
        reportError(err)
      }
      return false
    } finally {
      if (reqSessionGen === sessionGen) {
        loadingOlderChannels.delete(targetChannelId)
        syncReactiveLocks()
      }
    }
  }

  function applyReadPosition(channelId: string, position: ChatReadPosition) {
    const idx = channels.value.findIndex(c => c.id === channelId)
    if (idx < 0) return
    const next = [...channels.value]
    next[idx] = {
      ...next[idx],
      firstUnreadId: position.firstUnreadId,
      unreadCount: position.unreadCount,
      lastReadId: position.lastReadId,
    }
    channels.value = next
  }

  async function markRead(channelId: string, messageId: string): Promise<ChatReadPosition | null> {
    if (stopped || !channelId || !messageId) return null
    const reqSessionGen = sessionGen
    const seq = (readSeqByChannel.get(channelId) ?? 0) + 1
    readSeqByChannel.set(channelId, seq)
    try {
      const position = await api.markRead(channelId, messageId)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (readSeqByChannel.get(channelId) !== seq) return null
      applyReadPosition(channelId, position)
      return position
    } catch {
      return null
    }
  }

  async function loadAround(channelId: string, messageId: string): Promise<boolean> {
    if (stopped || !channelId || !messageId) return false
    if (loadingAroundChannels.has(channelId)) return false
    loadingAroundChannels.add(channelId)
    const reqSessionGen = sessionGen
    const seq = (historySeqByChannel.get(channelId) ?? 0) + 1
    historySeqByChannel.set(channelId, seq)
    try {
      const page = await api.history(channelId, null, messageId)
      if (stopped || reqSessionGen !== sessionGen) return false
      if (historySeqByChannel.get(channelId) !== seq) return false
      paginatedChannels.add(channelId)
      const current = serverMessages.get(channelId) ?? []
      const existingIds = new Set(current.map(message => message.id))
      const overlaps = page.messages.some(message => existingIds.has(message.id))
      if (!overlaps && page.hasNewer !== undefined) serverMessages.delete(channelId)
      const merged = mergeIntoChannel(channelId, page.messages, { preferExisting: true })
      if (page.hasNewer !== undefined && (!overlaps || newerCursorByChannel.value[channelId]))
        setNewerCursor(channelId, page.hasNewer ? merged.at(-1)?.id : undefined)
      const pageFirstId = page.messages[0]?.id ?? null
      const mergedFirstId = merged[0]?.id ?? null
      const prevHasOlder = hasOlderByChannel.value[channelId]
      const pageIncludesOldest = Boolean(pageFirstId && mergedFirstId === pageFirstId)
      const nextHasOlder = pageIncludesOldest
        ? Boolean(page.hasMore)
        : (prevHasOlder ?? Boolean(page.hasMore))
      oldestCursorByChannel.set(channelId, mergedFirstId)
      hasOlderByChannel.value = { ...hasOlderByChannel.value, [channelId]: nextHasOlder }
      return merged.length > 0 || nextHasOlder
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) {
        reportError(err)
      }
      return false
    } finally {
      if (reqSessionGen === sessionGen) {
        loadingAroundChannels.delete(channelId)
      }
    }
  }

  async function loadNewer(channelId: string): Promise<boolean> {
    const cursor = newerCursorByChannel.value[channelId]
    if (stopped || !cursor || loadingAroundChannels.has(channelId)) return false
    loadingAroundChannels.add(channelId)
    const reqSessionGen = sessionGen
    const seq = (historySeqByChannel.get(channelId) ?? 0) + 1
    historySeqByChannel.set(channelId, seq)
    try {
      const page = await api.history(channelId, null, null, cursor)
      if (stopped || reqSessionGen !== sessionGen || historySeqByChannel.get(channelId) !== seq) return false
      mergeIntoChannel(channelId, page.messages)
      setNewerCursor(channelId, page.hasNewer ? page.messages.at(-1)?.id : undefined)
      return true
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return false
    } finally {
      if (reqSessionGen === sessionGen) loadingAroundChannels.delete(channelId)
    }
  }

  async function searchPlayers(query = '', opts?: { handle?: string }): Promise<ChatPlayer[]> {
    if (stopped) return []
    const reqSessionGen = sessionGen
    const seq = ++searchSeq
    playersLoading.value = true
    try {
      const res = await api.players(opts?.handle !== undefined ? { handle: opts.handle } : { query })
      if (stopped || reqSessionGen !== sessionGen || seq !== searchSeq) return []
      players.value = res.players
      return res.players
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen && seq === searchSeq) {
        reportError(err)
      }
      return []
    } finally {
      if (reqSessionGen === sessionGen && seq === searchSeq) {
        playersLoading.value = false
      }
    }
  }

  async function openDirect(userId: string): Promise<ChatChannel | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const res = await api.dm(userId)
      if (stopped || reqSessionGen !== sessionGen) return null
      const idx = channels.value.findIndex(c => c.id === res.channel.id)
      if (idx >= 0) {
        const copy = [...channels.value]
        copy[idx] = res.channel
        channels.value = copy
      } else {
        channels.value = [...channels.value, res.channel]
      }
      const merged = mergeLatest(res.channel.id, res.messages)
      if (!paginatedChannels.has(res.channel.id)) {
        hasOlderByChannel.value = {
          ...hasOlderByChannel.value,
          [res.channel.id]: res.messages.length >= SNAPSHOT_PAGE_SIZE,
        }
        if (!oldestCursorByChannel.has(res.channel.id) && merged.length > 0) {
          oldestCursorByChannel.set(res.channel.id, merged[0].id || null)
        }
      }
      activeChannelId.value = res.channel.id
      return res.channel
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function react(messageId: string, emoji: string): Promise<ChatReaction[] | null> {
    if (stopped || !messageId) return null
    const reqSessionGen = sessionGen
    const seq = (reactionSeqByMessage.get(messageId) ?? 0) + 1
    reactionSeqByMessage.set(messageId, seq)
    try {
      const { reactions } = await api.react(messageId, emoji)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (reactionSeqByMessage.get(messageId) !== seq) return reactions
      for (const [chId, list] of serverMessages) {
        const idx = list.findIndex(m => m.id === messageId)
        if (idx >= 0) {
          const nextList = [...list]
          nextList[idx] = { ...nextList[idx], reactions }
          serverMessages.set(chId, nextList)
          recomputeChannel(chId)
          break
        }
      }
      return reactions
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function loadPacks(): Promise<ChatPacksResponse | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    const seq = ++packsSeq
    packsLoading.value = true
    try {
      const res = await api.packs()
      if (stopped || reqSessionGen !== sessionGen || seq !== packsSeq) return null
      canViewPacks.value = res.canViewPacks
      canAddPacks.value = res.canAddPacks
      packs.value = res.packs
      return res
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen && seq === packsSeq) reportError(err)
      return null
    } finally {
      if (reqSessionGen === sessionGen && seq === packsSeq) {
        packsLoading.value = false
      }
    }
  }

  async function collectPack(packId: string, added: boolean): Promise<boolean> {
    if (stopped) return false
    const reqSessionGen = sessionGen
    try {
      await api.collectPack(packId, added)
      if (stopped || reqSessionGen !== sessionGen) return false
      await loadPacks()
      return true
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return false
    }
  }

  async function uploadMedia(file: File | Blob, channelId?: string, fileName?: string): Promise<ChatUploadedMedia> {
    const targetChannelId = channelId ?? activeChannelId.value
    if (!targetChannelId) throw new Error('Не выбран чат для загрузки вложения.')
    return api.uploadMedia(file, targetChannelId, fileName)
  }

  async function deleteMedia(mediaId: string): Promise<boolean> {
    if (stopped) return false
    try {
      await api.deleteMedia(mediaId)
      return true
    } catch (err) {
      if (!stopped) reportError(err)
      return false
    }
  }

  async function loadGroups(): Promise<ChatGroupSummary[]> {
    if (stopped) return []
    const reqSessionGen = sessionGen
    const seq = ++groupsSeq
    groupsLoading.value = true
    try {
      const res = await api.listGroups()
      if (stopped || reqSessionGen !== sessionGen || seq !== groupsSeq) return []
      groups.value = res.groups
      return res.groups
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen && seq === groupsSeq) reportError(err)
      return []
    } finally {
      if (reqSessionGen === sessionGen && seq === groupsSeq) {
        groupsLoading.value = false
      }
    }
  }

  async function getGroupDetails(groupId: string): Promise<ChatGroupDetails | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    const seq = ++groupDetailsSeq
    try {
      const details = await api.groupDetails(groupId)
      if (stopped || reqSessionGen !== sessionGen || seq !== groupDetailsSeq) return null
      groupDetails.value = details
      return details
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen && seq === groupDetailsSeq) reportError(err)
      return null
    }
  }

  async function createGroup(input: ChatCreateGroupInput): Promise<ChatChannel | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const { channel } = await api.createGroup(input)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (!channels.value.some(c => c.id === channel.id)) {
        channels.value = [...channels.value, channel]
      }
      activeChannelId.value = channel.id
      void refresh()
      return channel
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function joinGroup(channelId: string): Promise<ChatJoinGroupResponse | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const res = await api.joinGroup(channelId)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (!res.requested) {
        await refresh()
      }
      return res
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function updateGroup(groupId: string, patch: ChatUpdateGroupPatch): Promise<ChatChannel | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const { channel } = await api.updateGroup(groupId, patch)
      if (stopped || reqSessionGen !== sessionGen) return null
      const idx = channels.value.findIndex(c => c.id === groupId)
      if (idx >= 0) {
        const next = [...channels.value]
        next[idx] = { ...next[idx], ...channel }
        channels.value = next
      }
      if (groupDetails.value?.channel.id === groupId) {
        groupDetails.value = { ...groupDetails.value, channel: { ...groupDetails.value.channel, ...channel } }
      }
      return channel
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function inviteToGroup(groupId: string, members: string[]): Promise<ChatGroupMember[] | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const res = await api.inviteGroup(groupId, members)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (groupDetails.value?.channel.id === groupId) {
        groupDetails.value = { ...groupDetails.value, members: res.members }
      }
      return res.members
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function approveGroupRequest(groupId: string, userId: string): Promise<ChatGroupDetails | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const res = await api.approveGroupRequest(groupId, userId)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (groupDetails.value?.channel.id === groupId) {
        const updated: ChatGroupDetails = {
          ...groupDetails.value,
          members: res.members,
          requests: res.requests,
        }
        groupDetails.value = updated
        return updated
      }
      return null
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function rejectGroupRequest(groupId: string, userId: string): Promise<ChatGroupRequest[] | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const res = await api.rejectGroupRequest(groupId, userId)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (groupDetails.value?.channel.id === groupId) {
        groupDetails.value = { ...groupDetails.value, requests: res.requests }
      }
      return res.requests
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function removeGroupMember(groupId: string, userId: string): Promise<ChatGroupMember[] | null> {
    if (stopped) return null
    const reqSessionGen = sessionGen
    clearError()
    try {
      const res = await api.removeGroupMember(groupId, userId)
      if (stopped || reqSessionGen !== sessionGen) return null
      if (groupDetails.value?.channel.id === groupId) {
        groupDetails.value = { ...groupDetails.value, members: res.members }
      }
      return res.members
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return null
    }
  }

  async function leaveGroup(groupId: string): Promise<boolean> {
    if (stopped) return false
    const reqSessionGen = sessionGen
    clearError()
    try {
      await api.leaveGroup(groupId)
      if (stopped || reqSessionGen !== sessionGen) return false
      if (groupDetails.value?.channel.id === groupId) groupDetails.value = null
      serverMessages.delete(groupId)
      pendingMessages.delete(groupId)
      oldestCursorByChannel.delete(groupId)
      paginatedChannels.delete(groupId)
      channels.value = channels.value.filter(c => c.id !== groupId)
      const nextMessages = { ...messagesByChannel.value }
      delete nextMessages[groupId]
      messagesByChannel.value = nextMessages
      if (activeChannelId.value === groupId) ensureActiveChannel(channels.value)
      return true
    } catch (err) {
      if (!stopped && reqSessionGen === sessionGen) reportError(err)
      return false
    }
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stop()
    })
  }

  if (options.autoStart !== false) {
    void start()
  }

  return {
    user,
    serverStatus,
    activeServerId,
    chatMediaMaxBytes,
    channels,
    activeChannelId,
    activeChannel,
    messagesByChannel,
    messages,
    drafts,
    loading,
    loadingOlder,
    hasOlder,
    hasNewer,
    hasOlderByChannel,
    sending,
    status,
    error,
    connection,
    packs,
    canViewPacks,
    canAddPacks,
    packsLoading,
    players,
    playersLoading,
    groups,
    groupsLoading,
    groupDetails,

    start,
    stop,
    reset,
    refresh,
    select,
    setDraft,
    send,
    retry,
    discardPending,
    loadOlder,
    loadAround,
    loadNewer,
    markRead,
    searchPlayers,
    openDirect,
    react,
    loadPacks,
    collectPack,
    uploadMedia,
    deleteMedia,
    loadGroups,
    getGroupDetails,
    createGroup,
    joinGroup,
    updateGroup,
    inviteToGroup,
    approveGroupRequest,
    rejectGroupRequest,
    removeGroupMember,
    leaveGroup,
  }
}
