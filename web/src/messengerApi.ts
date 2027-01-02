import { ApiError, get, post, type ChatNameStyle } from './api'
import { ROLE_COLOR_PATTERN, validRoleGradient, type RoleGradientStop } from './roleGradient'

export type { ChatNameStyle } from './api'

export function preferredChatName(
  name: string,
  minecraftName?: string | null,
  style?: ChatNameStyle | null
): string {
  return style === 'display' ? (name || minecraftName || '') : (minecraftName || name)
}

function normalizeChatNameStyle(raw: unknown): ChatNameStyle {
  return raw === 'display' ? 'display' : 'minecraft'
}

export type ChatChannelKind = 'server' | 'global' | 'group' | 'dm'
export type ChatGroupAccess = 'invite' | 'request' | 'open'
export type ChatServerStatus = 'legacy' | 'active' | 'ambiguous' | 'absent'
export type ChatConnectionState = 'idle' | 'connecting' | 'live' | 'fallback' | 'closed' | 'error'
export type ChatMessageStatus = 'sending' | 'sent' | 'failed'

export interface ChatUser {
  id: string
  name: string
  minecraftName: string | null
  handle: string
  chatNameStyle?: ChatNameStyle
  avatarUrl: string | null
  look: { skin: string | null }
}

export interface ChatChannel {
  id: string
  kind: ChatChannelKind
  title: string
  ownerId: string | null
  access: string
  fullHistory: boolean
  createdAt: string
  isOwner?: boolean
  memberCount?: number
  requestCount?: number
  firstUnreadId?: string | null
  unreadCount?: number
  lastReadId?: string | null
}

export interface ChatReplyPreview {
  id: string
  senderName: string
  senderMinecraftName?: string
  senderChatNameStyle?: ChatNameStyle
  text: string
}

export interface ChatReadPosition {
  firstUnreadId: string | null
  unreadCount: number
  lastReadId: string | null
}

export interface ChatReaction {
  emoji: string
  count: number
  me: boolean
}

export interface ChatInlineEmojiSpan {
  start: number
  end: number
  packId: string
  packName: string
  itemId: string
  itemName: string
  ownerName: string
  official: boolean
}

export interface ChatSendInlineEmojiSpan {
  start: number
  end: number
  packId: string
  itemId: string
}

export type ChatMediaAttachment =
  | { kind: 'sticker'; code: string }
  | { kind: 'link'; url: string; name: string }
  | {
      kind: 'image'
      mediaId: string
      name: string
      mime: string
      size: number
      width: number
      height: number
      inline?: ChatInlineEmojiSpan[]
    }
  | {
      kind: 'pack_sticker' | 'pack_emoji'
      packId: string
      packName: string
      official: boolean
      itemId: string
      itemName: string
      ownerName: string
    }
  | { kind: 'inline_emoji'; inline: ChatInlineEmojiSpan[] }

export type ChatSendMedia =
  | { kind: 'sticker'; code: string }
  | { kind: 'link'; url: string; name?: string }
  | { kind: 'image'; mediaId: string; inline?: ChatSendInlineEmojiSpan[] }
  | { kind: 'pack_sticker' | 'pack_emoji'; packId: string; itemId: string }
  | { kind: 'inline_emoji'; inline: ChatSendInlineEmojiSpan[] }

export interface ChatUploadedMedia {
  id: string
  channelId: string
  name: string
  mime: string
  size: number
  width: number
  height: number
  url: string
  expiresAt: number | null
}

export interface ChatMessage {
  id: string
  channelId: string
  originServerChannelId?: string
  originServerName?: string
  importedFromServer?: boolean
  senderId: string
  senderName: string
  senderMinecraftName: string
  senderChatNameStyle?: ChatNameStyle
  senderNameColors?: RoleGradientStop[]
  senderHandle: string
  clientId: string
  text: string
  media: string | null
  parsedMedia: ChatMediaAttachment | null
  createdAt: string
  senderAvatarUrl: string | null
  senderSkinUrl: string | null
  senderProfileId: string | null
  reactions: ChatReaction[]
  replyToId?: string | null
  reply?: ChatReplyPreview | null
}

