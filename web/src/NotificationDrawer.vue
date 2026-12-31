<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  AtSign,
  Bell,
  Check,
  CheckCheck,
  ChevronRight,
  Megaphone,
  MessageCircle,
  RefreshCw,
  UserPlus,
  Users,
  X,
} from 'lucide-vue-next'
import { errorText, get, post } from './api'
import { useSite } from './store'
import { formatLocaleDate } from './preferences'

type Notification = {
  id: string
  kind: string
  text: string
  createdAt: string
  readAt: string | null
  channelId?: string | null
  messageId?: string | null
}
type NotificationData = { notifications: Notification[]; unread: number }

const site = useSite()
const emit = defineEmits<{
  changed: []
  'open-community': []
  'open-chat': [payload: { channelId: string; messageId: string | null }]
}>()
const dialog = ref<HTMLDialogElement>()
const data = ref<NotificationData>({ notifications: [], unread: 0 })
const loading = ref(false)
const busy = ref(false)
const openingId = ref('')
const error = ref('')
const unread = computed(() => data.value.notifications.filter(item => !item.readAt))
const read = computed(() => data.value.notifications.filter(item => !!item.readAt))
let refreshVersion = 0

async function refresh() {
  const version = ++refreshVersion
  loading.value = true
  error.value = ''
  try {
    const result = await get<NotificationData>('/api/notifications')
    if (version === refreshVersion) {
      data.value = result
      emit('changed')
    }
  } catch (cause) {
    if (version === refreshVersion) error.value = errorText(cause)
  } finally {
    if (version === refreshVersion) loading.value = false
  }
}

function open() {
  dialog.value?.showModal()
  void refresh()
}

function closeBackdrop(event: MouseEvent) {
  const bounds = dialog.value?.getBoundingClientRect()
  if (bounds && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) {
    dialog.value?.close()
  }
}

defineExpose({ open })

async function mark(id?: string) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await post(id ? '/api/notifications/read' : '/api/notifications/read-all', id ? { id } : {})
    await refresh()
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

function chatTarget(item: Notification): { channelId: string; messageId: string | null } | null {
  if (!item.channelId) return null
  if (!item.kind.startsWith('chat.')) return null
  return { channelId: item.channelId, messageId: item.messageId ?? null }
}

function actionable(item: Notification) {
  return Boolean(chatTarget(item)) || item.kind === 'friend.request'
}

function iconFor(kind: string) {
  if (kind === 'chat.dm') return MessageCircle
  if (kind === 'chat.mention') return AtSign
  if (kind === 'chat.invite' || kind === 'chat.request') return Users
  if (kind === 'friend.request' || kind === 'friend.accepted') return UserPlus
  if (kind === 'admin.announcement') return Megaphone
  return Bell
}

function label(kind: string) {
  if (kind === 'chat.dm') return site.t('Личное сообщение', 'Direct message')
  if (kind === 'chat.mention') return site.t('Упоминание', 'Mention')
  if (kind === 'chat.invite') return site.t('Приглашение', 'Invite')
  if (kind === 'chat.request') return site.t('Заявка в группу', 'Group request')
  if (kind === 'admin.announcement') return site.t('Объявление', 'Announcement')
  if (kind.startsWith('friend.')) return site.t('Друзья', 'Friends')
  return site.t('Уведомление', 'Notification')
}

function actionLabel(item: Notification) {
  if (item.kind === 'chat.mention') return site.t('К сообщению', 'Go to message')
  if (chatTarget(item)) return site.t('Открыть чат', 'Open chat')
  if (item.kind === 'friend.request') return site.t('Открыть запросы', 'Open requests')
  return ''
}

function date(value: string) {
  return formatLocaleDate(value, site.locale, { dateStyle: 'medium', timeStyle: 'short' })
}

function openFriends() {
  dialog.value?.close()
  emit('open-community')
}

async function activate(item: Notification) {
  const target = chatTarget(item)
  if (target) {
    if (openingId.value) return
    openingId.value = item.id
    try {
      if (!item.readAt) {
        try {
          await post('/api/notifications/read', { id: item.id })
          item.readAt = new Date().toISOString()
          data.value.unread = Math.max(0, data.value.unread - 1)
          emit('changed')
        } catch {
          // Opening the chat should not be blocked by a read receipt failure.
        }
      }
      dialog.value?.close()
      emit('open-chat', target)
    } finally {
      openingId.value = ''
    }
    return
  }
  if (item.kind === 'friend.request') openFriends()
}

