<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue'
import {
  ArrowDown,
  ChevronLeft,
  Flag,
  FolderOpen,
  Globe,
  ImagePlus,
  Link2,
  MessageSquare,
  Plus,
  RefreshCw,
  Reply,
  RotateCcw,
  Search,
  Send,
  Server,
  Settings2,
  Smile,
  Sticker,
  Trash2,
  UserCheck,
  Users,
  X,
} from 'lucide-vue-next'
import './workspace-surfaces.css'
import './messenger.css'
import { ApiError, editorFile, errorText } from './api'
import { useSite } from './store'
import { formatLocaleDate, formatLocaleTime, intlLocale } from './preferences'
import {
  chatImageUrl,
  chatPackItemUrl,
  preferredChatName,
  type ChatChannel,
  type ChatGroupAccess,
  type ChatInlineEmojiSpan,
  type ChatPack,
  type ChatPackItem,
  type ChatPlayer,
  type ChatReplyPreview,
  type ChatSendInlineEmojiSpan,
  type ChatSendMedia,
  type MessengerMessage,
} from './messengerApi'
import { useMessenger } from './messengerState'
import { sampleRoleColor } from './roleGradient'
import { fetchImageFile, isStickerImageSource, prepareStickerSource } from './stickerSource'
import MessengerAvatar from './MessengerAvatar.vue'
import MessengerAttachment from './MessengerAttachment.vue'
import MessengerDialogs from './MessengerDialogs.vue'
import Community from './Community.vue'
import DriveFilePicker from './DriveFilePicker.vue'
import type { DrivePickerAccept, DrivePickerFile } from './drivePicker'

type StagedAttachment =
  | { kind: 'image'; mediaId: string; name: string; size: number; url: string }
  | { kind: 'link'; url: string; name?: string }
  | { kind: 'pack_sticker'; packId: string; itemId: string; label: string; packName: string; url: string }

interface InlineToken {
  token: string
  packId: string
  itemId: string
  packName: string
  itemName: string
}

interface TextSegment {
  kind: 'text' | 'mention' | 'emoji'
  value: string
  key: string
  url?: string
  label?: string
}

const MAX_INLINE_EMOJIS = 24
const MENTION_TOKEN_RE = /@([A-Za-z0-9_]{3,16})/g

const QUICK_REACTIONS = [
  { code: ':heart:', glyph: '♥', label: 'Сердце' },
  { code: ':smile:', glyph: '😊', label: 'Улыбка' },
  { code: ':laugh:', glyph: '😄', label: 'Смех' },
  { code: ':surprised:', glyph: '😮', label: 'Удивление' },
  { code: ':sad:', glyph: '😢', label: 'Грусть' },
  { code: ':angry:', glyph: '😠', label: 'Злость' },
  { code: ':thumbs_up:', glyph: '👍', label: 'Нравится' },
  { code: ':fire:', glyph: '🔥', label: 'Огонь' },
] as const

const REACTION_ALIAS_GLYPHS: Readonly<Record<string, string>> = {
  ':thumbsup:': '👍',
  ':plus_one:': '👍',
  ':thumbs_down:': '👎',
  ':thumbsdown:': '👎',
  ':sparkles:': '✨',
  ':check:': '✓',
  ':white_check_mark:': '✓',
  ':heavy_check_mark:': '✓',
  ':eyes:': '👀',
  ':wow:': '😮',
  ':star:': '⭐',
  ':clap:': '👏',
  ':ok:': '👌',
  ':cry:': '😭',
  ':sob:': '😭',
  ':joy:': '😂',
  ':love:': '😍',
  ':thinking:': '🤔',
  ':wave:': '👋',
  ':party:': '🎉',
  ':rocket:': '🚀',
  ':skull:': '💀',
  ':slightly_smiling_face:': '🙂',
}

const REACTION_GLYPHS = new Map<string, string>([
  ...Object.entries(REACTION_ALIAS_GLYPHS),
  ...QUICK_REACTIONS.map(r => [r.code, r.glyph] as const),
])
const REACTION_LABELS = new Map<string, string>(QUICK_REACTIONS.map(r => [r.code, r.label]))

const site = useSite()
const emit = defineEmits<{ changed: []; 'make-sticker': [payload: { file: File; channelId: string }] }>()
const messenger = useMessenger()
const chatMediaMaxBytes = messenger.chatMediaMaxBytes
const incomingRequests = ref(0)