export interface MessengerMessage extends ChatMessage {
  key: string
  status: ChatMessageStatus
  error?: string
  pendingMedia?: ChatSendMedia | null
}

export interface ChatPlayer {
  id: string
  name: string
  handle?: string
  minecraftName?: string
  chatNameStyle?: ChatNameStyle
  avatarUrl?: string | null
  skinUrl?: string | null
  profileId?: string | null
  online?: boolean
  serverName?: string
}

export interface ChatGroupSummary {
  id: string
  title: string
  access: ChatGroupAccess
  fullHistory: boolean
  ownerId: string | null
  ownerName: string
  memberCount: number
  joined: boolean
  requested: boolean
  isOwner: boolean
  requestCount: number
}

export interface ChatGroupMember {
  userId: string
  name: string
  joinedAt: string
  isOwner: boolean
}

export interface ChatGroupRequest {
  userId: string
  name: string
  createdAt: string
}

export interface ChatGroupDetails {
  channel: ChatChannel
  isOwner: boolean
  members: ChatGroupMember[]
  requests: ChatGroupRequest[]
}

export interface ChatPackItem {
  id: string
  name: string
  revision: string
  packId: string
  url: string
  hidden?: boolean
}

export interface ChatPack {
  id: string
  name: string
  kind: 'sticker' | 'emoji'
  official: boolean
  ownerId: string
  ownerName: string
  added: boolean
  visible: boolean
  trusted: boolean
  canEdit: boolean
  used?: number
  limit?: number
  canExceed?: boolean
  itemCount: number
  items: ChatPackItem[]
}

export interface ChatPacksResponse {
  canViewPacks: boolean
  canAddPacks: boolean
  packs: ChatPack[]
}

export interface ChatSnapshot {
  user: ChatUser
  serverStatus: ChatServerStatus
  activeServerId: string | null
  mergedServerChannelIds?: string[]
  chatMediaMaxBytes?: number
  channels: Array<{ channel: ChatChannel; messages: ChatMessage[] }>
}

export interface ChatHistoryResponse {
  messages: ChatMessage[]
  hasMore: boolean
  nextBefore: string | null
  hasNewer?: boolean
}

export interface ChatJoinGroupResponse {
  ok: boolean
  requested: boolean
  alreadyMember?: boolean
}

export interface ChatSendInput {
  channelId: string
  text: string
  clientId: string
  media?: ChatSendMedia | null
  replyToId?: string | null
}

export interface ChatCreateGroupInput {
  title: string
  access: ChatGroupAccess
  members: string[]
  fullHistory?: boolean
}

export interface ChatUpdateGroupPatch {
  title?: string
  access?: ChatGroupAccess
  fullHistory?: boolean
}

export interface ChatPlayersQuery {
  query?: string
  handle?: string
}

export interface RawChatReaction {
  emoji: string
  count: number | string | bigint
  me: number | boolean | string | bigint
}

export interface RawChatChannel {
  id: string
  kind: ChatChannelKind
  title: string
  ownerId: string | null
  access: string
  fullHistory: number | boolean
  createdAt: string
  isOwner?: boolean
  memberCount?: number
  requestCount?: number
  firstUnreadId?: string | null
  unreadCount?: number | string
  lastReadId?: string | null
}

export interface RawChatMessage {
  id: string
  channelId: string
  originServerChannelId?: string
  originServerName?: string
  importedFromServer?: boolean
  senderId: string
  senderName: string
  senderMinecraftName?: string | null
  senderChatNameStyle?: ChatNameStyle | null
  senderNameColors?: unknown
  senderHandle?: string | null
  clientId: string
  text: string
  media: string | null
  createdAt: string
  senderAvatarUrl?: string | null
  senderSkinUrl?: string | null
  senderProfileId?: string | null
  reactions?: RawChatReaction[]
  replyToId?: string | null
  reply?: { id?: unknown; senderName?: unknown; senderMinecraftName?: unknown; senderChatNameStyle?: unknown; text?: unknown } | null
}