async function markFromItem(item: Notification) {
  if (busy.value || openingId.value) return
  await mark(item.id)
}
</script>

<template>
  <dialog
    ref="dialog"
    class="notification-drawer"
    aria-labelledby="drawer-title"
    @click.self="closeBackdrop"
  >
    <header class="drawer-header">
      <div class="drawer-title">
        <span class="drawer-title-icon" aria-hidden="true"><Bell :size="18" /></span>
        <div>
          <h2 id="drawer-title">{{ site.t('Уведомления', 'Notifications') }}</h2>
          <p class="drawer-subtitle">{{ site.t('Личные сообщения, упоминания и заявки', 'Direct messages, mentions, and requests') }}</p>
        </div>
      </div>
      <div class="drawer-header-actions">
        <button
          class="drawer-icon-btn"
          type="button"
          :disabled="loading"
          :aria-label="site.t('Обновить уведомления', 'Refresh notifications')"
          :title="site.t('Обновить', 'Refresh')"
          @click="refresh"
        >
          <RefreshCw :size="17" :class="{ 'is-spinning': loading }" aria-hidden="true" />
        </button>
        <button
          class="drawer-icon-btn"
          type="button"
          :aria-label="site.t('Закрыть уведомления', 'Close notifications')"
          :title="site.t('Закрыть', 'Close')"
          autofocus
          @click="dialog?.close()"
        >
          <X :size="19" aria-hidden="true" />
        </button>
      </div>
    </header>

    <div v-if="unread.length" class="drawer-toolbar">
      <span>{{ site.t(`Непрочитанных: ${unread.length}`, `Unread: ${unread.length}`) }}</span>
      <button type="button" class="drawer-mark-all" :disabled="busy" @click="mark()">
        <CheckCheck :size="15" aria-hidden="true" />
        {{ site.t('Прочитать все', 'Mark all read') }}
      </button>
    </div>

    <div class="drawer-scroll">
      <p v-if="error" class="drawer-error" role="alert">
        {{ error }}
        <button type="button" class="drawer-retry" @click="refresh">{{ site.t('Повторить', 'Retry') }}</button>
      </p>
      <div v-if="loading && !data.notifications.length" class="drawer-empty" role="status">
        <RefreshCw :size="20" class="is-spinning" aria-hidden="true" />
        <span>{{ site.t('Загрузка уведомлений', 'Loading notifications') }}</span>
      </div>
      <div v-else-if="!data.notifications.length && !error" class="drawer-empty">
        <Bell :size="26" aria-hidden="true" />
        <strong>{{ site.t('Уведомлений пока нет', 'No notifications yet') }}</strong>
        <span>{{ site.t('Здесь появятся личные сообщения, упоминания и заявки.', 'Direct messages, mentions, and requests will appear here.') }}</span>
      </div>

      <section v-if="unread.length" class="drawer-section" aria-labelledby="drawer-unread-title">
        <h3 id="drawer-unread-title" class="drawer-section-title">
          {{ site.t('Новые', 'New') }} <span>{{ unread.length }}</span>
        </h3>
        <article v-for="item in unread" :key="item.id" class="drawer-item is-unread">
          <component :is="iconFor(item.kind)" class="drawer-item-icon" :size="17" aria-hidden="true" />
          <div class="drawer-content">
            <button
              v-if="actionable(item)"
              type="button"
              class="drawer-item-main"
              :disabled="openingId === item.id"
              @click="activate(item)"
            >
              <span class="drawer-item-top">
                <strong>{{ label(item.kind) }}</strong>
                <span class="drawer-unread-dot" aria-hidden="true" />
              </span>
              <span class="drawer-item-text">{{ item.text }}</span>
              <small>{{ date(item.createdAt) }}</small>
            </button>
            <div v-else class="drawer-item-main is-static">
              <span class="drawer-item-top"><strong>{{ label(item.kind) }}</strong></span>
              <span class="drawer-item-text">{{ item.text }}</span>
              <small>{{ date(item.createdAt) }}</small>
            </div>
            <div class="drawer-actions">
              <button
                v-if="actionable(item)"
                type="button"
                class="drawer-action-primary"
                :disabled="openingId === item.id"
                @click="activate(item)"
              >
                {{ actionLabel(item) }}
                <ChevronRight :size="14" aria-hidden="true" />
              </button>
              <button
                type="button"
                class="drawer-action-quiet"
                :disabled="busy"
                @click="markFromItem(item)"
              >
                <Check :size="14" aria-hidden="true" />
                {{ site.t('Прочитано', 'Mark read') }}
              </button>
            </div>
          </div>
        </article>
      </section>

      <details v-if="read.length" class="drawer-read" :open="!unread.length">
        <summary>
          <span>{{ site.t('Прочитанные', 'Read') }} <small>{{ read.length }}</small></span>
          <ChevronRight :size="15" class="drawer-summary-chevron" aria-hidden="true" />
        </summary>
        <article v-for="item in read" :key="item.id" class="drawer-item">
          <component :is="iconFor(item.kind)" class="drawer-item-icon" :size="17" aria-hidden="true" />
          <div class="drawer-content">
            <button
              v-if="actionable(item)"
              type="button"
              class="drawer-item-main"
              :disabled="openingId === item.id"
              @click="activate(item)"
            >
              <span class="drawer-item-top"><strong>{{ label(item.kind) }}</strong></span>
              <span class="drawer-item-text">{{ item.text }}</span>
              <small>{{ date(item.createdAt) }}</small>
            </button>
            <div v-else class="drawer-item-main is-static">
              <span class="drawer-item-top"><strong>{{ label(item.kind) }}</strong></span>
              <span class="drawer-item-text">{{ item.text }}</span>
              <small>{{ date(item.createdAt) }}</small>
            </div>
            <div v-if="actionable(item)" class="drawer-actions">
              <button
                type="button"
                class="drawer-action-primary"
                :disabled="openingId === item.id"
                @click="activate(item)"
              >
                {{ actionLabel(item) }}
                <ChevronRight :size="14" aria-hidden="true" />
              </button>
            </div>
          </div>
        </article>
      </details>
    </div>
  </dialog>