function formatLimit(bytes: number): string {
  const mib = site.t('МиБ', 'MiB')
  const kib = site.t('КиБ', 'KiB')
  const b = site.t('Б', 'B')
  if (bytes > 0 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} ${mib}`
  if (bytes > 0 && bytes % 1024 === 0) return `${bytes / 1024} ${kib}`
  return `${bytes} ${b}`
}
const dialogs = ref<InstanceType<typeof MessengerDialogs>>()

const canSend = computed(() => site.can('chat.send'))
const canCreateGroup = computed(() => site.can('groups.create'))
const canUsePacks = computed(() => site.can('packs.view'))

const mobileView = ref<'list' | 'chat'>(site.messengerView === 'chats' ? 'list' : 'chat')
const keyboardOpen = ref(false)
const visualViewportHeight = ref<number | null>(null)
const channelQuery = ref('')
const composerError = ref('')
const uploading = ref(false)
const drivePickerOpen = ref(false)
const drivePickerBusy = ref(false)
const drivePickerError = ref('')
const driveTargetChannelId = ref<string | null>(null)
const chatDriveAccept = computed<DrivePickerAccept>(() => ({
  mimePrefixes: ['image/'],
  extensions: ['png', 'apng', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'heif', 'heic', 'tif', 'tiff'],
  maxBytes: chatMediaMaxBytes.value,
  hint: site.t(
    `Изображение до ${formatLimit(chatMediaMaxBytes.value)}.`,
    `Image up to ${formatLimit(chatMediaMaxBytes.value)}.`
  ),
}))
const fileInput = ref<HTMLInputElement>()
const composerInput = ref<HTMLTextAreaElement>()
const scroller = ref<HTMLElement>()
const streamContent = ref<HTMLElement>()
const stickToBottom = ref(true)
const showScrollBottom = ref(false)
const jumpingUnread = ref(false)
const readCheckBlocked = ref(false)
const replyToByChannel = ref<Record<string, ChatReplyPreview | null>>({})
const highlightedMessageId = ref<string | null>(null)
const attachmentMenu = ref<{
  x: number
  y: number
  channelId: string
  url: string
  name: string
  mime?: string
  image: boolean
} | null>(null)
const attachmentMenuEl = ref<HTMLElement>()
let loadingOlderActive = false
let streamObserver: ResizeObserver | null = null
let pinRafId = 0
let readCheckRaf = 0
let highlightTimer = 0
let handledChatTargetNonce = 0
let chatTargetBusy = false
const readCandidateByChannel = new Map<string, string>()
const readRetryAfterByChannel = new Map<string, number>()

// Per-channel staged attachments and inline emoji tokens
const stagedByChannel = ref<Record<string, StagedAttachment | null>>({})
const inlineTokensByChannel = ref<Record<string, InlineToken[]>>({})

// Active popovers
const reactionPickerFor = ref<string | null>(null)
const packPopoverOpen = ref(false)
const packTab = ref<'sticker' | 'emoji'>('sticker')

// @-mention autocomplete
const mentionOpen = ref(false)
const mentionQuery = ref('')
const mentionRange = ref<{ start: number; end: number } | null>(null)
const mentionIndex = ref(0)
const mentionResults = ref<ChatPlayer[]>([])
const mentionLoading = ref(false)
let mentionTimer = 0
let mentionRequestId = 0
let focusPinTimer = 0

// Cached player index for DM online/avatar display
const knownPlayers = ref<Map<string, ChatPlayer>>(new Map())

const currentDraft = computed(() => {
  const id = messenger.activeChannelId.value
  return id ? (messenger.drafts.value[id] ?? '') : ''
})

const currentStaged = computed(() => {
  const id = messenger.activeChannelId.value
  return id ? (stagedByChannel.value[id] ?? null) : null
})

const currentReply = computed<ChatReplyPreview | null>(() => {
  const id = messenger.activeChannelId.value
  return id ? (replyToByChannel.value[id] ?? null) : null
})

const activeUnreadCount = computed(() => messenger.activeChannel.value?.unreadCount ?? 0)
const activeFirstUnreadId = computed(() => messenger.activeChannel.value?.firstUnreadId ?? null)

const isSlashCommand = computed(() => currentDraft.value.startsWith('/'))

const activeGroupDetails = computed(() => {
  const details = messenger.groupDetails.value
  const active = messenger.activeChannel.value
  if (!details || !active || active.kind !== 'group') return null
  return details.channel.id === active.id ? details : null
})

const serverBlocked = computed(() =>
  messenger.activeChannel.value?.kind === 'server' &&
  (messenger.serverStatus.value === 'absent' || messenger.serverStatus.value === 'ambiguous')
)

const serverStatusText = computed(() => {
  if (messenger.serverStatus.value === 'ambiguous') {
    return site.t(
      'Обнаружено несколько активных серверов. Локальный чат временно недоступен.',
      'Multiple active servers detected. Local chat is temporarily unavailable.'
    )
  }
  if (messenger.serverStatus.value === 'absent') {
    return site.t(
      'Локальный серверный чат доступен только когда вы находитесь на игровом сервере.',
      'Local server chat is available only while you are on a game server.'
    )
  }
  return ''
})

const composerDisabled = computed(() =>
  !messenger.activeChannel.value || !canSend.value || serverBlocked.value
)

const canSubmit = computed(() => {
  if (composerDisabled.value || messenger.sending.value || uploading.value) return false
  if (isSlashCommand.value) return false
  return currentDraft.value.trim().length > 0 || Boolean(currentStaged.value)
})

const connectionMeta = computed(() => {
  switch (messenger.connection.value) {
    case 'live': return { label: site.t('В сети', 'Live'), cls: 'is-live' }
    case 'connecting': return { label: site.t('Подключение', 'Connecting'), cls: '' }
    case 'fallback': return { label: site.t('Автообновление', 'Polling'), cls: 'is-reconnecting' }
    case 'error': return { label: site.t('Ошибка связи', 'Error'), cls: 'is-error' }
    default: return { label: site.t('Офлайн', 'Offline'), cls: '' }
  }
})

// Channels split into categories
const filteredChannels = computed(() => {
  const loc = intlLocale(site.locale)
  const term = channelQuery.value.trim().toLocaleLowerCase(loc)
  const list = messenger.channels.value
  if (!term) return list
  return list.filter(c => c.title.toLocaleLowerCase(loc).includes(term))
})

const systemChannels = computed(() =>
  [...filteredChannels.value.filter(c => c.kind === 'global' || c.kind === 'server')]
    .sort((a, b) => (a.kind === 'global' ? -1 : b.kind === 'global' ? 1 : 0))
)
const groupChannels = computed(() => filteredChannels.value.filter(c => c.kind === 'group'))
const dmChannels = computed(() => filteredChannels.value.filter(c => c.kind === 'dm'))

const visiblePacks = computed<ChatPack[]>(() =>
  messenger.packs.value.filter(p => p.kind === packTab.value && p.visible && p.items.some(item => !item.hidden))
)

const collectablePacks = computed<ChatPack[]>(() =>
  messenger.packs.value.filter(p => p.kind === packTab.value && !p.visible && !p.official)
)

// Helper for DM peer info (presence + avatar)
function dmPeerInfo(channel: ChatChannel): ChatPlayer | null {
  if (channel.kind !== 'dm') return null
  const meId = messenger.user.value?.id ?? site.user?.id ?? ''
  const parts = channel.id.split(':')
  const peerId = parts.length === 3 ? (parts[1] === meId ? parts[2] : parts[1]) : ''
  if (peerId && knownPlayers.value.has(peerId)) return knownPlayers.value.get(peerId) ?? null
  const msgs = messenger.messagesByChannel.value[channel.id] ?? []
  const peerMsg = [...msgs].reverse().find(m => m.senderId && m.senderId !== meId)
  if (peerMsg) {
    return {
      id: peerMsg.senderId,
      name: peerMsg.senderName,
      minecraftName: peerMsg.senderMinecraftName,
      chatNameStyle: peerMsg.senderChatNameStyle,
      handle: peerMsg.senderHandle,
      avatarUrl: peerMsg.senderAvatarUrl,
      skinUrl: peerMsg.senderSkinUrl,
    }
  }
  return null
}

function channelLastMessage(channelId: string): MessengerMessage | null {
  const list = messenger.messagesByChannel.value[channelId]
  return list && list.length > 0 ? list[list.length - 1] : null
}

function channelPreview(channelId: string): string {
  const msg = channelLastMessage(channelId)
  if (!msg) return site.t('Нет сообщений', 'No messages')
  if (msg.status === 'failed') return site.t('Не отправлено', 'Failed')
  if (msg.text.trim()) return msg.text.replace(/\s+/g, ' ').trim()
  const media = msg.parsedMedia ?? msg.pendingMedia
  if (!media) return site.t('Сообщение', 'Message')
  if (media.kind === 'image') return site.t('Изображение', 'Image')
  if (media.kind === 'link') return site.t('Ссылка', 'Link')
  if (media.kind === 'sticker' || media.kind === 'pack_sticker') return site.t('Стикер', 'Sticker')
  if (media.kind === 'pack_emoji' || media.kind === 'inline_emoji') return site.t('Эмодзи', 'Emoji')
  return site.t('Вложение', 'Attachment')
}

function formatShortTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return formatLocaleTime(iso, site.locale, { hour: '2-digit', minute: '2-digit' })
  }
  return formatLocaleDate(iso, site.locale, { day: '2-digit', month: '2-digit' })
}

function formatDayLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === today.toDateString()) return site.t('Сегодня', 'Today')
  if (date.toDateString() === yesterday.toDateString()) return site.t('Вчера', 'Yesterday')
  return formatLocaleDate(iso, site.locale, { day: 'numeric', month: 'long', year: 'numeric' })
}

function dayKey(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toDateString()
}

function isGrouped(index: number): boolean {
  if (index <= 0) return false
  const prev = messenger.messages.value[index - 1]
  const curr = messenger.messages.value[index]
  if (!prev || !curr) return false
  if (curr.status !== 'sent' || prev.status !== 'sent') return false
  if (prev.senderId !== curr.senderId) return false
  if (prev.originServerChannelId !== curr.originServerChannelId || Boolean(prev.importedFromServer) !== Boolean(curr.importedFromServer)) return false
  if (dayKey(prev.createdAt) !== dayKey(curr.createdAt)) return false
  const delta = Date.parse(curr.createdAt) - Date.parse(prev.createdAt)
  return Number.isFinite(delta) && delta >= 0 && delta < 5 * 60 * 1000
}

function showDayDivider(index: number): boolean {
  const curr = messenger.messages.value[index]
  if (!curr) return false
  if (index === 0) return true
  const prev = messenger.messages.value[index - 1]
  return !prev || dayKey(prev.createdAt) !== dayKey(curr.createdAt)
}

function isOwnMessage(msg: MessengerMessage): boolean {
  const meId = messenger.user.value?.id ?? site.user?.id
  return Boolean(meId && msg.senderId === meId)
}

function isOutgoingMessage(msg: MessengerMessage): boolean {
  const kind = messenger.activeChannel.value?.kind
  return (kind === 'dm' || kind === 'group') && isOwnMessage(msg)
}

function isMentioningMe(msg: MessengerMessage): boolean {
  if (!msg.text || isOwnMessage(msg)) return false
  const handle = (messenger.user.value?.handle ?? site.user?.handle ?? '').toLowerCase()
  const name = (messenger.user.value?.name ?? site.user?.name ?? '').toLowerCase()
  const matches = msg.text.matchAll(MENTION_TOKEN_RE)
  for (const m of matches) {
    const token = m[1].toLowerCase()
    if ((handle && token === handle) || (name && token === name)) return true
  }
  return false
}

function splitMentions(text: string, keyPrefix: string): TextSegment[] {
  const out: TextSegment[] = []
  let last = 0
  for (const match of text.matchAll(MENTION_TOKEN_RE)) {
    const start = match.index ?? 0
    if (start > last) {
      out.push({ kind: 'text', value: text.slice(last, start), key: `${keyPrefix}-t-${last}` })
    }
    out.push({ kind: 'mention', value: match[0], key: `${keyPrefix}-m-${start}` })
    last = start + match[0].length
  }
  if (last < text.length) {
    out.push({ kind: 'text', value: text.slice(last), key: `${keyPrefix}-t-${last}` })
  }
  return out
}

function messageSegments(msg: MessengerMessage): TextSegment[] {
  const text = msg.text
  if (!text) return []
  const media = msg.parsedMedia
  const spans: ChatInlineEmojiSpan[] | undefined =
    media?.kind === 'inline_emoji'
      ? media.inline
      : (media?.kind === 'image' ? media.inline : undefined)
  if (!spans || !spans.length) return splitMentions(text, msg.key)
  const ordered = [...spans].sort((a, b) => a.start - b.start)
  const segments: TextSegment[] = []
  let cursor = 0
  for (const span of ordered) {
    if (span.start < cursor || span.end > text.length || span.end <= span.start) continue
    if (span.start > cursor) {
      segments.push(...splitMentions(text.slice(cursor, span.start), `${msg.key}-s-${cursor}`))
    }
    segments.push({
      kind: 'emoji',
      value: text.slice(span.start, span.end),
      key: `${msg.key}-e-${span.start}-${span.itemId}`,
      url: chatPackItemUrl(span.itemId, msg.channelId, msg.id || undefined),
      label: span.itemName || text.slice(span.start, span.end),
    })
    cursor = span.end
  }
  if (cursor < text.length) {
    segments.push(...splitMentions(text.slice(cursor), `${msg.key}-end-${cursor}`))
  }
  return segments
}

function reactionDisplay(code: string): string {
  const normalized = code.trim().toLowerCase()
  const glyph = REACTION_GLYPHS.get(normalized)
  if (glyph) return glyph
  if (normalized.startsWith('sticker/')) return '#' + normalized.slice(8)
  return code
}

function reactionTitle(code: string): string {
  const normalized = code.trim().toLowerCase()
  return REACTION_LABELS.get(normalized) ?? code
}

function channelSubtitle(channel: ChatChannel): string {
  if (channel.kind === 'global') return site.t('Общий канал игроков', 'Shared channel for players')
  if (channel.kind === 'server') {
    if (messenger.serverStatus.value === 'absent') return site.t('Нужен вход на игровой сервер', 'Join a game server first')
    if (messenger.serverStatus.value === 'ambiguous') return site.t('Несколько активных серверов', 'Multiple active servers')
    return site.t('Локальный чат сервера', 'Local server chat')
  }
  if (channel.kind === 'group') {
    const access = channel.access === 'open'
      ? site.t('Открытая группа', 'Open group')
      : channel.access === 'request'
        ? site.t('По заявке', 'Request to join')
        : site.t('По приглашению', 'Invite only')
    return channel.memberCount ? `${access} / ${site.t(`Участников: ${channel.memberCount}`, `Members: ${channel.memberCount}`)}` : access
  }
  const peer = dmPeerInfo(channel)
  if (!peer) return site.t('Личная переписка', 'Direct message')
  const bits: string[] = []
  if (peer.handle) bits.push(`@${peer.handle}`)
  if (peer.online) bits.push(peer.serverName ? site.t(`В игре: ${peer.serverName}`, `In game: ${peer.serverName}`) : site.t('В игре', 'In game'))
  else bits.push(site.t('Не в сети', 'Offline'))
  return bits.join(' / ')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${site.t('Б', 'B')}`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} ${site.t('КиБ', 'KiB')}`
  return `${(bytes / (1024 * 1024)).toFixed(1)} ${site.t('МиБ', 'MiB')}`
}

// Player cache updater
watch(() => messenger.players.value, list => {
  if (!list.length) return
  const next = new Map(knownPlayers.value)
  for (const player of list) next.set(player.id, player)
  knownPlayers.value = next
})

// Scroll helpers
function scrollToBottom(behavior: ScrollBehavior = 'auto') {
  const el = scroller.value
  if (!el) return
  if (behavior === 'smooth') {
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  } else {
    el.scrollTop = el.scrollHeight
  }
  stickToBottom.value = true
  showScrollBottom.value = false
  scheduleReadCheck()
}

function schedulePinToBottom() {
  if (!stickToBottom.value || loadingOlderActive) return
  scrollToBottom('auto')
  window.cancelAnimationFrame(pinRafId)
  pinRafId = window.requestAnimationFrame(() => {
    pinRafId = 0
    if (stickToBottom.value && !loadingOlderActive) {
      scrollToBottom('auto')
    }
  })
}

function onStreamScroll() {
  const el = scroller.value
  if (!el || loadingOlderActive) return
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight
  stickToBottom.value = distance <= 48
  showScrollBottom.value = distance > 180
  scheduleReadCheck()
}

function onMediaLoad() {
  if (!stickToBottom.value || loadingOlderActive) return
  schedulePinToBottom()
}

function findMessageElement(messageId: string): HTMLElement | null {
  const el = scroller.value
  if (!el) return null
  return Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]')).find(node => node.dataset.messageId === messageId) ?? null
}

function canMarkReadNow(): boolean {
  if (readCheckBlocked.value) return false
  if (site.messengerView !== 'chats') return false
  if (!messenger.activeChannel.value) return false
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
  if (typeof window !== 'undefined' && window.matchMedia('(max-width: 959px)').matches && mobileView.value !== 'chat') return false
  return true
}

function isMessageAtOrBeforeRead(messageId: string): boolean {
  const channel = messenger.activeChannel.value
  if (!channel?.lastReadId) return false
  if (channel.lastReadId === messageId) return true
  const list = messenger.messages.value
  const candidateIdx = list.findIndex(m => m.id === messageId)
  const readIdx = list.findIndex(m => m.id === channel.lastReadId)
  return candidateIdx >= 0 && readIdx >= 0 && candidateIdx <= readIdx
}

function visibleReadCandidate(): string | null {
  const el = scroller.value
  if (!el) return null
  const confirmed = messenger.messages.value.filter(m => m.status === 'sent' && m.id)
  if (!confirmed.length) return null
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 64
  if (nearBottom) return confirmed[confirmed.length - 1].id
  const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'))
  const limit = el.getBoundingClientRect().bottom - 12
  let candidate: string | null = null
  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    if (rect.top > limit) break
    if (node.dataset.messageId) candidate = node.dataset.messageId
  }
  return candidate
}

async function maybeMarkRead() {
  if (!canMarkReadNow()) return
  const channel = messenger.activeChannel.value
  if (!channel) return
  const candidate = visibleReadCandidate()
  if (!candidate) return
  if (isMessageAtOrBeforeRead(candidate)) return
  if (readCandidateByChannel.get(channel.id) === candidate) return
  if ((readRetryAfterByChannel.get(channel.id) ?? 0) > Date.now()) return
  readCandidateByChannel.set(channel.id, candidate)
  const result = await messenger.markRead(channel.id, candidate)
  if (result) {
    readRetryAfterByChannel.delete(channel.id)
  } else {
    if (readCandidateByChannel.get(channel.id) === candidate) readCandidateByChannel.delete(channel.id)
    readRetryAfterByChannel.set(channel.id, Date.now() + 5_000)
  }
}

function scheduleReadCheck() {
  if (readCheckRaf) return
  readCheckRaf = window.requestAnimationFrame(() => {
    readCheckRaf = 0
    void maybeMarkRead()
  })
}

async function ensureMessageVisible(
  channelId: string,
  messageId: string,
  opts?: { highlight?: boolean; behavior?: ScrollBehavior }
): Promise<boolean> {
  if (messenger.activeChannelId.value !== channelId) messenger.select(channelId)
  let node = findMessageElement(messageId)
  if (!node && !messenger.messages.value.some(m => m.id === messageId)) {
    await messenger.loadAround(channelId, messageId)
    await nextTick()
    node = findMessageElement(messageId)
  }
  if (!node) return false
  stickToBottom.value = false
  node.scrollIntoView({ block: 'center', behavior: opts?.behavior ?? 'auto' })
  if (opts?.highlight !== false) {
    highlightedMessageId.value = messageId
    window.clearTimeout(highlightTimer)
    highlightTimer = window.setTimeout(() => {
      if (highlightedMessageId.value === messageId) highlightedMessageId.value = null
    }, 2400)
  }
  scheduleReadCheck()
  return true
}

async function scrollToMessage(channelId: string, messageId: string) {
  const ok = await ensureMessageVisible(channelId, messageId)
  if (!ok) site.note(site.t('Сообщение не найдено или недоступно.', 'Message was not found or is unavailable.'))
}

async function jumpToFirstUnread() {
  const channel = messenger.activeChannel.value
  if (!channel || !channel.firstUnreadId || jumpingUnread.value) return
  jumpingUnread.value = true
  readCheckBlocked.value = true
  try {
    const ok = await ensureMessageVisible(channel.id, channel.firstUnreadId)
    if (!ok) composerError.value = site.t('Не удалось найти первое непрочитанное сообщение.', 'Could not find the first unread message.')
  } finally {
    jumpingUnread.value = false
    readCheckBlocked.value = false
    scheduleReadCheck()
  }
}

function dmDisplayName(channel: ChatChannel): string {
  const peer = dmPeerInfo(channel)
  if (!peer) return channel.title
  return preferredChatName(peer.name, peer.minecraftName, peer.chatNameStyle) || channel.title
}

function messageAuthorName(msg: MessengerMessage): string {
  return preferredChatName(msg.senderName, msg.senderMinecraftName, msg.senderChatNameStyle)
}

function nameGlyphs(label: string, colors: NonNullable<MessengerMessage['senderNameColors']>, brightness = 1) {
  const glyphs = Array.from(label)
  if (colors.length < 2) return [{ glyph: label, color: sampleRoleColor(colors, 0, brightness) }]
  return glyphs.map((glyph, index) => ({
    glyph,
    color: sampleRoleColor(colors, index * 100 / Math.max(1, glyphs.length - 1), brightness),
  }))
}

function replyAuthorName(reply: ChatReplyPreview | null | undefined): string {
  if (!reply) return site.t('Ответ', 'Reply')
  return preferredChatName(reply.senderName, reply.senderMinecraftName, reply.senderChatNameStyle)
}

function startReply(msg: MessengerMessage) {
  const chId = messenger.activeChannelId.value
  if (!chId || msg.status !== 'sent' || !msg.id) return
  replyToByChannel.value = {
    ...replyToByChannel.value,
    [chId]: {
      id: msg.id,
      senderName: msg.senderName,
      senderMinecraftName: msg.senderMinecraftName,
      senderChatNameStyle: msg.senderChatNameStyle,
      text: msg.text.slice(0, 200),
    },
  }
  reactionPickerFor.value = null
  closeAttachmentMenu()
  void nextTick(() => composerInput.value?.focus())
}

function cancelReply() {
  const chId = messenger.activeChannelId.value
  if (!chId) return
  replyToByChannel.value = { ...replyToByChannel.value, [chId]: null }
}

function attachmentTarget(msg: MessengerMessage): { url: string; name: string; mime?: string; image: boolean } | null {
  const media = msg.parsedMedia
  if (!media || msg.status !== 'sent' || !msg.id) return null
  if (media.kind === 'image') {
    if (media.mime.startsWith('video/')) return null
    if (!isStickerImageSource(media.mime, media.name)) return null
    return { url: chatImageUrl(media.mediaId), name: media.name || 'image.png', mime: media.mime, image: true }
  }
  if (media.kind === 'pack_sticker' || media.kind === 'pack_emoji') {
    const label = media.itemName || (media.kind === 'pack_sticker' ? 'sticker' : 'emoji')
    return {
      url: chatPackItemUrl(media.itemId, msg.channelId, msg.id),
      name: label + '.png',
      mime: 'image/png',
      image: true,
    }
  }
  return null
}

function onAttachmentMenuPointerDown(event: PointerEvent) {
  if (!attachmentMenuEl.value?.contains(event.target as Node)) closeAttachmentMenu()
}

function onAttachmentMenuKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    closeAttachmentMenu()
  }
}

function onAttachmentMenuDismiss() {
  closeAttachmentMenu()
}

function onAttachmentMenuScroll(event: Event) {
  if (!attachmentMenuEl.value?.contains(event.target as Node)) closeAttachmentMenu()
}

function detachAttachmentMenuListeners() {
  window.removeEventListener('pointerdown', onAttachmentMenuPointerDown, true)
  window.removeEventListener('keydown', onAttachmentMenuKeydown, true)
  window.removeEventListener('resize', onAttachmentMenuDismiss)
  window.removeEventListener('scroll', onAttachmentMenuScroll, true)
}

function attachAttachmentMenuListeners() {
  window.addEventListener('pointerdown', onAttachmentMenuPointerDown, true)
  window.addEventListener('keydown', onAttachmentMenuKeydown, true)
  window.addEventListener('resize', onAttachmentMenuDismiss)
  window.addEventListener('scroll', onAttachmentMenuScroll, true)
}

function closeAttachmentMenu() {
  if (!attachmentMenu.value) return
  attachmentMenu.value = null
  detachAttachmentMenuListeners()
}

function openAttachmentMenu(event: MouseEvent, msg: MessengerMessage) {
  const target = attachmentTarget(msg)
  if (!target) return
  event.preventDefault()
  event.stopPropagation()
  const isPointer = event.clientX !== 0 || event.clientY !== 0
  const trigger = event.currentTarget as HTMLElement | null
  const rect = trigger?.getBoundingClientRect()
  const x = isPointer ? event.clientX : (rect?.left ?? 8) + 12
  const y = isPointer ? event.clientY : (rect?.bottom ?? 8) + 4
  closeAttachmentMenu()
  attachmentMenu.value = { x, y, channelId: msg.channelId, ...target }
  attachAttachmentMenuListeners()
  void nextTick(() => {
    const menu = attachmentMenuEl.value
    if (!menu || !attachmentMenu.value) return
    const bounds = menu.getBoundingClientRect()
    attachmentMenu.value.x = Math.max(8, Math.min(attachmentMenu.value.x, window.innerWidth - bounds.width - 8))
    attachmentMenu.value.y = Math.max(8, Math.min(attachmentMenu.value.y, window.innerHeight - bounds.height - 8))
    menu.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus({ preventScroll: true })
  })
}

async function makeStickerFromAttachment() {
  const menu = attachmentMenu.value
  if (!menu) return
  const channelId = menu.channelId
  const url = menu.url
  const name = menu.name
  const mime = menu.mime
  closeAttachmentMenu()
  try {
    const raw = await fetchImageFile(url, name, mime)
    const file = await prepareStickerSource(raw)
    emit('make-sticker', { file, channelId })
  } catch (err) {
    site.note(errorText(err))
  }
}

async function handleChatTarget() {
  const target = site.chatTarget
  if (!target || chatTargetBusy || target.nonce === handledChatTargetNonce) return
  chatTargetBusy = true
  try {
    let channel = messenger.channels.value.find(c => c.id === target.channelId)
    if (!channel) {
      if (messenger.loading.value) return
      await messenger.refresh()
      channel = messenger.channels.value.find(c => c.id === target.channelId)
      if (!channel) {
        handledChatTargetNonce = target.nonce
        site.clearChatTarget(target.nonce)
        site.note(site.t('Чат недоступен.', 'Chat is unavailable.'))
        return
      }
    }
    handledChatTargetNonce = target.nonce
    const wasActive = messenger.activeChannelId.value === target.channelId
    site.messengerView = 'chats'
    mobileView.value = 'chat'
    if (target.messageId) readCheckBlocked.value = true
    messenger.select(target.channelId)
    if (target.messageId) {
      stickToBottom.value = false
      try {
        const ok = await ensureMessageVisible(target.channelId, target.messageId)
        if (!ok) site.note(site.t('Сообщение не найдено или недоступно.', 'Message was not found or is unavailable.'))
      } finally {
        readCheckBlocked.value = false
        scheduleReadCheck()
      }
    } else if (wasActive) {
      await nextTick()
      if ((channel.unreadCount ?? 0) > 0 && channel.firstUnreadId) await jumpToFirstUnread()
    }
    site.clearChatTarget(target.nonce)
  } finally {
    chatTargetBusy = false
  }
}

function disconnectStreamObserver() {
  if (streamObserver) {
    streamObserver.disconnect()
    streamObserver = null
  }
}

watch([scroller, streamContent], ([el, content]) => {
  disconnectStreamObserver()
  if (!el) return
  if (typeof ResizeObserver !== 'undefined') {
    streamObserver = new ResizeObserver(() => {
      if (stickToBottom.value && !loadingOlderActive) {
        scrollToBottom('auto')
      }
    })
    streamObserver.observe(el)
    if (content) streamObserver.observe(content)
  }
  if (stickToBottom.value && !loadingOlderActive) {
    schedulePinToBottom()
  }
}, { immediate: true, flush: 'post' })

watch(() => messenger.activeChannelId.value, () => {
  reactionPickerFor.value = null
  packPopoverOpen.value = false
  closeAttachmentMenu()
  highlightedMessageId.value = null
  closeMention()
  composerError.value = ''
  const channel = messenger.activeChannel.value
  const target = site.chatTarget
  const hasExplicitTarget = Boolean(target && (target.messageId || target.channelId !== messenger.activeChannelId.value))
  const shouldJumpUnread = Boolean(channel && (channel.unreadCount ?? 0) > 0 && channel.firstUnreadId)
  stickToBottom.value = !shouldJumpUnread && !hasExplicitTarget
  showScrollBottom.value = false
  if (shouldJumpUnread && !hasExplicitTarget) {
    void nextTick(async () => {
      await nextTick()
      await jumpToFirstUnread()
    })
  } else if (!hasExplicitTarget) {
    readCheckBlocked.value = false
    void nextTick(() => schedulePinToBottom())
  }
  scheduleReadCheck()
})

watch(() => messenger.messages.value.length, (newLen, oldLen) => {
  if (newLen > oldLen && stickToBottom.value && !loadingOlderActive) {
    void nextTick(() => schedulePinToBottom())
  }
  if (newLen !== oldLen) void nextTick(() => scheduleReadCheck())
})

watch(
  () => [
    messenger.activeChannel.value?.lastReadId ?? '',
    messenger.activeChannel.value?.unreadCount ?? 0,
    messenger.activeChannel.value?.firstUnreadId ?? '',
  ],
  () => { void nextTick(() => scheduleReadCheck()) }
)

watch(
  () => [site.chatTarget?.nonce ?? 0, messenger.channels.value.length, messenger.loading.value],
  () => { void handleChatTarget() },
  { immediate: true }
)

// Actions
function openMessengerView(view: 'chats' | 'friends' | 'reports') {
  site.messengerView = view
  if (view !== 'chats') mobileView.value = 'chat'
}

watch(() => site.messengerView, view => {
  if (view !== 'chats') {
    mobileView.value = 'chat'
    closeAttachmentMenu()
  }
  scheduleReadCheck()
})

watch(mobileView, () => { scheduleReadCheck() })

function selectChannel(id: string) {
  const channel = messenger.channels.value.find(c => c.id === id)
  const wasActive = messenger.activeChannelId.value === id
  site.messengerView = 'chats'
  messenger.select(id)
  mobileView.value = 'chat'
  if (wasActive && channel && (channel.unreadCount ?? 0) > 0 && channel.firstUnreadId) {
    void nextTick(() => jumpToFirstUnread())
  }
}

function backToList() {
  mobileView.value = 'list'
}

async function loadOlderMessages() {
  const el = scroller.value
  const prevHeight = el?.scrollHeight ?? 0
  const prevTop = el?.scrollTop ?? 0
  loadingOlderActive = true
  stickToBottom.value = false
  try {
    await messenger.loadOlder()
    await nextTick()
    if (el) {
      el.scrollTop = prevTop + (el.scrollHeight - prevHeight)
      showScrollBottom.value = (el.scrollHeight - el.scrollTop - el.clientHeight) > 180
    }
  } finally {
    window.requestAnimationFrame(() => {
      loadingOlderActive = false
    })
  }
}

const loadingNewerHistory = ref(false)

async function loadNewerMessages() {
  const channel = messenger.activeChannel.value
  if (!channel || loadingNewerHistory.value) return
  loadingNewerHistory.value = true
  stickToBottom.value = false
  try {
    await messenger.loadNewer(channel.id)
    await nextTick()
    if (channel.id === messenger.activeChannelId.value) scheduleReadCheck()
  } finally {
    loadingNewerHistory.value = false
  }
}

function updateDraft(value: string) {
  const chId = messenger.activeChannelId.value
  if (!chId) return
  messenger.setDraft(chId, value)
  composerError.value = ''
  detectMentionTrigger()
}

function autoResize() {
  const el = composerInput.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`
}