export interface RawChatSnapshot {
  user: ChatUser
  serverStatus?: ChatServerStatus
  activeServerId?: string | null
  mergedServerChannelIds?: string[]
  chatMediaMaxBytes?: number
  channels: Array<{ channel: RawChatChannel; messages: RawChatMessage[] }>
}

export interface MessengerApi {
  snapshot(): Promise<ChatSnapshot>
  history(channelId: string, before?: string | null, around?: string | null, after?: string | null): Promise<ChatHistoryResponse>
  markRead(channelId: string, messageId: string): Promise<ChatReadPosition>
  send(input: ChatSendInput): Promise<{ message: ChatMessage }>
  players(input?: ChatPlayersQuery): Promise<{ players: ChatPlayer[] }>
  dm(userId: string): Promise<{ channel: ChatChannel; messages: ChatMessage[] }>
  react(messageId: string, emoji: string): Promise<{ reactions: ChatReaction[] }>
  createGroup(input: ChatCreateGroupInput): Promise<{ channel: ChatChannel }>
  joinGroup(channelId: string): Promise<ChatJoinGroupResponse>
  listGroups(): Promise<{ groups: ChatGroupSummary[] }>
  groupDetails(id: string): Promise<ChatGroupDetails>
  updateGroup(id: string, patch: ChatUpdateGroupPatch): Promise<{ channel: ChatChannel }>
  inviteGroup(id: string, members: string[]): Promise<{ ok: boolean; added: string[]; members: ChatGroupMember[] }>
  approveGroupRequest(id: string, userId: string): Promise<{ ok: boolean; members: ChatGroupMember[]; requests: ChatGroupRequest[] }>
  rejectGroupRequest(id: string, userId: string): Promise<{ ok: boolean; requests: ChatGroupRequest[] }>
  removeGroupMember(id: string, userId: string): Promise<{ ok: boolean; members: ChatGroupMember[] }>
  leaveGroup(id: string): Promise<{ ok: boolean; deleted: boolean }>
  packs(): Promise<ChatPacksResponse>
  collectPack(id: string, added: boolean): Promise<{ ok: boolean }>
  uploadMedia(file: File | Blob, channelId: string, fileName?: string): Promise<ChatUploadedMedia>
  deleteMedia(mediaId: string): Promise<{ ok: boolean }>
}

export function canonicalSenderClientKey(senderId: string, clientId: string): string {
  return 'sc:' + JSON.stringify([senderId, clientId])
}

export function canonicalMessageKey(message: { id?: string; senderId?: string; clientId?: string }): string {
  if (message.senderId && message.clientId) {
    return canonicalSenderClientKey(message.senderId, message.clientId)
  }
  return 'id:' + (message.id ?? '')
}

let fallbackClientCounter = 0