</template>

<style scoped>
.notification-drawer {
  --drawer-offset: translateX(100%);
  position: fixed;
  inset: 0 0 0 auto;
  margin: 0;
  width: min(430px, 100%);
  height: 100dvh;
  max-height: none;
  max-width: none;
  padding: 0;
  border: 0;
  border-left: 1px solid var(--line);
  border-radius: 0;
  background: var(--well);
  color: var(--text);
  overflow: hidden;
  box-shadow: -18px 0 48px color-mix(in srgb, var(--night) 55%, transparent);
  transform: var(--drawer-offset);
  opacity: 0;
  transition: transform 240ms var(--ease-out), opacity 200ms var(--ease-out), display 240ms allow-discrete, overlay 240ms allow-discrete;
}
.notification-drawer[open] {
  display: flex;
  flex-direction: column;
  transform: none;
  opacity: 1;
}
.notification-drawer::backdrop {
  background: var(--backdrop);
  opacity: 0;
  transition: opacity 200ms var(--ease-out), display 240ms allow-discrete, overlay 240ms allow-discrete;
}
.notification-drawer[open]::backdrop {
  opacity: 1;
}
@starting-style {
  .notification-drawer[open] {
    transform: var(--drawer-offset);
    opacity: 0;
  }
  .notification-drawer[open]::backdrop {
    opacity: 0;
  }
}
.drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 18px 14px;
  border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--well) 88%, var(--surface));
  flex: none;
}
.drawer-title {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}
.drawer-title-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex: none;
  border: 1px solid var(--active-line);
  border-radius: 10px;
  background: var(--active);
  color: var(--workspace-accent-text);
}
.drawer-title h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 650;
  line-height: 1.25;
}
.drawer-subtitle {
  margin: 2px 0 0;
  color: var(--dim);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.drawer-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.drawer-icon-btn {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  color: var(--dim);
}
.drawer-icon-btn:hover:enabled {
  background: var(--surface);
  color: var(--text);
}
.drawer-icon-btn:disabled {
  opacity: .5;
}
.drawer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--line);
  color: var(--dim);
  font-size: 12px;
  flex: none;
}
.drawer-mark-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 8px;
  border-radius: 8px;
  color: var(--workspace-accent-text);
  font-size: 12px;
  font-weight: 600;
}
.drawer-mark-all:hover:enabled {
  background: var(--active);
}
.drawer-mark-all:disabled {
  opacity: .5;
}
.drawer-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 10px 12px 26px;
  scrollbar-width: thin;
}
.drawer-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 4px 4px 10px;
  padding: 10px 12px;
  border: 1px solid var(--error-line);
  border-radius: 10px;
  background: var(--error-bg);
  color: var(--error);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.drawer-retry {
  flex: none;
  color: var(--error);
  font-size: 13px;
  text-decoration: underline;
}
.drawer-empty {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 54px 24px;
  color: var(--dim);
  text-align: center;
  font-size: 13px;
  line-height: 1.5;
}
.drawer-empty strong {
  color: var(--text);
  font-size: 15px;
  font-weight: 600;
}
.drawer-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 6px 8px;
  color: var(--dim);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: .02em;
}
.drawer-section-title span,
.drawer-read summary small {
  display: inline-grid;
  place-items: center;
  min-width: 19px;
  height: 19px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface);
  color: var(--dim);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.drawer-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 10px;
  border: 1px solid transparent;
  border-radius: 11px;
}
.drawer-item + .drawer-item {
  margin-top: 2px;
}
.drawer-item:hover {
  background: color-mix(in srgb, var(--surface) 70%, transparent);
}
.drawer-item.is-unread {
  border-color: var(--active-line);
  background: color-mix(in srgb, var(--active) 58%, transparent);
}
.drawer-item-icon {
  flex: none;
  margin-top: 2px;
  color: var(--dim);
}
.drawer-item.is-unread .drawer-item-icon {
  color: var(--workspace-accent-text);
}
.drawer-content {
  display: grid;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
}
.drawer-item-main {
  display: grid;
  gap: 3px;
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.drawer-item-main.is-static {
  cursor: default;
}
.drawer-item-main:disabled {
  opacity: .65;
}
.drawer-item-top {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.drawer-item-top strong {
  font-size: 12px;
  font-weight: 650;
  color: var(--dim);
}
.drawer-item.is-unread .drawer-item-top strong {
  color: var(--workspace-accent-text);
}
.drawer-unread-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--accent);
}
.drawer-item-text {
  font-size: 14px;
  line-height: 1.42;
  overflow-wrap: anywhere;
}
.drawer-item small {
  color: var(--dim);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.drawer-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin-top: 4px;
}
.drawer-action-primary,
.drawer-action-quiet {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
}
.drawer-action-primary {
  background: var(--active);
  color: var(--workspace-accent-text);
}
.drawer-action-primary:hover:enabled {
  background: var(--surface);
}
.drawer-action-quiet {
  color: var(--dim);
}
.drawer-action-quiet:hover:enabled {
  background: var(--surface);
  color: var(--text);
}
.drawer-action-primary:disabled,
.drawer-action-quiet:disabled {
  opacity: .5;
}
.drawer-read {
  margin-top: 14px;
}
.drawer-read summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 40px;
  padding: 0 8px;
  border-radius: 9px;
  color: var(--dim);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  list-style: none;
}
.drawer-read summary::-webkit-details-marker {
  display: none;
}
.drawer-read summary:hover {
  background: color-mix(in srgb, var(--surface) 60%, transparent);
}
.drawer-read summary span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.drawer-summary-chevron {
  transition: transform 160ms var(--ease-out);
}
.drawer-read[open] .drawer-summary-chevron {
  transform: rotate(90deg);
}
.drawer-read .drawer-item {
  margin-top: 2px;
}
.is-spinning {
  animation: drawer-spin 800ms linear infinite;
}
@keyframes drawer-spin {
  to { transform: rotate(360deg); }
}
@media (max-width: 680px) {
  .notification-drawer {
    --drawer-offset: translateY(100%);
    inset: auto 0 0;
    width: 100%;
    height: auto;
    max-height: calc(100dvh - env(safe-area-inset-top, 0px) - 16px);
    border: 1px solid var(--line);
    border-bottom: 0;
    border-radius: 20px 20px 0 0;
    box-shadow: 0 -18px 48px color-mix(in srgb, var(--night) 55%, transparent);
  }
  .drawer-header {
    padding: 14px 16px 12px;
  }
  .drawer-toolbar {
    padding: 8px 16px;
  }
  .drawer-scroll {
    padding: 8px 10px calc(20px + env(safe-area-inset-bottom, 0px));
  }
  .drawer-icon-btn {
    width: 44px;
    height: 44px;
  }
  .drawer-mark-all,
  .drawer-action-primary,
  .drawer-action-quiet {
    min-height: 44px;
  }
  .drawer-read summary {
    min-height: 44px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .notification-drawer {
    --drawer-offset: none;
  }
  .is-spinning {
    animation: none;
  }
}
</style>