function closeMention() {
  window.clearTimeout(mentionTimer)
  mentionOpen.value = false
  mentionQuery.value = ''
  mentionRange.value = null
  mentionIndex.value = 0
}

function detectMentionTrigger() {
  const el = composerInput.value
  const chId = messenger.activeChannelId.value
  if (!el || !chId || composerDisabled.value) {
    closeMention()
    return
  }
  const cursor = el.selectionStart ?? el.value.length
  const before = el.value.slice(0, cursor)
  const match = /(^|\s)@([A-Za-z0-9_]{0,16})$/.exec(before)
  if (!match) {
    closeMention()
    return
  }
  const term = match[2]
  const atStart = before.length - term.length - 1
  mentionRange.value = { start: atStart, end: cursor }
  mentionQuery.value = term
  mentionOpen.value = true
  mentionIndex.value = 0

  window.clearTimeout(mentionTimer)
  const reqId = ++mentionRequestId
  mentionLoading.value = true
  mentionTimer = window.setTimeout(async () => {
    const found = await messenger.searchPlayers(term)
    if (reqId !== mentionRequestId) return
    mentionResults.value = found
    mentionLoading.value = false
    if (mentionIndex.value >= found.length) mentionIndex.value = 0
  }, 140)
}

function insertMention(player: ChatPlayer) {
  const chId = messenger.activeChannelId.value
  const range = mentionRange.value
  if (!chId || !range) return
  const draft = currentDraft.value
  const handle = player.handle || player.minecraftName || player.name
  const insertion = `@${handle} `
  const next = draft.slice(0, range.start) + insertion + draft.slice(range.end)
  messenger.setDraft(chId, next)
  closeMention()
  void nextTick(() => {
    const el = composerInput.value
    if (!el) return
    const pos = range.start + insertion.length
    el.focus()
    el.setSelectionRange(pos, pos)
    autoResize()
  })
}

