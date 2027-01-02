import { describe, expect, it } from 'bun:test'
import { effectScope } from 'vue'
import {
  canonicalMessageKey,
  normalizeChannel,
  normalizeMessage,
  normalizeReaction,
  parseChatMedia,
  preferredChatName,
  type ChatChannel,
  type ChatMessage,
  type ChatSnapshot,
  type ChatUser,
  type MessengerApi,
} from '../src/messengerApi'
import {
  mergeConfirmedMessages,
  useMessenger,
  type EventSourceLike,
} from '../src/messengerState'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flushMicrotasks(ticks = 6) {
  let p = Promise.resolve()
  for (let i = 0; i < ticks; i += 1) p = p.then(() => undefined)
  return p
}

function makeUser(id = 'u1', name = 'Alice'): ChatUser {
  return {
    id,
    name,
    minecraftName: name,
    handle: name.toLowerCase(),
    avatarUrl: null,
    look: { skin: null },
  }
}

function makeChannel(id = 'global', overrides: Partial<ChatChannel> = {}): ChatChannel {
  return {
    id,
    kind: id === 'global' ? 'global' : id.startsWith('dm:') ? 'dm' : id.startsWith('group:') ? 'group' : 'server',
    title: id === 'global' ? 'Общий' : id,
    ownerId: null,
    access: 'invite',
    fullHistory: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeMsg(overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id'>): ChatMessage {
  return {
    channelId: 'global',
    senderId: 'u1',
    senderName: 'Alice',
    senderMinecraftName: 'Alice',
    senderHandle: 'alice',
    clientId: 'cid-' + overrides.id,
    text: 'Привет',
    media: null,
    parsedMedia: null,
    createdAt: '2026-01-01T00:00:01.000Z',
    senderAvatarUrl: null,
    senderSkinUrl: null,
    senderProfileId: null,
    reactions: [],
    ...overrides,
  }
}

class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = []
  readyState = 0
  closed = false
  onopen: ((ev: Event) => unknown) | null = null
  onerror: ((ev: Event) => unknown) | null = null
  private listeners = new Map<string, Set<(ev: MessageEvent<string>) => void>>()

  constructor(public url: string) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
    this.listeners.get(type)?.delete(listener)
  }

  close() {
    this.closed = true
    this.readyState = 2
  }

  emitOpen() {
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }

  emitEvent(type: string, data: Record<string, unknown>, lastEventId = '') {
    const ev = { data: JSON.stringify(data), lastEventId } as MessageEvent<string>
    for (const listener of this.listeners.get(type) ?? []) {
      listener(ev)
    }
  }

  emitError(readyState = 2) {
    this.readyState = readyState
    this.onerror?.(new Event('error'))
  }
}

function createMockApi(overrides: Partial<MessengerApi> = {}): MessengerApi {
  const defaultSnapshot: ChatSnapshot = {
    user: makeUser('u1', 'Alice'),
    serverStatus: 'legacy',
    activeServerId: null,
    channels: [{ channel: makeChannel('global'), messages: [] }],
  }
  return {
    snapshot: async () => defaultSnapshot,
    history: async () => ({ messages: [], hasMore: false, nextBefore: null }),
    markRead: async () => ({ firstUnreadId: null, unreadCount: 0, lastReadId: null }),
    send: async input => ({
      message: makeMsg({
        id: 'srv-' + input.clientId,
        channelId: input.channelId,
        clientId: input.clientId,
        text: input.text,
      }),
    }),
    players: async () => ({ players: [] }),
    dm: async userId => ({
      channel: makeChannel(`dm:u1:${userId}`, { title: 'Bob' }),
      messages: [],
    }),
    react: async (_messageId, emoji) => ({ reactions: [{ emoji, count: 1, me: true }] }),
    createGroup: async input => ({
      channel: makeChannel('group:g1', { title: input.title, access: input.access, ownerId: 'u1', isOwner: true }),
    }),
    joinGroup: async () => ({ ok: true, requested: false }),
    listGroups: async () => ({ groups: [] }),
    groupDetails: async id => ({
      channel: makeChannel(id, { isOwner: true, ownerId: 'u1' }),
      isOwner: true,
      members: [],
      requests: [],
    }),
    updateGroup: async (id, patch) => ({
      channel: makeChannel(id, { title: patch.title ?? 'Группа', access: patch.access ?? 'invite', isOwner: true }),
    }),
    inviteGroup: async () => ({ ok: true, added: [], members: [] }),
    approveGroupRequest: async () => ({ ok: true, members: [], requests: [] }),
    rejectGroupRequest: async () => ({ ok: true, requests: [] }),
    removeGroupMember: async () => ({ ok: true, members: [] }),
    leaveGroup: async () => ({ ok: true, deleted: false }),
    packs: async () => ({ canViewPacks: true, canAddPacks: true, packs: [] }),
    collectPack: async () => ({ ok: true }),
    uploadMedia: async (_file, channelId, fileName) => ({
      id: 'media-1',
      channelId,
      name: fileName ?? 'image.png',
      mime: 'image/png',
      size: 12,
      width: 10,
      height: 10,
      url: '/api/chat/media/media-1',
      expiresAt: Date.now() + 60_000,
    }),
    deleteMedia: async () => ({ ok: true }),
    ...overrides,
  }
}