export function createClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  fallbackClientCounter += 1
  return `web-${Date.now().toString(36)}-${fallbackClientCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function chatImageUrl(mediaId: string): string {
  return '/api/chat/media/' + encodeURIComponent(mediaId)
}

export function chatPackItemUrl(itemId: string, channelId?: string, messageId?: string): string {
  const base = '/api/chat/pack-items/' + encodeURIComponent(itemId)
  if (channelId && messageId) {
    return `${base}?channelId=${encodeURIComponent(channelId)}&messageId=${encodeURIComponent(messageId)}`
  }
  return base
}

function parseInlineSpans(raw: unknown): ChatInlineEmojiSpan[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const spans: ChatInlineEmojiSpan[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (
      typeof obj.start === 'number' && Number.isInteger(obj.start)
      && typeof obj.end === 'number' && Number.isInteger(obj.end)
      && typeof obj.packId === 'string'
      && typeof obj.itemId === 'string'
    ) {
      spans.push({
        start: obj.start,
        end: obj.end,
        packId: obj.packId,
        packName: typeof obj.packName === 'string' ? obj.packName : '',
        itemId: obj.itemId,
        itemName: typeof obj.itemName === 'string' ? obj.itemName : '',
        ownerName: typeof obj.ownerName === 'string' ? obj.ownerName : '',
        official: Boolean(obj.official),
      })
    }
  }
  return spans.length > 0 ? spans : undefined
}

export function parseChatMedia(raw: string | null | undefined): ChatMediaAttachment | null {
  if (!raw || typeof raw !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  if (obj.kind === 'sticker' && typeof obj.code === 'string') {
    return { kind: 'sticker', code: obj.code }
  }
  if (obj.kind === 'link' && typeof obj.url === 'string') {
    try {
      const url = new URL(obj.url)
      if (url.protocol !== 'https:' || url.username || url.password) return null
      return {
        kind: 'link',
        url: url.toString(),
        name: typeof obj.name === 'string' ? obj.name : 'Медиа',
      }
    } catch {
      return null
    }
  }
  if (obj.kind === 'image' && typeof obj.mediaId === 'string') {
    const inline = parseInlineSpans(obj.inline)
    return {
      kind: 'image',
      mediaId: obj.mediaId,
      name: typeof obj.name === 'string' ? obj.name : 'image.png',
      mime: typeof obj.mime === 'string' ? obj.mime : 'image/png',
      size: Number(obj.size ?? 0),
      width: Number(obj.width ?? 0),
      height: Number(obj.height ?? 0),
      ...(inline ? { inline } : {}),
    }
  }
  if ((obj.kind === 'pack_sticker' || obj.kind === 'pack_emoji') && typeof obj.packId === 'string' && typeof obj.itemId === 'string') {
    return {
      kind: obj.kind,
      packId: obj.packId,
      packName: typeof obj.packName === 'string' ? obj.packName : '',
      official: Boolean(obj.official),
      itemId: obj.itemId,
      itemName: typeof obj.itemName === 'string' ? obj.itemName : '',
      ownerName: typeof obj.ownerName === 'string' ? obj.ownerName : '',
    }
  }
  if (obj.kind === 'inline_emoji') {
    const inline = parseInlineSpans(obj.inline)
    if (inline) return { kind: 'inline_emoji', inline }
  }
  return null
}

export function normalizeReaction(raw: RawChatReaction): ChatReaction {
  return {
    emoji: raw.emoji,
    count: Number(raw.count ?? 0),
    me: Boolean(Number(raw.me ?? 0)),
  }
}

export function normalizeChannel(raw: RawChatChannel): ChatChannel {
  const unreadCount = Number(raw.unreadCount ?? 0)
  return {
    id: raw.id,
    kind: raw.kind,
    title: raw.title,
    ownerId: raw.ownerId ?? null,
    access: raw.access,
    fullHistory: Boolean(Number(raw.fullHistory)),
    createdAt: raw.createdAt,
    ...(raw.isOwner !== undefined ? { isOwner: Boolean(raw.isOwner) } : {}),
    ...(raw.memberCount !== undefined ? { memberCount: Number(raw.memberCount) } : {}),
    ...(raw.requestCount !== undefined ? { requestCount: Number(raw.requestCount) } : {}),
    firstUnreadId: raw.firstUnreadId ?? null,
    unreadCount: Number.isFinite(unreadCount) && unreadCount > 0 ? Math.floor(unreadCount) : 0,
    lastReadId: raw.lastReadId ?? null,
  }
}

function normalizeReply(raw: RawChatMessage['reply']): ChatReplyPreview | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.id !== 'string' || typeof raw.senderName !== 'string') return null
  return {
    id: raw.id,
    senderName: raw.senderName,
    ...(typeof raw.senderMinecraftName === 'string' ? { senderMinecraftName: raw.senderMinecraftName } : {}),
    senderChatNameStyle: normalizeChatNameStyle(raw.senderChatNameStyle),
    text: typeof raw.text === 'string' ? raw.text : '',
  }
}

export function normalizeMessage(raw: RawChatMessage): ChatMessage {
  const stops = raw.senderNameColors
  const solid = Array.isArray(stops) && stops.length === 1 ? stops[0] : null
  const senderNameColors = validRoleGradient(stops) ? stops
    : solid?.position === 0 && typeof solid.color === 'string' && ROLE_COLOR_PATTERN.test(solid.color)
      ? [{ color: solid.color, position: 0 }] : []
  return {
    id: raw.id,
    channelId: raw.channelId,
    originServerChannelId: raw.originServerChannelId,
    originServerName: raw.originServerName,
    importedFromServer: raw.importedFromServer === true,
    senderId: raw.senderId,
    senderName: raw.senderName,
    senderMinecraftName: raw.senderMinecraftName || raw.senderName,
    senderChatNameStyle: normalizeChatNameStyle(raw.senderChatNameStyle),
    senderNameColors,
    senderHandle: raw.senderHandle || raw.senderName,
    clientId: raw.clientId,
    text: raw.text,
    media: raw.media ?? null,
    parsedMedia: parseChatMedia(raw.media),
    createdAt: raw.createdAt,
    senderAvatarUrl: raw.senderAvatarUrl ?? null,
    senderSkinUrl: raw.senderSkinUrl ?? null,
    senderProfileId: raw.senderProfileId ?? null,
    reactions: Array.isArray(raw.reactions) ? raw.reactions.map(normalizeReaction) : [],
    replyToId: raw.replyToId ?? null,
    reply: normalizeReply(raw.reply),
  }
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

function resolveUploadMime(file: File | Blob, fileName: string): string {
  if (file.type) return file.type
  const ext = fileName.split('.').at(-1)?.toLowerCase()
  return (ext && IMAGE_MIME_BY_EXT[ext]) || 'application/octet-stream'
}

export const messengerApi: MessengerApi = {
  async snapshot() {
    const raw = await get<RawChatSnapshot>('/api/chat')
    return {
      user: raw.user,
      serverStatus: raw.serverStatus ?? 'legacy',
      activeServerId: raw.activeServerId ?? null,
      mergedServerChannelIds: raw.mergedServerChannelIds ?? [],
      ...(typeof raw.chatMediaMaxBytes === 'number' && Number.isSafeInteger(raw.chatMediaMaxBytes) && raw.chatMediaMaxBytes > 0
        ? { chatMediaMaxBytes: raw.chatMediaMaxBytes }
        : {}),
      channels: raw.channels.map(entry => ({
        channel: normalizeChannel(entry.channel),
        messages: entry.messages.map(normalizeMessage),
      })),
    }
  },

  async history(channelId, before, around, after) {
    const body: { channelId: string; before?: string; around?: string; after?: string } = { channelId }
    if (around) body.around = around
    else if (before) body.before = before
    else if (after) body.after = after
    const raw = await post<{
      messages: RawChatMessage[]
      hasMore: boolean
      nextBefore: string | null
      hasNewer?: boolean
    }>('/api/chat/history', body)
    return {
      messages: raw.messages.map(normalizeMessage),
      hasMore: Boolean(raw.hasMore),
      nextBefore: raw.nextBefore ?? null,
      ...(raw.hasNewer !== undefined ? { hasNewer: Boolean(raw.hasNewer) } : {}),
    }
  },

  async markRead(channelId, messageId) {
    const raw = await post<{ firstUnreadId?: string | null; unreadCount?: number | string; lastReadId?: string | null }>('/api/chat/read', {
      channelId,
      messageId,
    })
    const unreadCount = Number(raw.unreadCount ?? 0)
    return {
      firstUnreadId: raw.firstUnreadId ?? null,
      unreadCount: Number.isFinite(unreadCount) && unreadCount > 0 ? Math.floor(unreadCount) : 0,
      lastReadId: raw.lastReadId ?? null,
    }
  },

  async send(input) {
    const body: { channelId: string; text: string; clientId: string; media?: ChatSendMedia; replyToId?: string } = {
      channelId: input.channelId,
      text: input.text,
      clientId: input.clientId,
    }
    if (input.media) body.media = input.media
    if (input.replyToId) body.replyToId = input.replyToId
    const raw = await post<{ message: RawChatMessage }>('/api/chat/send', body)
    return { message: normalizeMessage(raw.message) }
  },

  async players(input = {}) {
    const body: { query?: string; handle?: string } = {}
    if (input.handle !== undefined) body.handle = input.handle
    else if (input.query !== undefined) body.query = input.query
    return post<{ players: ChatPlayer[] }>('/api/chat/players', body)
  },

  async dm(userId) {
    const raw = await post<{ channel: RawChatChannel; messages: RawChatMessage[] }>('/api/chat/dm', { userId })
    return {
      channel: normalizeChannel(raw.channel),
      messages: raw.messages.map(normalizeMessage),
    }
  },

  async react(messageId, emoji) {
    const raw = await post<{ reactions: RawChatReaction[] }>('/api/chat/react', { messageId, emoji })
    return { reactions: raw.reactions.map(normalizeReaction) }
  },

  async createGroup(input) {
    const raw = await post<{ channel: RawChatChannel }>('/api/chat/group', input)
    return { channel: normalizeChannel(raw.channel) }
  },

  async joinGroup(channelId) {
    return post<ChatJoinGroupResponse>('/api/chat/join', { channelId })
  },

  async listGroups() {
    return get<{ groups: ChatGroupSummary[] }>('/api/chat/groups')
  },

  async groupDetails(id) {
    const raw = await get<{
      channel: RawChatChannel
      isOwner: boolean
      members: ChatGroupMember[]
      requests: ChatGroupRequest[]
    }>('/api/chat/groups/' + encodeURIComponent(id))
    return {
      channel: normalizeChannel(raw.channel),
      isOwner: Boolean(raw.isOwner),
      members: raw.members,
      requests: raw.requests,
    }
  },

  async updateGroup(id, patch) {
    const raw = await post<{ channel: RawChatChannel }>('/api/chat/groups/' + encodeURIComponent(id) + '/update', patch)
    return { channel: normalizeChannel(raw.channel) }
  },

  async inviteGroup(id, members) {
    return post<{ ok: boolean; added: string[]; members: ChatGroupMember[] }>(
      '/api/chat/groups/' + encodeURIComponent(id) + '/invite',
      { members }
    )
  },

  async approveGroupRequest(id, userId) {
    return post<{ ok: boolean; members: ChatGroupMember[]; requests: ChatGroupRequest[] }>(
      '/api/chat/groups/' + encodeURIComponent(id) + '/requests/' + encodeURIComponent(userId) + '/approve'
    )
  },

  async rejectGroupRequest(id, userId) {
    return post<{ ok: boolean; requests: ChatGroupRequest[] }>(
      '/api/chat/groups/' + encodeURIComponent(id) + '/requests/' + encodeURIComponent(userId) + '/reject'
    )
  },

  async removeGroupMember(id, userId) {
    return post<{ ok: boolean; members: ChatGroupMember[] }>(
      '/api/chat/groups/' + encodeURIComponent(id) + '/members/' + encodeURIComponent(userId) + '/remove'
    )
  },

  async leaveGroup(id) {
    return post<{ ok: boolean; deleted: boolean }>(
      '/api/chat/groups/' + encodeURIComponent(id) + '/leave'
    )
  },

  async packs() {
    return get<ChatPacksResponse>('/api/chat/packs')
  },

  async collectPack(id, added) {
    return post<{ ok: boolean }>('/api/chat/packs/' + encodeURIComponent(id) + '/collect', { added })
  },

  async uploadMedia(file, channelId, fileName) {
    const name = fileName || (typeof File !== 'undefined' && file instanceof File ? file.name : 'image.png')
    let response: Response
    try {
      response = await fetch('/api/chat/media/upload', {
        method: 'POST',
        body: file,
        credentials: 'same-origin',
        cache: 'no-store',
        mode: 'same-origin',
        headers: {
          'Content-Type': resolveUploadMime(file, name),
          'X-Chat-Channel': channelId,
          'X-File-Name': encodeURIComponent(name),
        },
      })
    } catch {
      throw new Error('Сервер MediaChat недоступен. Повторите попытку.')
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : `Ошибка сервера (${response.status}).`)
    }
    const data = await response.json() as { media: ChatUploadedMedia }
    return data.media
  },

  async deleteMedia(mediaId) {
    return post<{ ok: boolean }>('/api/chat/media/' + encodeURIComponent(mediaId) + '/delete')
  },
}