function onComposerKeydown(event: KeyboardEvent) {
  if (event.isComposing) return
  if (mentionOpen.value) {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMention()
      return
    }
    if (event.key === 'ArrowDown' && mentionResults.value.length) {
      event.preventDefault()
      mentionIndex.value = (mentionIndex.value + 1) % mentionResults.value.length
      return
    }
    if (event.key === 'ArrowUp' && mentionResults.value.length) {
      event.preventDefault()
      mentionIndex.value = (mentionIndex.value - 1 + mentionResults.value.length) % mentionResults.value.length
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && mentionResults.value[mentionIndex.value]) {
      event.preventDefault()
      insertMention(mentionResults.value[mentionIndex.value])
      return
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void submitMessage()
  }
}

function sanitizeEmojiToken(rawName: string): string {
  const clean = rawName
    .trim()
    .replace(/^:+|:+$/g, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return `:${clean || 'emoji'}:`
}

function buildInlineSpans(channelId: string, text: string): ChatSendInlineEmojiSpan[] {
  const tokens = inlineTokensByChannel.value[channelId] ?? []
  if (!tokens.length || !text) return []
  const byToken = new Map<string, InlineToken[]>()
  for (const entry of tokens) {
    const list = byToken.get(entry.token) ?? []
    list.push(entry)
    byToken.set(entry.token, list)
  }
  const spans: ChatSendInlineEmojiSpan[] = []
  let cursor = 0
  const tokenRe = /:[\p{L}\p{N}_-]{1,48}:/gu
  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0
    if (start < cursor) continue
    const list = byToken.get(match[0])
    if (!list || !list.length) continue
    const entry = list.shift()!
    const end = start + match[0].length
    spans.push({ start, end, packId: entry.packId, itemId: entry.itemId })
    cursor = end
    if (spans.length >= MAX_INLINE_EMOJIS) break
  }
  return spans
}

async function submitMessage() {
  const chId = messenger.activeChannelId.value
  if (!chId || !canSubmit.value) return
  composerError.value = ''

  const text = currentDraft.value
  const staged = stagedByChannel.value[chId] ?? null
  const inline = buildInlineSpans(chId, text)
  const replyToId = currentReply.value?.id ?? null

  let media: ChatSendMedia | null = null
  if (staged?.kind === 'image') {
    media = inline.length
      ? { kind: 'image', mediaId: staged.mediaId, inline }
      : { kind: 'image', mediaId: staged.mediaId }
  } else if (staged?.kind === 'link') {
    media = { kind: 'link', url: staged.url, ...(staged.name ? { name: staged.name } : {}) }
  } else if (staged?.kind === 'pack_sticker') {
    media = { kind: 'pack_sticker', packId: staged.packId, itemId: staged.itemId }
  } else if (inline.length) {
    media = { kind: 'inline_emoji', inline }
  }

  // Clear staged, inline, reply, and draft state before awaiting so double-send cannot reuse them
  stagedByChannel.value = { ...stagedByChannel.value, [chId]: null }
  inlineTokensByChannel.value = { ...inlineTokensByChannel.value, [chId]: [] }
  if (replyToId) {
    replyToByChannel.value = { ...replyToByChannel.value, [chId]: null }
  }
  if (messenger.drafts.value[chId] === text) {
    messenger.setDraft(chId, '')
  }
  packPopoverOpen.value = false
  closeMention()
  stickToBottom.value = true

  const sent = await messenger.send({ channelId: chId, text, media, replyToId })
  void nextTick(() => {
    autoResize()
    if (sent) schedulePinToBottom()
  })
}

function triggerFilePick() {
  if (composerDisabled.value || uploading.value) return
  fileInput.value?.click()
}

async function stageImageFile(file: File, chId: string): Promise<boolean> {
  composerError.value = ''

  if (file.size > chatMediaMaxBytes.value) {
    composerError.value = `Размер изображения не должен превышать ${formatLimit(chatMediaMaxBytes.value)}.`
    return false
  }

  const prev = stagedByChannel.value[chId]
  uploading.value = true
  try {
    const uploaded = await messenger.uploadMedia(file, chId, file.name)
    if (prev?.kind === 'image') {
      void messenger.deleteMedia(prev.mediaId)
    }
    stagedByChannel.value = {
      ...stagedByChannel.value,
      [chId]: {
        kind: 'image',
        mediaId: uploaded.id,
        name: uploaded.name,
        size: uploaded.size,
        url: chatImageUrl(uploaded.id),
      },
    }
    return true
  } catch (err) {
    composerError.value = errorText(err)
    if (err instanceof ApiError) {
      if (err.status === 413) void messenger.refresh()
      if (err.status === 415) {
        composerError.value = site.t('Неподдерживаемый формат изображения.', 'Unsupported image format.')
      }
    }
    return false
  } finally {
    uploading.value = false
  }
}

async function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const chId = messenger.activeChannelId.value
  if (!file || !chId) return
  await stageImageFile(file, chId)
}

function openDrivePicker() {
  const chId = messenger.activeChannelId.value
  if (!chId || !site.user || composerDisabled.value || uploading.value) return
  driveTargetChannelId.value = chId
  drivePickerError.value = ''
  packPopoverOpen.value = false
  closeMention()
  drivePickerOpen.value = true
}

async function onDriveFileSelected(item: DrivePickerFile) {
  const chId = driveTargetChannelId.value ?? messenger.activeChannelId.value
  if (!chId || drivePickerBusy.value || uploading.value) return
  drivePickerBusy.value = true
  drivePickerError.value = ''
  try {
    const file = await editorFile(item, {
      maxBytes: chatMediaMaxBytes.value,
    })
    const ok = await stageImageFile(file, chId)
    if (ok) {
      drivePickerOpen.value = false
      driveTargetChannelId.value = null
    } else if (composerError.value) {
      drivePickerError.value = composerError.value
    }
  } catch (err) {
    drivePickerError.value = errorText(err)
  } finally {
    drivePickerBusy.value = false
  }
}

async function clearStaged() {
  const chId = messenger.activeChannelId.value
  if (!chId) return
  const prev = stagedByChannel.value[chId]
  stagedByChannel.value = { ...stagedByChannel.value, [chId]: null }
  if (prev?.kind === 'image') {
    await messenger.deleteMedia(prev.mediaId)
  }
}

function openLinkModal() {
  const chId = messenger.activeChannelId.value
  if (!chId || composerDisabled.value) return
  dialogs.value?.openLink(payload => {
    const prev = stagedByChannel.value[chId]
    if (prev?.kind === 'image') void messenger.deleteMedia(prev.mediaId)
    stagedByChannel.value = {
      ...stagedByChannel.value,
      [chId]: { kind: 'link', url: payload.url, name: payload.name },
    }
  })
}