describe('messengerApi helpers', () => {
  it('builds collision-free canonical keys and falls back to message id', () => {
    const a = canonicalMessageKey({ id: 'm1', senderId: 'u:1', clientId: 'c1' })
    const b = canonicalMessageKey({ id: 'm2', senderId: 'u', clientId: '1:c1' })
    expect(a).not.toBe(b)
    expect(canonicalMessageKey({ id: 'm1', senderId: 'u1', clientId: '' })).toBe('id:m1')
    expect(canonicalMessageKey({ id: 'm1', senderId: '', clientId: 'c1' })).toBe('id:m1')
  })

  it('normalizes reactions and raw messages safely', () => {
    expect(normalizeReaction({ emoji: ':wave:', count: '3', me: 1 })).toEqual({ emoji: ':wave:', count: 3, me: true })
    expect(normalizeReaction({ emoji: ':wave:', count: 2n, me: 0n })).toEqual({ emoji: ':wave:', count: 2, me: false })

    const normalized = normalizeMessage({
      id: 'm1',
      channelId: 'global',
      senderId: 'u1',
      senderName: 'Alice',
      clientId: 'c1',
      text: 'hi',
      media: JSON.stringify({ kind: 'sticker', code: 'sticker/3' }),
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    expect(normalized.senderHandle).toBe('Alice')
    expect(normalized.parsedMedia).toEqual({ kind: 'sticker', code: 'sticker/3' })
    expect(normalized.reactions).toEqual([])
  })

  it('parses valid media attachments and rejects unsafe links or invalid JSON', () => {
    expect(parseChatMedia('not-json')).toBeNull()
    expect(parseChatMedia(JSON.stringify({ kind: 'link', url: 'javascript:alert(1)' }))).toBeNull()
    expect(parseChatMedia(JSON.stringify({ kind: 'link', url: 'https://user:pass@example.com/a.png' }))).toBeNull()
    expect(parseChatMedia(JSON.stringify({ kind: 'link', url: 'https://example.com/a.png', name: 'A' }))).toEqual({
      kind: 'link',
      url: 'https://example.com/a.png',
      name: 'A',
    })
    expect(parseChatMedia(JSON.stringify({
      kind: 'image',
      mediaId: 'abc',
      name: 'pic.png',
      mime: 'image/png',
      size: 42,
      width: 100,
      height: 50,
    }))).toEqual({
      kind: 'image',
      mediaId: 'abc',
      name: 'pic.png',
      mime: 'image/png',
      size: 42,
      width: 100,
      height: 50,
    })
  })

  it('keeps identical text from different senders separate and deduplicates same id or sender+clientId', () => {
    const asSent = (m: ChatMessage) => ({ ...m, key: canonicalMessageKey(m), status: 'sent' as const })
    const merged = mergeConfirmedMessages(
      [
        asSent(makeMsg({ id: 'm1', senderId: 'u1', clientId: 'same', text: 'Привет' })),
        asSent(makeMsg({ id: 'm2', senderId: 'u2', clientId: 'same', text: 'Привет' })),
      ],
      [
        makeMsg({ id: 'm1', senderId: 'u1', clientId: 'same', text: 'Привет', reactions: [{ emoji: ':ok:', count: 1, me: true }] }),
        makeMsg({ id: 'm3', senderId: 'u1', clientId: 'other', text: 'Привет' }),
      ]
    )
    expect(merged.length).toBe(3)
    expect(merged.find(m => m.id === 'm1')?.reactions).toEqual([{ emoji: ':ok:', count: 1, me: true }])
    expect(merged.find(m => m.id === 'm2')?.senderId).toBe('u2')
    expect(merged.find(m => m.id === 'm3')?.clientId).toBe('other')
  })
})

describe('useMessenger shared read cursor and replies', () => {
  it('normalizes read cursor and reply fields', () => {
    const channel = normalizeChannel({
      id: 'global',
      kind: 'global',
      title: 'Общий',
      ownerId: null,
      access: 'invite',
      fullHistory: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      firstUnreadId: 'm2',
      unreadCount: '3',
      lastReadId: 'm1',
    })
    expect(channel.firstUnreadId).toBe('m2')
    expect(channel.unreadCount).toBe(3)
    expect(channel.lastReadId).toBe('m1')

    const message = normalizeMessage({
      id: 'm3',
      channelId: 'global',
      senderId: 'u2',
      senderName: 'Bob',
      clientId: 'c3',
      text: 'reply',
      media: null,
      createdAt: '2026-01-01T00:00:03.000Z',
      replyToId: 'm1',
      senderMinecraftName: 'BobMC',
      senderChatNameStyle: 'display',
      reply: { id: 'm1', senderName: 'Alice', senderMinecraftName: 'AliceMC', senderChatNameStyle: 'minecraft', text: 'hello' },
    })
    expect(message.replyToId).toBe('m1')
    expect(message.reply).toEqual({
      id: 'm1', senderName: 'Alice', senderMinecraftName: 'AliceMC', senderChatNameStyle: 'minecraft', text: 'hello',
    })
    expect(preferredChatName(message.senderName, message.senderMinecraftName, message.senderChatNameStyle)).toBe('Bob')
    expect(preferredChatName(message.reply!.senderName, message.reply!.senderMinecraftName, message.reply!.senderChatNameStyle)).toBe('AliceMC')
  })

  it('anchors history around a message and updates the read cursor', async () => {
    const historyCalls: Array<{ channelId: string; before?: string | null; around?: string | null }> = []
    const api = createMockApi({
      snapshot: async () => ({
        user: makeUser('u1', 'Alice'),
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{
          channel: makeChannel('global', { firstUnreadId: 'm2', unreadCount: 2, lastReadId: 'm1' }),
          messages: [],
        }],
      }),
      history: async (channelId, before, around) => {
        historyCalls.push({ channelId, before, around })
        return {
          messages: [
            makeMsg({ id: 'm2', createdAt: '2026-01-01T00:00:02.000Z' }),
            makeMsg({ id: 'm3', createdAt: '2026-01-01T00:00:03.000Z' }),
          ],
          hasMore: false,
          nextBefore: null,
          hasNewer: false,
        }
      },
      markRead: async (_channelId, messageId) => ({ firstUnreadId: null, unreadCount: 0, lastReadId: messageId }),
    })
    const m = useMessenger({ api, autoStart: false, autoConnect: false })
    await m.refresh()
    expect(m.channels.value[0].unreadCount).toBe(2)

    expect(await m.loadAround('global', 'm2')).toBe(true)
    expect(historyCalls).toEqual([{ channelId: 'global', before: null, around: 'm2' }])
    expect(m.messages.value.map(message => message.id)).toEqual(['m2', 'm3'])

    const position = await m.markRead('global', 'm3')
    expect(position?.lastReadId).toBe('m3')
    expect(m.channels.value[0].unreadCount).toBe(0)
    expect(m.channels.value[0].firstUnreadId).toBeNull()
  })

  it('keeps distant unread history contiguous across live snapshots', async () => {
    const message = (index: number) => makeMsg({
      id: 'm' + index,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    })
    const api = createMockApi({
      snapshot: async () => ({
        user: makeUser('u1', 'Alice'),
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{ channel: makeChannel('global'), messages: [message(4), message(5)] }],
      }),
      history: async (_channelId, _before, around, after) => {
        if (around) return { messages: [message(1), message(2)], hasMore: false, nextBefore: null, hasNewer: true }
        expect(after).toBe('m2')
        return { messages: [message(3), message(4), message(5)], hasMore: false, nextBefore: null, hasNewer: false }
      },
    })
    const messenger = useMessenger({ api, autoStart: false, autoConnect: false })
    await messenger.refresh()
    await messenger.loadAround('global', 'm1')
    await messenger.refresh()
    expect(messenger.hasNewer.value).toBe(true)
    expect(messenger.messages.value.map(({ id }) => id)).toEqual(['m1', 'm2'])

    await messenger.loadNewer('global')
    await messenger.refresh()
    expect(messenger.hasNewer.value).toBe(false)
    expect(messenger.messages.value.map(({ id }) => id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })
})

describe('useMessenger deduplication and concurrency races', () => {
  it('blocks double-submit synchronously on the same channel', async () => {
    const sendGate = deferred<{ message: ChatMessage }>()
    let sendCalls = 0
    let seq = 0
    const api = createMockApi({
      send: input => {
        sendCalls += 1
        expect(input.clientId).toBe('cid-1')
        return sendGate.promise
      },
    })

    const m = useMessenger({
      api,
      autoStart: false,
      autoConnect: false,
      clientIdFactory: () => `cid-${++seq}`,
    })
    await m.refresh()
    m.setDraft('global', 'Раз')

    const p1 = m.send()
    const p2 = m.send()
    const p3 = m.send({ text: 'Два' })

    expect(sendCalls).toBe(1)
    expect(m.sending.value).toBe(true)
    expect(m.messages.value.length).toBe(1)
    expect(m.messages.value[0].status).toBe('sending')
    expect(await p2).toBeNull()
    expect(await p3).toBeNull()

    sendGate.resolve({
      message: makeMsg({ id: 'srv-1', clientId: 'cid-1', text: 'Раз' }),
    })
    const sent = await p1
    expect(sent?.id).toBe('srv-1')
    expect(m.sending.value).toBe(false)
    expect(m.messages.value.length).toBe(1)
    expect(m.messages.value[0].status).toBe('sent')
    expect(m.messages.value[0].key).toBe(canonicalMessageKey({ senderId: 'u1', clientId: 'cid-1' }))
    m.stop()
  })

  it('reuses the exact same clientId on retry and locks concurrent retries', async () => {
    const sentClientIds: string[] = []
    const retryGate = deferred<{ message: ChatMessage }>()
    let attempt = 0
    let cidSeq = 0

    const api = createMockApi({
      send: input => {
        attempt += 1
        sentClientIds.push(input.clientId)
        if (attempt === 1) return Promise.reject(new Error('Сеть недоступна'))
        return retryGate.promise
      },
    })

    const m = useMessenger({
      api,
      autoStart: false,
      autoConnect: false,
      clientIdFactory: () => `cid-${++cidSeq}`,
    })
    await m.refresh()

    const first = await m.send({ text: 'Тест повтора', media: { kind: 'sticker', code: 'sticker/1' } })
    expect(first).toBeNull()
    expect(m.messages.value.length).toBe(1)
    expect(m.messages.value[0].status).toBe('failed')
    expect(m.messages.value[0].clientId).toBe('cid-1')

    const originalKey = m.messages.value[0].key
    const r1 = m.retry('cid-1')
    const r2 = m.retry(originalKey)
    expect(attempt).toBe(2)
    expect(await r2).toBeNull()

    retryGate.resolve({
      message: makeMsg({
        id: 'srv-retry-1',
        clientId: 'cid-1',
        text: 'Тест повтора',
        media: JSON.stringify({ kind: 'sticker', code: 'sticker/1' }),
      }),
    })
    const retried = await r1
    expect(retried?.id).toBe('srv-retry-1')
    expect(sentClientIds).toEqual(['cid-1', 'cid-1'])
    expect(m.messages.value.length).toBe(1)
    expect(m.messages.value[0].status).toBe('sent')
    expect(m.messages.value[0].key).toBe(originalKey)
    m.stop()
  })

  it('preserves pending messages during refresh and reconciles without duplicates when snapshot catches up', async () => {
    const sendGate = deferred<{ message: ChatMessage }>()
    let snapshotState: ChatMessage[] = [makeMsg({ id: 'm0', clientId: 'c0', text: 'Старое', createdAt: '2026-01-01T00:00:00.000Z' })]

    const api = createMockApi({
      snapshot: async () => ({
        user: makeUser('u1', 'Alice'),
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{ channel: makeChannel('global'), messages: snapshotState }],
      }),
      send: () => sendGate.promise,
    })

    const m = useMessenger({
      api,
      autoStart: false,
      autoConnect: false,
      clientIdFactory: () => 'cid-pending',
    })
    await m.refresh()

    const sendPromise = m.send({ text: 'Новое сообщение' })
    expect(m.messages.value.length).toBe(2)

    // Snapshot arrives BEFORE backend persists the send: pending must stay visible.
    await m.refresh()
    expect(m.messages.value.length).toBe(2)
    expect(m.messages.value.some(x => x.status === 'sending' && x.clientId === 'cid-pending')).toBe(true)

    // Snapshot arrives WITH the confirmed message while send HTTP response is still in flight.
    snapshotState = [
      snapshotState[0],
      makeMsg({ id: 'm1', clientId: 'cid-pending', text: 'Новое сообщение', createdAt: '2026-01-01T00:00:02.000Z' }),
    ]
    await m.refresh()
    expect(m.messages.value.length).toBe(2)
    expect(m.messages.value.filter(x => x.clientId === 'cid-pending').length).toBe(1)
    expect(m.messages.value[1].status).toBe('sent')
    expect(m.messages.value[1].id).toBe('m1')

    // Now the send HTTP promise finally resolves: still strictly 1 copy.
    sendGate.resolve({
      message: makeMsg({ id: 'm1', clientId: 'cid-pending', text: 'Новое сообщение', createdAt: '2026-01-01T00:00:02.000Z' }),
    })
    await sendPromise
    expect(m.messages.value.length).toBe(2)
    expect(m.messages.value.filter(x => x.id === 'm1').length).toBe(1)
    m.stop()
  })

  it('keeps freshly confirmed message if a slow snapshot started earlier resolves after send', async () => {
    const staleSnap = deferred<ChatSnapshot>()
    let snapCall = 0
    const api = createMockApi({
      snapshot: () => {
        snapCall += 1
        if (snapCall === 1) {
          return Promise.resolve({
            user: makeUser('u1', 'Alice'),
            serverStatus: 'legacy',
            activeServerId: null,
            channels: [{ channel: makeChannel('global'), messages: [] }],
          })
        }
        return staleSnap.promise
      },
    })

    const m = useMessenger({ api, autoStart: false, autoConnect: false, clientIdFactory: () => 'cid-fast' })
    await m.refresh()

    const slowRefresh = m.refresh()
    await m.send({ text: 'Быстрое' })
    expect(m.messages.value.length).toBe(1)

    staleSnap.resolve({
      user: makeUser('u1', 'Alice'),
      serverStatus: 'legacy',
      activeServerId: null,
      channels: [{ channel: makeChannel('global'), messages: [] }],
    })
    await slowRefresh
    expect(m.messages.value.length).toBe(1)
    expect(m.messages.value[0].text).toBe('Быстрое')
    m.stop()
  })

  it('keeps same-text messages from different users and two separate sends distinct', async () => {
    let cid = 0
    const api = createMockApi({
      snapshot: async () => ({
        user: makeUser('u1', 'Alice'),
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{
          channel: makeChannel('global'),
          messages: [
            makeMsg({ id: 'm-bob', senderId: 'u2', senderName: 'Bob', clientId: 'cid-1', text: 'Ок', createdAt: '2026-01-01T00:00:00.000Z' }),
          ],
        }],
      }),
    })
    const m = useMessenger({ api, autoStart: false, autoConnect: false, clientIdFactory: () => `cid-${++cid}` })
    await m.refresh()
    await m.send({ text: 'Ок' })
    await m.send({ text: 'Ок' })

    expect(m.messages.value.length).toBe(3)
    expect(m.messages.value.map(x => x.id)).toEqual(['m-bob', 'srv-cid-1', 'srv-cid-2'])
    m.stop()
  })

  it('discards projected history when a server chat is separated', async () => {
    let merged = true
    const regular = makeMsg({ id: 'general' })
    const imported = makeMsg({ id: 'imported', originServerChannelId: 'server:one', importedFromServer: true })
    const api = createMockApi({
      snapshot: async () => ({
        user: makeUser(),
        serverStatus: 'active',
        activeServerId: 'one',
        mergedServerChannelIds: merged ? ['server:one'] : [],
        channels: [{ channel: makeChannel(), messages: merged ? [regular, imported] : [regular] }],
      }),
    })
    const m = useMessenger({ api, autoStart: false, autoConnect: false })
    await m.refresh()
    expect(m.messages.value).toHaveLength(2)
    merged = false
    await m.refresh()
    expect(m.messages.value.map(message => message.id)).toEqual(['general'])
    m.stop()
  })

  it('does not leak messages across channel switch or account switch', async () => {
    const dmSend = deferred<{ message: ChatMessage }>()
    let currentUser = makeUser('u1', 'Alice')
    const api = createMockApi({
      snapshot: async () => ({
        user: currentUser,
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [
          { channel: makeChannel('global'), messages: [] },
          { channel: makeChannel('dm:u1:u2', { title: 'Bob' }), messages: [] },
        ],
      }),
      send: input => {
        if (input.channelId === 'dm:u1:u2') return dmSend.promise
        return Promise.resolve({ message: makeMsg({ id: 'g1', channelId: 'global', clientId: input.clientId, text: input.text }) })
      },
    })

    const m = useMessenger({ api, autoStart: false, autoConnect: false, clientIdFactory: () => 'cid-cross' })
    await m.refresh()

    m.select('dm:u1:u2')
    const inFlight = m.send({ text: 'В личку' })
    m.select('global')

    dmSend.resolve({ message: makeMsg({ id: 'dm-m1', channelId: 'dm:u1:u2', clientId: 'cid-cross', text: 'В личку' }) })
    await inFlight
    expect(m.messagesByChannel.value['global']).toEqual([])
    expect(m.messagesByChannel.value['dm:u1:u2']?.map(x => x.id)).toEqual(['dm-m1'])

    // Account switch wipes previous user's state completely.
    currentUser = makeUser('u9', 'Charlie')
    m.setDraft('global', 'Черновик Алисы')
    await m.refresh()
    expect(m.user.value?.id).toBe('u9')
    expect(m.drafts.value['global']).toBeUndefined()
    expect(m.messagesByChannel.value['dm:u1:u2']).toEqual([])
    m.stop()
  })

  it('drops stale in-flight send after session switch', async () => {
    const oldSend = deferred<{ message: ChatMessage }>()
    let user = makeUser('u1', 'Alice')
    const api = createMockApi({
      snapshot: async () => ({
        user,
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{ channel: makeChannel('global'), messages: [] }],
      }),
      send: () => oldSend.promise,
    })

    const m = useMessenger({ api, autoStart: false, autoConnect: false, clientIdFactory: () => 'cid-old' })
    await m.refresh()
    const sendPromise = m.send({ text: 'Секрет Алисы' })

    user = makeUser('u2', 'Bob')
    await m.refresh()
    oldSend.resolve({ message: makeMsg({ id: 'old-m1', senderId: 'u1', clientId: 'cid-old', text: 'Секрет Алисы' }) })
    expect(await sendPromise).toBeNull()
    expect(m.messages.value).toEqual([])
    m.stop()
  })

  it('paginates older history once concurrently, keeps older pages on refresh, and guards stalled cursor', async () => {
    const page1 = Array.from({ length: 60 }, (_, idx) => {
      const n = idx + 61
      return makeMsg({
        id: `m-${String(n).padStart(3, '0')}`,
        clientId: `c-${n}`,
        text: `msg ${n}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
        reactions: n === 61 ? [{ emoji: ':star:', count: 2, me: true }] : [],
      })
    })
    const historyGate = deferred<{ messages: ChatMessage[]; hasMore: boolean; nextBefore: string | null }>()
    let historyCalls = 0

    const api = createMockApi({
      snapshot: async () => ({
        user: makeUser('u1', 'Alice'),
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{ channel: makeChannel('global'), messages: page1 }],
      }),
      history: () => {
        historyCalls += 1
        if (historyCalls === 1) return historyGate.promise
        return Promise.resolve({ messages: [], hasMore: true, nextBefore: 'm-050' })
      },
    })

    const m = useMessenger({ api, autoStart: false, autoConnect: false })
    await m.refresh()
    expect(m.hasOlder.value).toBe(true)

    const h1 = m.loadOlder()
    const h2 = m.loadOlder()
    expect(historyCalls).toBe(1)
    expect(await h2).toBe(false)

    // Overlap on m-061 with older empty reactions must not duplicate or clobber newer reactions.
    historyGate.resolve({
      messages: [
        makeMsg({ id: 'm-050', clientId: 'c-50', text: 'msg 50', createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 50)).toISOString() }),
        makeMsg({ id: 'm-061', clientId: 'c-61', text: 'msg 61', createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 61)).toISOString(), reactions: [] }),
      ],
      hasMore: true,
      nextBefore: 'm-050',
    })
    await h1
    expect(m.messages.value.length).toBe(61)
    expect(m.messages.value.filter(x => x.id === 'm-061').length).toBe(1)
    expect(m.messages.value.find(x => x.id === 'm-061')?.reactions).toEqual([{ emoji: ':star:', count: 2, me: true }])

    // Subsequent snapshot refresh must preserve already-loaded m-050.
    await m.refresh()
    expect(m.messages.value.length).toBe(61)
    expect(m.messages.value[0].id).toBe('m-050')

    // Stalled cursor disables further pagination cleanly.
    await m.loadOlder()
    expect(m.hasOlder.value).toBe(false)
    m.stop()
  })

  it('ignores stale player search responses', async () => {
    const slowA = deferred<{ players: Array<{ id: string; name: string }> }>()
    const fastAB = deferred<{ players: Array<{ id: string; name: string }> }>()
    const api = createMockApi({
      players: input => (input?.query === 'a' ? slowA.promise : fastAB.promise),
    })

    const m = useMessenger({ api, autoStart: false, autoConnect: false })
    const pa = m.searchPlayers('a')
    const pab = m.searchPlayers('ab')

    fastAB.resolve({ players: [{ id: 'u2', name: 'Abigail' }] })
    await pab
    expect(m.players.value.map(p => p.name)).toEqual(['Abigail'])

    slowA.resolve({ players: [{ id: 'u3', name: 'Alice' }] })
    await pa
    expect(m.players.value.map(p => p.name)).toEqual(['Abigail'])
    m.stop()
  })

  it('coalesces SSE invalidations, handles bounded fallback reconnects, and cleans up on scope dispose', async () => {
    FakeEventSource.instances = []
    let snapCalls = 0
    const api = createMockApi({
      snapshot: async () => {
        snapCalls += 1
        return {
          user: makeUser('u1', 'Alice'),
          serverStatus: 'legacy',
          activeServerId: null,
          channels: [{ channel: makeChannel('global'), messages: [] }],
        }
      },
    })

    const scope = effectScope()
    const m = scope.run(() => useMessenger({
      api,
      autoStart: true,
      autoConnect: true,
      eventSourceFactory: url => new FakeEventSource(url),
      refreshDebounceMs: 15,
      fallbackPollMs: 50,
      maxReconnectAttempts: 1,
      reconnectDelaysMs: [20],
    }))!

    await flushMicrotasks()
    expect(snapCalls).toBe(1)
    expect(FakeEventSource.instances.length).toBe(1)
    const es1 = FakeEventSource.instances[0]
    es1.emitOpen()
    expect(m.connection.value).toBe('live')

    // Burst of 3 chat events coalesces into 1 refresh.
    es1.emitEvent('chat', { epoch: 'abc1234567890def', seq: 1, action: 'message', channelId: 'global' }, 'abc1234567890def:1')
    es1.emitEvent('chat', { epoch: 'abc1234567890def', seq: 2, action: 'message', channelId: 'global' }, 'abc1234567890def:2')
    es1.emitEvent('chat', { epoch: 'abc1234567890def', seq: 3, action: 'message', channelId: 'global' }, 'abc1234567890def:3')
    await Bun.sleep(40)
    expect(snapCalls).toBe(2)

    // Hard SSE error triggers fallback polling + single bounded reconnect with ?since=...
    es1.emitError(2)
    expect(m.connection.value).toBe('fallback')
    expect(es1.closed).toBe(true)

    await Bun.sleep(35)
    expect(FakeEventSource.instances.length).toBe(2)
    expect(FakeEventSource.instances[1].url).toContain('since=abc1234567890def%3A3')

    // Second hard error hits maxReconnectAttempts -> stays in fallback without infinite reconnects.
    FakeEventSource.instances[1].emitError(2)
    await Bun.sleep(40)
    expect(FakeEventSource.instances.length).toBe(2)

    // Scope dispose closes everything and stops further polling.
    const callsBeforeStop = snapCalls
    scope.stop()
    expect(m.connection.value).toBe('closed')
    await Bun.sleep(70)
    expect(snapCalls).toBe(callsBeforeStop)
  })

  it('reconciles pending message sent before user profile loaded and handles normal DM, reaction, pack, and group flows', async () => {
    const api = createMockApi({
      react: async () => ({ reactions: [{ emoji: ':heart:', count: 2, me: true }] }),
      listGroups: async () => ({
        groups: [{
          id: 'group:g1',
          title: 'Клан',
          access: 'request',
          fullHistory: true,
          ownerId: 'u1',
          ownerName: 'Alice',
          memberCount: 1,
          joined: true,
          requested: false,
          isOwner: true,
          requestCount: 1,
        }],
      }),
      inviteGroup: async () => ({
        ok: true,
        added: ['u2'],
        members: [
          { userId: 'u1', name: 'Alice', joinedAt: '2026-01-01T00:00:00.000Z', isOwner: true },
          { userId: 'u2', name: 'Bob', joinedAt: '2026-01-01T00:01:00.000Z', isOwner: false },
        ],
      }),
      approveGroupRequest: async () => ({
        ok: true,
        members: [{ userId: 'u1', name: 'Alice', joinedAt: '2026-01-01T00:00:00.000Z', isOwner: true }],
        requests: [],
      }),
    })

    const m = useMessenger({ api, autoStart: false, autoConnect: false, clientIdFactory: () => 'cid-early' })
    // Send before initial refresh finishes (user.value === null).
    m.select('global')
    const early = await m.send({ text: 'Раннее' })
    expect(early?.status).toBe('sent')
    expect(m.messages.value.length).toBe(1)

    await m.refresh()
    expect(m.messages.value.length).toBe(1)

    const reactions = await m.react(early!.id, ':heart:')
    expect(reactions).toEqual([{ emoji: ':heart:', count: 2, me: true }])
    expect(m.messages.value[0].reactions).toEqual([{ emoji: ':heart:', count: 2, me: true }])

    const dmChannel = await m.openDirect('u2')
    expect(dmChannel?.id).toBe('dm:u1:u2')
    expect(m.activeChannelId.value).toBe('dm:u1:u2')

    const created = await m.createGroup({ title: 'Клан', access: 'request', members: ['u2'] })
    expect(created?.id).toBe('group:g1')
    expect((await m.loadGroups()).length).toBe(1)
    expect((await m.getGroupDetails('group:g1'))?.isOwner).toBe(true)
    expect((await m.inviteToGroup('group:g1', ['u2']))?.length).toBe(2)
    expect((await m.approveGroupRequest('group:g1', 'u3'))?.requests).toEqual([])
    expect((await m.updateGroup('group:g1', { title: 'Новый клан' }))?.title).toBe('Новый клан')
    expect(await m.leaveGroup('group:g1')).toBe(true)
    expect(m.channels.value.some(c => c.id === 'group:g1')).toBe(false)

    expect((await m.loadPacks())?.canViewPacks).toBe(true)
    expect(await m.collectPack('p1', true)).toBe(true)

    m.stop()
  })

  it('deduplicates web+game replay with identical clientId/message.id and reopens SSE cleanly on account switch', async () => {
    FakeEventSource.instances = []
    let currentUser = makeUser('u1', 'Alice')
    const sharedMsg = makeMsg({
      id: 'shared-msg-1',
      senderId: 'u1',
      clientId: 'shared-cid-42',
      text: 'Из игры и веба',
      createdAt: '2026-01-01T00:00:05.000Z',
    })
    let snapMessages: ChatMessage[] = [sharedMsg]

    const api = createMockApi({
      snapshot: async () => ({
        user: currentUser,
        serverStatus: 'legacy',
        activeServerId: null,
        channels: [{ channel: makeChannel('global'), messages: snapMessages }],
      }),
      send: async () => ({ message: sharedMsg }),
      history: async () => ({ messages: [sharedMsg], hasMore: false, nextBefore: null }),
    })

    const m = useMessenger({
      api,
      autoStart: true,
      autoConnect: true,
      eventSourceFactory: url => new FakeEventSource(url),
      clientIdFactory: () => 'shared-cid-42',
      refreshDebounceMs: 10,
      fallbackPollMs: 0,
    })

    await flushMicrotasks()
    expect(FakeEventSource.instances.length).toBe(1)
    const es1 = FakeEventSource.instances[0]
    es1.emitOpen()
    es1.emitEvent('ready', { epoch: '1111222233334444', seq: 7, resync: false }, '1111222233334444:7')

    // Ignore unexpected event payload types while accepting exact backend chat frame.
    es1.emitEvent('chat', { epoch: '1111222233334444', seq: 8, type: 'look', action: 'message', channelId: 'global' }, '1111222233334444:8')
    await Bun.sleep(25)
    expect(m.messages.value.length).toBe(1)

    // Repeat send with same clientId matching game-originated message already in snapshot.
    const sent = await m.send({ text: 'Из игры и веба' })
    expect(sent?.id).toBe('shared-msg-1')
    expect(m.messages.value.length).toBe(1)

    // Chat SSE invalidation + history overlap still leave exactly one copy.
    es1.emitEvent('chat', { epoch: '1111222233334444', seq: 9, type: 'chat', action: 'message', channelId: 'global' }, '1111222233334444:9')
    await Bun.sleep(25)
    expect(m.messages.value.length).toBe(1)

    // Account switch closes previous user's SSE and opens a fresh stream without old ?since=.
    currentUser = makeUser('u2', 'Bob')
    snapMessages = []
    await m.refresh()
    expect(es1.closed).toBe(true)
    expect(FakeEventSource.instances.length).toBe(2)
    expect(FakeEventSource.instances[1].url).toBe('/api/chat/events')
    expect(m.user.value?.id).toBe('u2')
    expect(m.messages.value).toEqual([])
    m.stop()
  })

  it('tracks effective chatMediaMaxBytes from snapshot and resets on reset', async () => {
    const scope = effectScope()
    let currentLimit: number | undefined = undefined
    const api = createMockApi({
      snapshot: async (): Promise<ChatSnapshot> => ({
        user: makeUser('u1', 'Alice'),
        serverStatus: 'legacy',
        activeServerId: null,
        ...(currentLimit === undefined ? {} : { chatMediaMaxBytes: currentLimit }),
        channels: [{ channel: makeChannel('global'), messages: [] }],
      }),
    })
    const m = scope.run(() => useMessenger({ api, autoStart: false, eventSourceFactory: null }))!
    expect(m.chatMediaMaxBytes.value).toBe(20 * 1024 * 1024)

    currentLimit = 12 * 1024 * 1024
    await m.refresh()
    expect(m.chatMediaMaxBytes.value).toBe(12 * 1024 * 1024)

    m.reset()
    expect(m.chatMediaMaxBytes.value).toBe(20 * 1024 * 1024)
    scope.stop()
  })
})