async function togglePackPopover() {
  if (!canUsePacks.value || composerDisabled.value) return
  packPopoverOpen.value = !packPopoverOpen.value
  if (packPopoverOpen.value && !messenger.packs.value.length) {
    await messenger.loadPacks()
  }
}

function pickPackItem(pack: ChatPack, item: ChatPackItem) {
  const chId = messenger.activeChannelId.value
  if (!chId) return
  if (pack.kind === 'sticker') {
    const prev = stagedByChannel.value[chId]
    if (prev?.kind === 'image') void messenger.deleteMedia(prev.mediaId)
    stagedByChannel.value = {
      ...stagedByChannel.value,
      [chId]: {
        kind: 'pack_sticker',
        packId: pack.id,
        itemId: item.id,
        label: item.name,
        packName: pack.name,
        url: chatPackItemUrl(item.id),
      },
    }
    packPopoverOpen.value = false
    return
  }

  // Emoji: insert token into draft and record inline span metadata
  const existing = inlineTokensByChannel.value[chId] ?? []
  if (existing.length >= MAX_INLINE_EMOJIS) {
    composerError.value = 'В сообщении разрешено до 24 эмодзи из наборов.'
    return
  }
  const token = sanitizeEmojiToken(item.name)
  const draft = currentDraft.value
  const spacer = draft && !/\s$/.test(draft) ? ' ' : ''
  const next = draft + spacer + token + ' '
  messenger.setDraft(chId, next)
  inlineTokensByChannel.value = {
    ...inlineTokensByChannel.value,
    [chId]: [
      ...existing,
      { token, packId: pack.id, itemId: item.id, packName: pack.name, itemName: item.name },
    ],
  }
  void nextTick(() => {
    composerInput.value?.focus()
    autoResize()
  })
}

async function toggleReaction(msg: MessengerMessage, code: string) {
  // Reactions strictly allowed only on existing confirmed messages with a server ID
  if (!canSend.value || msg.status !== 'sent' || !msg.id) return
  reactionPickerFor.value = null
  await messenger.react(msg.id, code)
}

async function retryMessage(msg: MessengerMessage) {
  await messenger.retry(msg.key, msg.channelId)
}

function discardMessage(msg: MessengerMessage) {
  messenger.discardPending(msg.key, msg.channelId)
}

// Dialog handlers
async function handleSearchPlayers(query: string) {
  await messenger.searchPlayers(query)
}

async function handleOpenDm(userId: string) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const channel = await messenger.openDirect(userId)
    if (channel) {
      site.messengerView = 'chats'
      mobileView.value = 'chat'
      dialogs.value?.closeAll()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || site.t('Не удалось открыть переписку.', 'Could not open direct message.'))
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleCreateGroup(payload: { title: string; access: ChatGroupAccess; members: string[]; fullHistory: boolean }) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const channel = await messenger.createGroup(payload)
    if (channel) {
      mobileView.value = 'chat'
      dialogs.value?.closeAll()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось создать группу.')
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleLoadGroups() {
  await messenger.loadGroups()
}

async function handleJoinGroup(groupId: string) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const res = await messenger.joinGroup(groupId)
    if (!res) {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось вступить в группу.')
      return
    }
    await messenger.loadGroups()
    if (res.requested) {
      dialogs.value?.setFeedback('', 'Заявка на вступление отправлена владельцу.')
    } else {
      messenger.select(groupId)
      mobileView.value = 'chat'
      dialogs.value?.closeAll()
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function openManageActiveGroup() {
  const ch = messenger.activeChannel.value
  if (!ch || ch.kind !== 'group') return
  dialogs.value?.openManageGroup()
  await messenger.getGroupDetails(ch.id)
}

async function handleUpdateGroup(payload: { id: string; title: string; access: ChatGroupAccess; fullHistory: boolean }) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const updated = await messenger.updateGroup(payload.id, {
      title: payload.title,
      access: payload.access,
      fullHistory: payload.fullHistory,
    })
    if (updated) dialogs.value?.setFeedback('', 'Настройки группы сохранены.')
    else dialogs.value?.setFeedback(messenger.error.value || 'Не удалось сохранить настройки.')
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleInviteMembers(payload: { id: string; members: string[] }) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const members = await messenger.inviteToGroup(payload.id, payload.members)
    if (members) {
      dialogs.value?.setFeedback('', 'Приглашение отправлено.')
      void messenger.refresh()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось пригласить игрока.')
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleApproveRequest(payload: { id: string; userId: string }) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const updated = await messenger.approveGroupRequest(payload.id, payload.userId)
    if (updated) {
      dialogs.value?.setFeedback('', 'Заявка одобрена.')
      void messenger.refresh()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось одобрить заявку.')
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleRejectRequest(payload: { id: string; userId: string }) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const updated = await messenger.rejectGroupRequest(payload.id, payload.userId)
    if (updated) {
      dialogs.value?.setFeedback('', 'Заявка отклонена.')
      void messenger.refresh()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось отклонить заявку.')
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleRemoveMember(payload: { id: string; userId: string }) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const updated = await messenger.removeGroupMember(payload.id, payload.userId)
    if (updated) {
      dialogs.value?.setFeedback('', 'Участник удален из группы.')
      void messenger.refresh()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось удалить участника.')
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleLeaveGroup(groupId: string) {
  dialogs.value?.setBusy(true)
  dialogs.value?.setFeedback()
  try {
    const ok = await messenger.leaveGroup(groupId)
    if (ok) {
      mobileView.value = 'list'
      dialogs.value?.closeAll()
    } else {
      dialogs.value?.setFeedback(messenger.error.value || 'Не удалось выйти из группы.')
    }
  } finally {
    dialogs.value?.setBusy(false)
  }
}

async function handleCollectPack(packId: string, added: boolean) {
  await messenger.collectPack(packId, added)
}

function onDocumentVisibilityChange() {
  if (document.visibilityState !== 'hidden') scheduleReadCheck()
}

function updateVisualViewport() {
  const vv = window.visualViewport
  if (!vv) {
    keyboardOpen.value = false
    visualViewportHeight.value = null
    return
  }
  const obscured = Math.max(0, Math.round(window.innerHeight - vv.height))
  const isOpen = obscured > 80
  keyboardOpen.value = isOpen
  visualViewportHeight.value = isOpen ? Math.max(220, Math.round(vv.height)) : null
  if (isOpen && stickToBottom.value && !loadingOlderActive) {
    schedulePinToBottom()
  }
}

function onComposerFocus() {
  updateVisualViewport()
  detectMentionTrigger()
  if (stickToBottom.value && !loadingOlderActive) {
    window.clearTimeout(focusPinTimer)
    focusPinTimer = window.setTimeout(() => {
      focusPinTimer = 0
      if (stickToBottom.value && !loadingOlderActive) schedulePinToBottom()
    }, 180)
  }
}

onMounted(() => {
  void messenger.searchPlayers('')
  if (canUsePacks.value) {
    void messenger.loadPacks()
  }
  updateVisualViewport()
  window.visualViewport?.addEventListener('resize', updateVisualViewport)
  window.visualViewport?.addEventListener('scroll', updateVisualViewport)
  document.addEventListener('visibilitychange', onDocumentVisibilityChange)
  window.addEventListener('focus', onDocumentVisibilityChange)
  scheduleReadCheck()
})

onBeforeUnmount(() => {
  window.clearTimeout(mentionTimer)
  window.clearTimeout(focusPinTimer)
  window.clearTimeout(highlightTimer)
  window.cancelAnimationFrame(pinRafId)
  window.cancelAnimationFrame(readCheckRaf)
  detachAttachmentMenuListeners()
  window.visualViewport?.removeEventListener('resize', updateVisualViewport)
  window.visualViewport?.removeEventListener('scroll', updateVisualViewport)
  document.removeEventListener('visibilitychange', onDocumentVisibilityChange)
  window.removeEventListener('focus', onDocumentVisibilityChange)
  disconnectStreamObserver()
})
</script>

<template>
  <section
    class="messenger-shell"
    :data-mobile-view="mobileView"
    :data-keyboard-open="keyboardOpen ? 'true' : undefined"
    :style="visualViewportHeight ? { '--messenger-vv-height': `${visualViewportHeight}px` } : undefined"
    :aria-label="site.t('Чаты MediaChat', 'MediaChat Chats')"
  >
    <div v-if="messenger.error.value" class="messenger-banner" role="alert">
      <p>{{ messenger.error.value }}</p>
      <button type="button" class="msg-btn-secondary msg-btn-compact" @click="messenger.refresh()">
        <RefreshCw :size="13" aria-hidden="true" />{{ site.t('Повторить', 'Retry') }}
      </button>
    </div>

    <div class="messenger-frame">
      <!-- Left sidebar: channel list -->
      <aside class="messenger-sidebar" :aria-label="site.t('Список чатов', 'Chat list')">
        <header class="messenger-sidebar-head">
          <div class="messenger-sidebar-title">
            <h1>{{ site.t('Чаты', 'Chats') }}</h1>
            <div class="messenger-sidebar-status">
              <span class="messenger-live-pill" :class="connectionMeta.cls" role="status">
                <span class="messenger-live-dot" aria-hidden="true" />
                {{ connectionMeta.label }}
              </span>
              <button
                type="button"
                class="msg-btn-icon"
                :disabled="messenger.loading.value"
                :aria-label="site.t('Обновить чаты', 'Refresh chats')"
                :title="site.t('Обновить', 'Refresh')"
                @click="messenger.refresh()"
              >
                <RefreshCw :size="15" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div class="messenger-view-tabs" role="group" :aria-label="site.t('Разделы чатов', 'Chat sections')">
            <button
              type="button"
              :aria-pressed="site.messengerView === 'chats'"
              :class="{ 'is-active': site.messengerView === 'chats' }"
              @click="openMessengerView('chats')"
            >
              <MessageSquare :size="14" aria-hidden="true" />
              <span>{{ site.t('Чаты', 'Chats') }}</span>
            </button>
            <button
              type="button"
              :aria-pressed="site.messengerView === 'friends'"
              :class="{ 'is-active': site.messengerView === 'friends' }"
              @click="openMessengerView('friends')"
            >
              <UserCheck :size="14" aria-hidden="true" />
              <span>{{ site.t('Друзья', 'Friends') }}</span>
              <span v-if="incomingRequests" class="messenger-badge">{{ incomingRequests }}</span>
            </button>
            <button
              type="button"
              :aria-pressed="site.messengerView === 'reports'"
              :class="{ 'is-active': site.messengerView === 'reports' }"
              @click="openMessengerView('reports')"
            >
              <Flag :size="14" aria-hidden="true" />
              <span>{{ site.t('Жалобы', 'Reports') }}</span>
            </button>
          </div>

          <template v-if="site.messengerView === 'chats'">
            <label class="messenger-search">
              <Search :size="15" aria-hidden="true" />
              <input v-model="channelQuery" type="search" :placeholder="site.t('Поиск', 'Search')">
            </label>

            <div class="messenger-quick-actions">
              <button
                v-if="canSend"
                type="button"
                class="msg-btn-secondary"
                @click="dialogs?.openDm()"
              >
                <MessageSquare :size="14" aria-hidden="true" />{{ site.t('Написать', 'Message') }}
              </button>
              <button
                type="button"
                class="msg-btn-secondary"
                @click="dialogs?.openBrowseGroups()"
              >
                <Search :size="14" aria-hidden="true" />{{ site.t('Группы', 'Groups') }}
              </button>
              <button
                v-if="canCreateGroup"
                type="button"
                class="msg-btn-secondary"
                @click="dialogs?.openCreateGroup()"
              >
                <Plus :size="14" aria-hidden="true" />{{ site.t('Создать', 'New') }}
              </button>
            </div>
          </template>
        </header>

        <div class="messenger-channel-scroll">
          <p v-if="messenger.loading.value && !messenger.channels.value.length" class="messenger-empty" role="status">
            {{ site.t('Загружаем чаты', 'Loading chats') }}
          </p>

          <template v-else-if="filteredChannels.length">
            <section v-if="systemChannels.length" class="messenger-group-section" :aria-label="site.t('Каналы', 'Channels')">
              <div class="messenger-section-label"><span>{{ site.t('Каналы', 'Channels') }}</span></div>
              <button
                v-for="ch in systemChannels"
                :key="ch.id"
                type="button"
                class="messenger-channel-item"
                :class="{ 'is-active': site.messengerView === 'chats' && messenger.activeChannelId.value === ch.id, 'has-unread': (ch.unreadCount ?? 0) > 0 }"
                :aria-current="site.messengerView === 'chats' && messenger.activeChannelId.value === ch.id ? 'true' : undefined"
                @click="selectChannel(ch.id)"
              >
                <span class="messenger-channel-icon" aria-hidden="true">
                  <Globe v-if="ch.kind === 'global'" :size="17" />
                  <Server v-else :size="17" />
                  <span
                    v-if="ch.kind === 'server'"
                    class="messenger-presence-dot"
                    :class="{ 'is-online': messenger.serverStatus.value === 'active' || messenger.serverStatus.value === 'legacy' }"
                  />
                </span>
                <span class="messenger-channel-copy">
                  <span class="messenger-channel-top">
                    <span class="messenger-channel-name">{{ ch.title }}</span>
                    <span
                      v-if="(ch.unreadCount ?? 0) > 0"
                      class="messenger-badge"
                      :aria-label="site.t(`Непрочитанных: ${ch.unreadCount}`, `Unread: ${ch.unreadCount}`)"
                    >{{ (ch.unreadCount ?? 0) > 99 ? '99+' : ch.unreadCount }}</span>
                    <span v-else-if="channelLastMessage(ch.id)" class="messenger-channel-time">
                      {{ formatShortTime(channelLastMessage(ch.id)!.createdAt) }}
                    </span>
                  </span>
                  <span class="messenger-channel-preview">{{ channelPreview(ch.id) }}</span>
                </span>
              </button>
            </section>

            <section v-if="groupChannels.length" class="messenger-group-section" :aria-label="site.t('Группы', 'Groups')">
              <div class="messenger-section-label">
                <span>{{ site.t('Группы', 'Groups') }}</span>
                <span>{{ groupChannels.length }}</span>
              </div>
              <button
                v-for="ch in groupChannels"
                :key="ch.id"
                type="button"
                class="messenger-channel-item"
                :class="{ 'is-active': site.messengerView === 'chats' && messenger.activeChannelId.value === ch.id, 'has-unread': (ch.unreadCount ?? 0) > 0 }"
                :aria-current="site.messengerView === 'chats' && messenger.activeChannelId.value === ch.id ? 'true' : undefined"
                @click="selectChannel(ch.id)"
              >
                <span class="messenger-channel-icon" aria-hidden="true">
                  <Users :size="17" />
                </span>
                <span class="messenger-channel-copy">
                  <span class="messenger-channel-top">
                    <span class="messenger-channel-name">{{ ch.title }}</span>
                    <span
                      v-if="(ch.unreadCount ?? 0) > 0"
                      class="messenger-badge"
                      :aria-label="site.t(`Непрочитанных: ${ch.unreadCount}`, `Unread: ${ch.unreadCount}`)"
                    >{{ (ch.unreadCount ?? 0) > 99 ? '99+' : ch.unreadCount }}</span>
                    <span v-else-if="ch.isOwner && ch.requestCount" class="messenger-badge" :title="site.t(`Заявок: ${ch.requestCount}`, `Requests: ${ch.requestCount}`)">
                      {{ ch.requestCount }}
                    </span>
                    <span v-else-if="channelLastMessage(ch.id)" class="messenger-channel-time">
                      {{ formatShortTime(channelLastMessage(ch.id)!.createdAt) }}
                    </span>
                  </span>
                  <span class="messenger-channel-preview">{{ channelPreview(ch.id) }}</span>
                </span>
              </button>
            </section>

            <section v-if="dmChannels.length" class="messenger-group-section" :aria-label="site.t('Личные сообщения', 'Direct messages')">
              <div class="messenger-section-label">
                <span>{{ site.t('Личные', 'Direct') }}</span>
                <span>{{ dmChannels.length }}</span>
              </div>
              <button
                v-for="ch in dmChannels"
                :key="ch.id"
                type="button"
                class="messenger-channel-item"
                :class="{ 'is-active': site.messengerView === 'chats' && messenger.activeChannelId.value === ch.id, 'has-unread': (ch.unreadCount ?? 0) > 0 }"
                :aria-current="site.messengerView === 'chats' && messenger.activeChannelId.value === ch.id ? 'true' : undefined"
                @click="selectChannel(ch.id)"
              >
                <span class="messenger-channel-icon" aria-hidden="true">
                  <MessengerAvatar
                    :name="dmDisplayName(ch)"
                    :avatar-url="dmPeerInfo(ch)?.avatarUrl"
                    :skin-url="dmPeerInfo(ch)?.skinUrl"
                    :size="32"
                  />
                  <span
                    class="messenger-presence-dot"
                    :class="{ 'is-online': Boolean(dmPeerInfo(ch)?.online) }"
                  />
                </span>
                <span class="messenger-channel-copy">
                  <span class="messenger-channel-top">
                    <span class="messenger-channel-name">{{ dmDisplayName(ch) }}</span>
                    <span
                      v-if="(ch.unreadCount ?? 0) > 0"
                      class="messenger-badge"
                      :aria-label="site.t(`Непрочитанных: ${ch.unreadCount}`, `Unread: ${ch.unreadCount}`)"
                    >{{ (ch.unreadCount ?? 0) > 99 ? '99+' : ch.unreadCount }}</span>
                    <span v-else-if="channelLastMessage(ch.id)" class="messenger-channel-time">
                      {{ formatShortTime(channelLastMessage(ch.id)!.createdAt) }}
                    </span>
                  </span>
                  <span class="messenger-channel-preview">{{ channelPreview(ch.id) }}</span>
                </span>
              </button>
            </section>
          </template>

          <p v-else class="messenger-empty">
            {{ channelQuery.trim() ? site.t('По запросу чаты не найдены.', 'No matching chats.') : site.t('Чатов пока нет.', 'No chats yet.') }}
          </p>
        </div>
      </aside>

      <!-- Right active conversation pane -->
      <section class="messenger-main" :aria-label="site.messengerView === 'friends' ? site.t('Друзья', 'Friends') : (site.messengerView === 'reports' ? site.t('Жалобы и обращения', 'Reports and appeals') : site.t('Активная беседа', 'Active conversation'))">
        <template v-if="site.messengerView !== 'chats'">
          <header class="messenger-chat-head messenger-back-bar">
            <div class="messenger-chat-head-left">
              <button
                type="button"
                class="msg-btn-icon messenger-back-btn"
                :aria-label="site.t('К списку чатов', 'Back to chats')"
                @click="backToList"
              >
                <ChevronLeft :size="20" aria-hidden="true" />
              </button>
              <div class="messenger-chat-meta">
                <h2>{{ site.messengerView === 'friends' ? site.t('Друзья', 'Friends') : site.t('Жалобы и обращения', 'Reports and appeals') }}</h2>
              </div>
            </div>
          </header>
          <Community
            :key="site.messengerView + ':' + (site.user?.id || '')"
            :view="site.messengerView"
            embedded
            @changed="emit('changed')"
            @open-admin="site.page = 'admin'"
            @open-dm="handleOpenDm"
            @counts="incomingRequests = $event.incoming"
          />
        </template>
        <template v-else-if="messenger.activeChannel.value">
          <header class="messenger-chat-head">
            <div class="messenger-chat-head-left">
              <button
                type="button"
                class="msg-btn-icon messenger-back-btn"
                :aria-label="site.t('К списку чатов', 'Back to chats')"
                @click="backToList"
              >
                <ChevronLeft :size="20" aria-hidden="true" />
              </button>
              <span class="messenger-channel-icon" aria-hidden="true">
                <Globe v-if="messenger.activeChannel.value.kind === 'global'" :size="17" />
                <Server v-else-if="messenger.activeChannel.value.kind === 'server'" :size="17" />
                <Users v-else-if="messenger.activeChannel.value.kind === 'group'" :size="17" />
                <MessengerAvatar
                  v-else
                  :name="dmDisplayName(messenger.activeChannel.value)"
                  :avatar-url="dmPeerInfo(messenger.activeChannel.value)?.avatarUrl"
                  :skin-url="dmPeerInfo(messenger.activeChannel.value)?.skinUrl"
                  :size="32"
                />
              </span>
              <div class="messenger-chat-meta">
                <h2>
                  {{
                    messenger.activeChannel.value.kind === 'dm'
                      ? dmDisplayName(messenger.activeChannel.value)
                      : messenger.activeChannel.value.title
                  }}
                </h2>
                <div class="messenger-chat-sub">
                  <span>{{ channelSubtitle(messenger.activeChannel.value) }}</span>
                </div>
              </div>
            </div>
            <div class="messenger-chat-head-actions">
              <button
                v-if="activeUnreadCount > 0"
                type="button"
                class="msg-btn-secondary msg-btn-compact messenger-unread-jump"
                :disabled="jumpingUnread || !activeFirstUnreadId"
                :aria-label="site.t(`Перейти к непрочитанным: ${activeUnreadCount}`, `Jump to unread: ${activeUnreadCount}`)"
                :title="site.t(`Непрочитанных: ${activeUnreadCount}`, `Unread: ${activeUnreadCount}`)"
                @click="jumpToFirstUnread"
              >
                <ArrowDown :size="14" aria-hidden="true" />
                <span>{{ site.t(`Непрочитанные: ${activeUnreadCount}`, `Unread: ${activeUnreadCount}`) }}</span>
              </button>
              <button
                v-if="messenger.activeChannel.value.kind === 'group'"
                type="button"
                class="msg-btn-secondary msg-btn-compact"
                :aria-label="messenger.activeChannel.value.isOwner ? site.t('Настройки группы', 'Group settings') : site.t('Участники группы', 'Group members')"
                :title="messenger.activeChannel.value.isOwner ? site.t('Настройки группы', 'Group settings') : site.t('Участники группы', 'Group members')"
                @click="openManageActiveGroup"
              >
                <Settings2 :size="14" aria-hidden="true" />
                <span>{{ messenger.activeChannel.value.isOwner ? site.t('Настройки', 'Settings') : site.t('Участники', 'Members') }}</span>
              </button>
            </div>
          </header>

          <div v-if="serverBlocked" class="messenger-banner is-warn" style="margin:10px 14px 0" role="status">
            <p>{{ serverStatusText }}</p>
          </div>

          <div class="messenger-stream-wrap">
            <div ref="scroller" class="messenger-stream" @scroll.passive="onStreamScroll" @load.capture="onMediaLoad">
              <div ref="streamContent" class="messenger-stream-content">
                <button
                  v-if="messenger.hasOlder.value && messenger.messages.value.length"
                  type="button"
                  class="msg-btn-secondary msg-btn-compact messenger-load-older"
                  :disabled="messenger.loadingOlder.value"
                  @click="loadOlderMessages"
                >
                  {{ messenger.loadingOlder.value ? site.t('Загружаем', 'Loading') : site.t('Загрузить ранние сообщения', 'Load older messages') }}
                </button>

              <div v-if="messenger.loading.value && !messenger.messages.value.length" class="messenger-empty" role="status">
                <strong>{{ site.t('Загружаем историю', 'Loading history') }}</strong>
              </div>
              <div v-else-if="!messenger.messages.value.length" class="messenger-empty">
                <MessageSquare :size="28" aria-hidden="true" />
                <strong>{{ site.t('Пока тихо', 'No messages yet') }}</strong>
                <p>
                  {{
                    serverBlocked
                      ? site.t('Войдите на игровой сервер, чтобы писать в локальный чат.', 'Join a game server to send local chat messages.')
                      : site.t('Напишите первое сообщение в этом чате.', 'Write the first message in this chat.')
                  }}
                </p>
              </div>

              <template v-else>
                <template v-for="(msg, index) in messenger.messages.value" :key="msg.key">
                  <div v-if="showDayDivider(index)" class="messenger-day-divider">
                    <span>{{ formatDayLabel(msg.createdAt) }}</span>
                  </div>

                  <div
                    v-if="msg.id && msg.id === activeFirstUnreadId"
                    class="messenger-unread-divider"
                    role="separator"
                    :aria-label="site.t('Начало непрочитанных', 'Start of unread messages')"
                  >
                    <span>{{ site.t('Непрочитанные', 'Unread') }}</span>
                  </div>

                  <article
                    class="messenger-msg"
                    :data-message-id="msg.id || undefined"
                    :class="{
                      'is-outgoing': isOutgoingMessage(msg),
                      'is-grouped': isGrouped(index),
                      'is-pending': msg.status === 'sending',
                      'is-failed': msg.status === 'failed',
                      'is-mention': isMentioningMe(msg),
                      'is-highlighted': highlightedMessageId === msg.id,
                      'has-picker': reactionPickerFor === msg.key,
                    }"
                  >
                    <div v-if="!isGrouped(index)" class="messenger-msg-avatar">
                      <MessengerAvatar
                        :name="messageAuthorName(msg)"
                        :avatar-url="msg.senderAvatarUrl"
                        :skin-url="msg.senderSkinUrl"
                        :size="34"
                      />
                    </div>
                    <div v-else class="messenger-msg-time-gutter">
                      {{ formatShortTime(msg.createdAt) }}
                    </div>

                    <div class="messenger-msg-body">
                      <div v-if="!isGrouped(index)" class="messenger-msg-head">
                        <span class="messenger-msg-author"><span v-for="(part, index) in nameGlyphs(messageAuthorName(msg), msg.senderNameColors ?? [])" :key="index" :style="msg.senderNameColors?.length ? { color: part.color } : undefined">{{ part.glyph }}</span></span>
                        <span v-if="msg.senderHandle" class="messenger-msg-handle"><span v-for="(part, index) in nameGlyphs('@' + msg.senderHandle, msg.senderNameColors ?? [], 0.8)" :key="index" :style="msg.senderNameColors?.length ? { color: part.color } : undefined">{{ part.glyph }}</span></span>
                        <span v-if="msg.originServerName" class="messenger-msg-handle">
                          {{ msg.importedFromServer ? site.t(`Импортировано из ${msg.originServerName}`, `Imported from ${msg.originServerName}`) : msg.originServerName }}
                        </span>
                        <time class="messenger-msg-time" :datetime="msg.createdAt">
                          {{ formatShortTime(msg.createdAt) }}
                        </time>
                      </div>

                      <button
                        v-if="msg.reply || msg.replyToId"
                        type="button"
                        class="messenger-msg-reply"
                        :disabled="!msg.reply"
                        :aria-label="msg.reply ? site.t(`Перейти к сообщению от ${replyAuthorName(msg.reply)}`, `Go to message from ${replyAuthorName(msg.reply)}`) : undefined"
                        @click="msg.reply && scrollToMessage(msg.channelId, msg.reply.id)"
                      >
                        <Reply :size="13" aria-hidden="true" />
                        <span class="messenger-msg-reply-copy">
                          <strong>{{ replyAuthorName(msg.reply) }}</strong>
                          <span>{{ msg.reply?.text || site.t('Сообщение недоступно', 'Message unavailable') }}</span>
                        </span>
                      </button>

                      <p v-if="msg.text" class="messenger-msg-text">
                        <template v-for="seg in messageSegments(msg)" :key="seg.key">
                          <span v-if="seg.kind === 'mention'" class="messenger-inline-mention">{{ seg.value }}</span>
                          <img
                            v-else-if="seg.kind === 'emoji' && seg.url"
                            :src="seg.url"
                            :alt="seg.label || seg.value"
                            :title="seg.label || seg.value"
                            class="messenger-inline-emoji"
                            loading="lazy"
                          >
                          <template v-else>{{ seg.value }}</template>
                        </template>
                      </p>

                      <div
                        v-if="msg.parsedMedia || msg.pendingMedia"
                        class="messenger-attach-wrap"
                        @contextmenu="openAttachmentMenu($event, msg)"
                      >
                        <MessengerAttachment
                          :channel-id="msg.channelId"
                          :message-id="msg.id || undefined"
                          :attachment="msg.parsedMedia"
                          :pending-media="msg.pendingMedia"
                          @open-image="dialogs?.openLightbox($event)"
                        />
                      </div>

                      <!-- Reactions only on confirmed existing messages -->
                      <div
                        v-if="msg.status === 'sent' && msg.id && msg.reactions.length"
                        class="messenger-reactions"
                      >
                        <button
                          v-for="reaction in msg.reactions"
                          :key="reaction.emoji"
                          type="button"
                          class="messenger-reaction-chip"
                          :class="{ 'is-mine': reaction.me }"
                          :disabled="!canSend"
                          :aria-pressed="reaction.me"
                          :aria-label="`${reactionTitle(reaction.emoji)}: ${reaction.count}`"
                          :title="reactionTitle(reaction.emoji)"
                          @click="toggleReaction(msg, reaction.emoji)"
                        >
                          <span>{{ reactionDisplay(reaction.emoji) }}</span>
                          <span>{{ reaction.count }}</span>
                        </button>
                      </div>

                      <div v-if="msg.status === 'sending'" class="messenger-msg-status" role="status">
                        {{ site.t('Отправляется', 'Sending') }}
                      </div>
                      <div v-else-if="msg.status === 'failed'" class="messenger-msg-status is-error" role="alert">
                        <span>{{ msg.error || site.t('Не удалось отправить сообщение.', 'Failed to send message.') }}</span>
                        <button type="button" class="msg-btn-secondary msg-btn-compact" @click="retryMessage(msg)">
                          <RotateCcw :size="12" aria-hidden="true" />{{ site.t('Повторить', 'Retry') }}
                        </button>
                        <button type="button" class="msg-btn-danger msg-btn-compact" @click="discardMessage(msg)">
                          <Trash2 :size="12" aria-hidden="true" />{{ site.t('Удалить', 'Delete') }}
                        </button>
                      </div>
                    </div>

                    <!-- Reaction bar strictly for confirmed messages -->
                    <div v-if="msg.status === 'sent' && msg.id && canSend" class="messenger-msg-tools">
                      <template v-if="reactionPickerFor === msg.key">
                        <button
                          v-for="item in QUICK_REACTIONS"
                          :key="item.code"
                          type="button"
                          class="messenger-tool-btn"
                          :aria-label="`Реакция ${item.label}`"
                          :title="item.label"
                          @click="toggleReaction(msg, item.code)"
                        >
                          {{ item.glyph }}
                        </button>
                        <button
                          type="button"
                          class="messenger-tool-btn"
                          aria-label="Закрыть реакции"
                          @click="reactionPickerFor = null"
                        >
                          <X :size="13" aria-hidden="true" />
                        </button>
                      </template>
                      <template v-else>
                        <button
                          type="button"
                          class="messenger-tool-btn"
                          :aria-label="site.t('Ответить', 'Reply')"
                          :title="site.t('Ответить', 'Reply')"
                          @click="startReply(msg)"
                        >
                          <Reply :size="14" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          class="messenger-tool-btn"
                          aria-label="Добавить реакцию"
                          title="Реакция"
                          @click="reactionPickerFor = msg.key"
                        >
                          <Smile :size="14" aria-hidden="true" />
                        </button>
                      </template>
                    </div>
                  </article>
                </template>
              </template>
                <button
                  v-if="messenger.hasNewer.value"
                  type="button"
                  class="msg-btn-secondary msg-btn-compact messenger-load-older"
                  :disabled="loadingNewerHistory"
                  @click="loadNewerMessages"
                >
                  {{ loadingNewerHistory ? site.t('Загружаем', 'Loading') : site.t('Загрузить следующие сообщения', 'Load newer messages') }}
                </button>
              </div>
            </div>

            <button
              v-if="showScrollBottom"
              type="button"
              class="messenger-scroll-bottom"
              @click="scrollToBottom('smooth')"
            >
              <ArrowDown :size="14" aria-hidden="true" />{{ site.t('Вниз', 'Bottom') }}
            </button>
          </div>

          <!-- Composer -->
          <div class="messenger-composer-wrap">
            <!-- @mention autocomplete popup -->
            <div v-if="mentionOpen" class="messenger-popover" role="listbox" :aria-label="site.t('Поиск игрока', 'Search player')">
              <p v-if="mentionLoading" class="messenger-composer-hint" role="status">{{ site.t('Ищем игроков', 'Searching players') }}</p>
              <template v-else-if="mentionResults.length">
                <button
                  v-for="(player, idx) in mentionResults"
                  :key="player.id"
                  type="button"
                  role="option"
                  :aria-selected="idx === mentionIndex"
                  class="messenger-mention-item"
                  :class="{ 'is-active': idx === mentionIndex }"
                  @mousedown.prevent="insertMention(player)"
                >
                  <MessengerAvatar
                    :name="preferredChatName(player.name, player.minecraftName, player.chatNameStyle)"
                    :avatar-url="player.avatarUrl"
                    :skin-url="player.skinUrl"
                    :size="28"
                  />
                  <span class="messenger-mention-copy">
                    <strong>{{ preferredChatName(player.name, player.minecraftName, player.chatNameStyle) }}</strong>
                    <small v-if="player.handle">@{{ player.handle }}</small>
                  </span>
                  <span v-if="player.online" class="messenger-online-tag">
                    {{ player.serverName ? player.serverName : 'В игре' }}
                  </span>
                </button>
              </template>
              <p v-else class="messenger-chat-sub" style="padding:6px">Игроки не найдены</p>
            </div>

            <!-- Sticker / Emoji packs popover -->
            <div v-if="packPopoverOpen" class="messenger-popover is-packs" :aria-label="site.t('Стикеры и эмодзи', 'Stickers and emoji')">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <div class="messenger-pack-tabs" style="flex:1 1 auto">
                  <button
                    type="button"
                    :class="{ 'is-active': packTab === 'sticker' }"
                    @click="packTab = 'sticker'"
                  >
                    {{ site.t('Стикеры', 'Stickers') }}
                  </button>
                  <button
                    type="button"
                    :class="{ 'is-active': packTab === 'emoji' }"
                    @click="packTab = 'emoji'"
                  >
                    {{ site.t('Эмодзи', 'Emoji') }}
                  </button>
                </div>
                <button
                  type="button"
                  class="msg-btn-icon"
                  :disabled="messenger.packsLoading.value"
                  :aria-label="site.t('Обновить наборы', 'Refresh packs')"
                  @click="messenger.loadPacks()"
                >
                  <RefreshCw :size="14" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="msg-btn-icon"
                  :aria-label="site.t('Закрыть панель', 'Close panel')"
                  @click="packPopoverOpen = false"
                >
                  <X :size="15" aria-hidden="true" />
                </button>
              </div>

              <p v-if="messenger.packsLoading.value && !messenger.packs.value.length" class="messenger-chat-sub" role="status">
                {{ site.t('Загружаем наборы', 'Loading packs') }}
              </p>
              <template v-else-if="visiblePacks.length">
                <div v-for="pack in visiblePacks" :key="pack.id" class="messenger-pack-group">
                  <div class="messenger-pack-head">
                    <strong>{{ pack.name }}</strong>
                    <button
                      v-if="messenger.canAddPacks.value && !pack.official && pack.ownerId !== messenger.user.value?.id"
                      type="button"
                      class="msg-btn-secondary msg-btn-compact"
                      @click="handleCollectPack(pack.id, !pack.added)"
                    >
                      {{ pack.added ? site.t('Убрать', 'Remove') : site.t('Добавить', 'Add') }}
                    </button>
                  </div>
                  <div class="messenger-pack-grid" :class="{ 'is-emoji': pack.kind === 'emoji' }">
                    <button
                      v-for="item in pack.items.filter(i => !i.hidden)"
                      :key="item.id"
                      type="button"
                      class="messenger-pack-item"
                      :title="item.name"
                      :aria-label="item.name"
                      @click="pickPackItem(pack, item)"
                    >
                      <img :src="chatPackItemUrl(item.id)" :alt="item.name" loading="lazy">
                    </button>
                  </div>
                </div>
              </template>
              <p v-else class="messenger-chat-sub">
                {{ packTab === 'sticker' ? site.t('Доступных стикерпаков пока нет.', 'No sticker packs available.') : site.t('Доступных наборов эмодзи пока нет.', 'No emoji packs available.') }}
              </p>

              <template v-if="collectablePacks.length && messenger.canAddPacks.value">
                <div class="messenger-section-divider">
                  <h3>{{ site.t('Другие наборы', 'Other packs') }}</h3>
                  <div v-for="pack in collectablePacks" :key="pack.id" class="messenger-pack-head">
                    <span>{{ pack.name }} / {{ pack.ownerName }}</span>
                    <button
                      type="button"
                      class="msg-btn-secondary msg-btn-compact"
                      @click="handleCollectPack(pack.id, true)"
                    >
                      {{ site.t('Добавить', 'Add') }}
                    </button>
                  </div>
                </div>
              </template>
            </div>

            <!-- Reply preview -->
            <div v-if="currentReply" class="messenger-reply-bar">
              <Reply :size="15" aria-hidden="true" />
              <div class="messenger-reply-copy">
                <strong>{{ site.t('Ответ', 'Reply') }} · {{ replyAuthorName(currentReply) }}</strong>
                <span>{{ currentReply.text || site.t('Вложение', 'Attachment') }}</span>
              </div>
              <button
                type="button"
                class="msg-btn-icon"
                :aria-label="site.t('Отменить ответ', 'Cancel reply')"
                :title="site.t('Отменить ответ', 'Cancel reply')"
                @click="cancelReply"
              >
                <X :size="15" aria-hidden="true" />
              </button>
            </div>

            <!-- Staged attachment preview -->
            <div v-if="currentStaged" class="messenger-staged">
              <img
                v-if="currentStaged.kind === 'image' || currentStaged.kind === 'pack_sticker'"
                :src="currentStaged.url"
                :alt="currentStaged.kind === 'image' ? currentStaged.name : currentStaged.label"
              >
              <Link2 v-else :size="18" aria-hidden="true" />
              <div class="messenger-staged-copy">
                <strong v-if="currentStaged.kind === 'image'">{{ currentStaged.name }}</strong>
                <strong v-else-if="currentStaged.kind === 'pack_sticker'">Стикер: {{ currentStaged.label }}</strong>
                <strong v-else>{{ currentStaged.name || currentStaged.url }}</strong>
                <small v-if="currentStaged.kind === 'image'">{{ formatBytes(currentStaged.size) }}</small>
                <small v-else-if="currentStaged.kind === 'pack_sticker'">{{ currentStaged.packName }}</small>
                <small v-else>{{ currentStaged.url }}</small>
              </div>
              <button
                type="button"
                class="msg-btn-icon"
                aria-label="Убрать вложение"
                @click="clearStaged"
              >
                <X :size="15" aria-hidden="true" />
              </button>
            </div>

            <p v-if="isSlashCommand" class="messenger-composer-hint" role="status">
              {{ site.t('Команды выполняются в Minecraft. Отправка команд из браузера отключена.', 'Commands run in Minecraft. Sending commands from the browser is disabled.') }}
            </p>
            <p v-else-if="composerError" class="messenger-composer-hint is-error" role="alert">
              {{ composerError }}
            </p>
            <p v-else-if="!canSend" class="messenger-composer-hint" role="status">
              {{ site.t('У вашей роли нет права отправки сообщений.', 'Your role cannot send messages.') }}
            </p>

            <form class="messenger-composer" @submit.prevent="submitMessage">
              <div class="messenger-composer-tools">
                <input
                  ref="fileInput"
                  type="file"
                  class="messenger-file-hidden"
                  accept="image/*"
                  @change="onFileSelected"
                >
                <button
                  type="button"
                  class="msg-btn-icon"
                  :disabled="composerDisabled || uploading"
                  :aria-label="site.t('Прикрепить изображение', 'Attach image')"
                  :title="site.t('Изображение (до ', 'Image (up to ') + formatLimit(chatMediaMaxBytes) + ')'"
                  @click="triggerFilePick"
                >
                  <ImagePlus :size="18" aria-hidden="true" />
                </button>
                <button
                  v-if="site.user"
                  type="button"
                  class="msg-btn-icon"
                  data-action="pick-drive-file"
                  :disabled="composerDisabled || uploading"
                  :aria-label="site.t('Выбрать изображение с диска MediaChat', 'Pick image from MediaChat Drive')"
                  :title="site.t('С диска MediaChat (PNG, JPEG, WebP, GIF до ', 'From Drive (PNG, JPEG, WebP, GIF up to ') + formatLimit(chatMediaMaxBytes) + ')'"
                  @click="openDrivePicker"
                >
                  <FolderOpen :size="18" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="msg-btn-icon"
                  :disabled="composerDisabled"
                  :aria-label="site.t('Прикрепить ссылку', 'Attach link')"
                  :title="site.t('HTTPS-ссылка', 'HTTPS link')"
                  @click="openLinkModal"
                >
                  <Link2 :size="18" aria-hidden="true" />
                </button>
                <button
                  v-if="canUsePacks"
                  type="button"
                  class="msg-btn-icon"
                  :class="{ 'is-active': packPopoverOpen }"
                  :disabled="composerDisabled"
                  :aria-label="site.t('Стикеры и эмодзи', 'Stickers and emoji')"
                  :title="site.t('Стикеры и эмодзи', 'Stickers and emoji')"
                  @click="togglePackPopover"
                >
                  <Smile :size="18" aria-hidden="true" />
                </button>
              </div>

              <div class="messenger-input-box">
                <textarea
                  ref="composerInput"
                  rows="1"
                  maxlength="2000"
                  :value="currentDraft"
                  :disabled="composerDisabled"
                  :placeholder="serverBlocked ? site.t('Локальный чат доступен только в игре', 'Local chat is available only in game') : (uploading ? site.t('Загружаем изображение', 'Uploading image') : site.t('Сообщение (@ для упоминания)', 'Message (@ to mention)'))"
                  :aria-label="site.t('Текст сообщения', 'Message text')"
                  @input="updateDraft(($event.target as HTMLTextAreaElement).value); autoResize()"
                  @focus="onComposerFocus"
                  @click="detectMentionTrigger"
                  @keydown="onComposerKeydown"
                />
              </div>

              <button
                type="submit"
                class="msg-btn messenger-send-btn"
                :disabled="!canSubmit"
                :aria-label="site.t('Отправить сообщение', 'Send message')"
              >
                <Send :size="16" aria-hidden="true" />
                <span>{{ site.t('Отправить', 'Send') }}</span>
              </button>
            </form>
          </div>
        </template>

        <div v-else class="messenger-empty">
          <MessageSquare :size="32" aria-hidden="true" />
          <strong>{{ messenger.loading.value ? site.t('Загружаем чаты', 'Loading chats') : site.t('Выберите чат', 'Select a chat') }}</strong>
          <p v-if="!messenger.loading.value">{{ site.t('Выберите канал, группу или личную переписку слева.', 'Choose a channel, group, or direct message on the left.') }}</p>
        </div>
      </section>
    </div>

    <div
      v-if="attachmentMenu"
      ref="attachmentMenuEl"
      class="messenger-context-menu"
      role="menu"
      :aria-label="site.t('Действия с вложением', 'Attachment actions')"
      :style="{ left: attachmentMenu.x + 'px', top: attachmentMenu.y + 'px' }"
      @contextmenu.prevent
      @keydown="onAttachmentMenuKeydown"
    >
      <button type="button" role="menuitem" @click="makeStickerFromAttachment">
        <Sticker :size="16" aria-hidden="true" />
        {{ site.t('Сделать стикер', 'Make sticker') }}
      </button>
    </div>

    <MessengerDialogs
      ref="dialogs"
      :me-id="messenger.user.value?.id || site.user?.id || ''"
      :can-create-group="canCreateGroup"
      :can-send="canSend"
      :players="messenger.players.value"
      :players-loading="messenger.playersLoading.value"
      :groups="messenger.groups.value"
      :groups-loading="messenger.groupsLoading.value"
      :group-details="activeGroupDetails"
      @search-players="handleSearchPlayers"
      @open-dm="handleOpenDm"
      @create-group="handleCreateGroup"
      @load-groups="handleLoadGroups"
      @join-group="handleJoinGroup"
      @update-group="handleUpdateGroup"
      @invite-members="handleInviteMembers"
      @approve-request="handleApproveRequest"
      @reject-request="handleRejectRequest"
      @remove-member="handleRemoveMember"
      @leave-group="handleLeaveGroup"
    />

    <DriveFilePicker
      v-if="site.user"
      v-model:open="drivePickerOpen"
      :title="site.t('Выбрать изображение с диска', 'Pick image from Drive')"
      :confirm-label="site.t('Прикрепить', 'Attach')"
      :accept="chatDriveAccept"
      :busy="drivePickerBusy"
      :error="drivePickerError"
      @select="onDriveFileSelected"
      @update:open="!$event && (drivePickerError = '', driveTargetChannelId = null)"
    />
  </section>
</template>
