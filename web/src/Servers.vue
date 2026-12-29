<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Activity, Plus, RefreshCw, Server, Settings2, Trash2, Users, X } from 'lucide-vue-next'
import { errorText, get, post } from './api'

type ServerSettings = {
  motd: string
  maxPlayers: number
  heartbeatIntervalSec: number
  trackStats: boolean
  trackAchievements: boolean
  publicVisible: boolean
  maintenance: boolean
}

type AdminServer = {
  id: string
  name: string
  address: string
  description: string
  motd: string
  version: string
  enabled: boolean
  sortOrder: number
  online: boolean
  maintenance: boolean
  onlineCount: number
  maxPlayers: number
  trackedOnlineCount: number
  activeSessionsCount: number
  tps: number
  mspt: number
  lastHeartbeat: number
  createdAt: string
  updatedAt: string
  settings: ServerSettings
}

type ServerDraft = {
  isNew: boolean
  id: string
  name: string
  address: string
  description: string
  enabled: boolean
  sortOrder: number
  motd: string
  maxPlayers: number
  heartbeatIntervalSec: number
  trackStats: boolean
  trackAchievements: boolean
  publicVisible: boolean
  maintenance: boolean
}

const list = ref<AdminServer[]>([])
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const draft = ref<ServerDraft | null>(null)
const confirmDeleteId = ref('')
let pollTimer = 0

const onlineServers = computed(() => list.value.filter(item => item.online).length)
const totalPlayers = computed(() => list.value.reduce((sum, item) => sum + (item.online ? item.onlineCount : 0), 0))

function blankDraft(): ServerDraft {
  return {
    isNew: true,
    id: '',
    name: '',
    address: '',
    description: '',
    enabled: true,
    sortOrder: 0,
    motd: '',
    maxPlayers: 20,
    heartbeatIntervalSec: 15,
    trackStats: true,
    trackAchievements: true,
    publicVisible: true,
    maintenance: false,
  }
}

function editServer(item: AdminServer) {
  error.value = ''
  draft.value = {
    isNew: false,
    id: item.id,
    name: item.name,
    address: item.address,
    description: item.description,
    enabled: item.enabled,
    sortOrder: item.sortOrder,
    motd: item.settings.motd,
    maxPlayers: item.settings.maxPlayers,
    heartbeatIntervalSec: item.settings.heartbeatIntervalSec,
    trackStats: item.settings.trackStats,
    trackAchievements: item.settings.trackAchievements,
    publicVisible: item.settings.publicVisible,
    maintenance: item.settings.maintenance,
  }
}

function startCreate() {
  error.value = ''
  draft.value = blankDraft()
}

async function load(quiet = false) {
  if (!quiet) loading.value = true
  error.value = ''
  try {
    const res = await get<{ servers: AdminServer[] }>('/api/admin/servers')
    list.value = res.servers
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    loading.value = false
  }
}

async function save() {
  if (!draft.value || busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const current = draft.value
    const payload = {
      id: current.id.trim().toLowerCase(),
      name: current.name.trim(),
      address: current.address.trim(),
      description: current.description.trim(),
      enabled: current.enabled,
      sortOrder: Number(current.sortOrder),
      settings: {
        motd: current.motd.trim(),
        maxPlayers: Number(current.maxPlayers),
        heartbeatIntervalSec: Number(current.heartbeatIntervalSec),
        trackStats: current.trackStats,
        trackAchievements: current.trackAchievements,
        publicVisible: current.publicVisible,
        maintenance: current.maintenance,
      },
    }
    const res = await post<{ ok: true; server: AdminServer }>('/api/admin/servers', payload)
    notice.value = current.isNew ? `Сервер ${res.server.name} добавлен` : `Настройки сервера ${res.server.name} сохранены`
    draft.value = null
    await load(true)
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

async function toggleEnabled(item: AdminServer) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await post('/api/admin/servers', { id: item.id, enabled: !item.enabled })
    notice.value = !item.enabled ? `Сервер ${item.name} включен` : `Сервер ${item.name} отключен`
    await load(true)
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

async function removeServer(item: AdminServer) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await post(`/api/admin/servers/${encodeURIComponent(item.id)}/delete`)
    confirmDeleteId.value = ''
    if (draft.value?.id === item.id) draft.value = null
    notice.value = `Сервер ${item.name} удален`
    await load(true)
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    busy.value = false
  }
}

function statusLabel(item: AdminServer) {
  if (!item.enabled) return 'Отключен'
  if (item.maintenance) return item.online ? 'Обслуживание' : 'Офлайн (обслуживание)'
  return item.online ? 'Онлайн' : 'Офлайн'
}

function statusClass(item: AdminServer) {
  if (!item.enabled) return 'disabled'
  if (item.maintenance) return 'maintenance'
  return item.online ? 'online' : 'offline'
}

function formatHeartbeat(ts: number) {
  if (!ts) return 'Сигнала еще не было'
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec} сек назад`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} мин назад`
  return new Date(ts).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
}

onMounted(() => {
  void load()
  pollTimer = window.setInterval(() => {
    if (!draft.value && !busy.value) void load(true)
  }, 15_000)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
})
</script>

<template>
  <section class="srv-admin" aria-label="Реестр игровых серверов">
    <div class="srv-head">
      <div>
        <h2>Игровые серверы</h2>
        <p>Реестр серверов Minecraft, контроль сигналов, статусы и параметры сбора статистики.</p>
      </div>
      <div class="srv-head-actions">
        <button class="srv-btn quiet" type="button" :disabled="loading || busy" @click="load()">
          <RefreshCw :size="16" />
          Обновить
        </button>
        <button class="srv-btn" type="button" :disabled="busy" @click="startCreate">
          <Plus :size="16" />
          Добавить сервер
        </button>
      </div>
    </div>

    <div class="srv-summary">
      <article class="srv-kpi">
        <Server :size="18" aria-hidden="true" />
        <div><strong>{{ list.length }}</strong><span>В реестре</span></div>
      </article>
      <article class="srv-kpi">
        <Activity :size="18" aria-hidden="true" />
        <div><strong>{{ onlineServers }}</strong><span>Онлайн сейчас</span></div>
      </article>
      <article class="srv-kpi">
        <Users :size="18" aria-hidden="true" />
        <div><strong>{{ totalPlayers }}</strong><span>Игроков в сети</span></div>
      </article>
    </div>

    <div v-if="error" class="srv-alert" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="srv-icon-btn" aria-label="Скрыть ошибку" @click="error = ''"><X :size="15" /></button>
    </div>
    <div v-if="notice" class="srv-notice" role="status">
      <span>{{ notice }}</span>
      <button type="button" class="srv-icon-btn" aria-label="Скрыть уведомление" @click="notice = ''"><X :size="15" /></button>
    </div>

    <form v-if="draft" class="srv-editor" @submit.prevent="save">
      <div class="srv-editor-head">
        <h3>{{ draft.isNew ? 'Новый сервер' : `Настройки сервера ${draft.id}` }}</h3>
        <button type="button" class="srv-icon-btn" aria-label="Закрыть форму" @click="draft = null"><X :size="17" /></button>
      </div>

      <div class="srv-form-grid">
        <label class="srv-field">
          <span>Идентификатор (MEDIA_CHAT_SERVER_ID)</span>
          <input v-model.trim="draft.id" :readonly="!draft.isNew" required maxlength="48" pattern="[a-z0-9][a-z0-9_-]{0,47}" placeholder="main">
        </label>
        <label class="srv-field">
          <span>Название</span>
          <input v-model.trim="draft.name" required maxlength="64" placeholder="Основной сервер">
        </label>
        <label class="srv-field">
          <span>Адрес (host:port)</span>
          <input v-model.trim="draft.address" required maxlength="255" placeholder="play.example.org:25565">
        </label>
        <label class="srv-field">
          <span>Порядок сортировки</span>
          <input v-model.number="draft.sortOrder" type="number" min="-1000" max="10000" step="1">
        </label>
        <label class="srv-field srv-span-2">
          <span>Описание</span>
          <input v-model.trim="draft.description" maxlength="240" placeholder="Выживание 1.21.1 для друзей">
        </label>
        <label class="srv-field srv-span-2">
          <span>Сообщение сервера (MOTD)</span>
          <input v-model.trim="draft.motd" maxlength="160" placeholder="Добро пожаловать в MediaChat">
        </label>
        <label class="srv-field">
          <span>Лимит игроков</span>
          <input v-model.number="draft.maxPlayers" type="number" min="1" max="1000" step="1" required>
        </label>
        <label class="srv-field">
          <span>Интервал сигнала (сек)</span>
          <input v-model.number="draft.heartbeatIntervalSec" type="number" min="5" max="120" step="1" required>
        </label>
      </div>

      <div class="srv-checks">
        <label><input v-model="draft.enabled" type="checkbox">Сервер включен</label>
        <label><input v-model="draft.publicVisible" type="checkbox">Показывать игрокам</label>
        <label><input v-model="draft.maintenance" type="checkbox">Режим обслуживания</label>
        <label><input v-model="draft.trackStats" type="checkbox">Собирать статистику</label>
        <label><input v-model="draft.trackAchievements" type="checkbox">Собирать достижения</label>
      </div>

      <div class="srv-editor-actions">
        <button class="srv-btn quiet" type="button" @click="draft = null">Отмена</button>
        <button class="srv-btn" type="submit" :disabled="busy">Сохранить</button>
      </div>
    </form>

    <div v-if="loading" class="srv-empty" role="status">Загружаем серверы...</div>
    <div v-else-if="!list.length" class="srv-empty">
      <p>Серверы еще не добавлены.</p>
      <p class="srv-muted">Добавьте сервер с тем же идентификатором, что указан в переменной <code>MEDIA_CHAT_SERVER_ID</code> на сервере Minecraft.</p>
    </div>
    <div v-else class="srv-list">
      <article v-for="item in list" :key="item.id" class="srv-card">
        <div class="srv-card-top">
          <div class="srv-card-title">
            <span class="srv-status-dot" :class="statusClass(item)" aria-hidden="true"></span>
            <h3>{{ item.name }}</h3>
            <code class="srv-id">{{ item.id }}</code>
            <span class="srv-chip" :class="statusClass(item)">{{ statusLabel(item) }}</span>
          </div>
          <div class="srv-card-meta">
            <span>{{ item.address }}</span>
            <span v-if="item.version">Minecraft {{ item.version }}</span>
          </div>
        </div>

        <p v-if="item.description" class="srv-desc">{{ item.description }}</p>
        <p v-if="item.motd" class="srv-motd">{{ item.motd }}</p>

        <div class="srv-metrics">
          <div>
            <small>Игроки</small>
            <strong>{{ item.onlineCount }} / {{ item.maxPlayers }}</strong>
          </div>
          <div>
            <small>Привязано онлайн</small>
            <strong>{{ item.trackedOnlineCount }}</strong>
          </div>
          <div>
            <small>TPS</small>
            <strong>{{ item.online ? item.tps.toFixed(1) : '0.0' }}</strong>
          </div>
          <div>
            <small>MSPT</small>
            <strong>{{ item.online ? item.mspt.toFixed(1) + ' мс' : '0.0 мс' }}</strong>
          </div>
          <div>
            <small>Последний сигнал</small>
            <strong>{{ formatHeartbeat(item.lastHeartbeat) }}</strong>
          </div>
        </div>

        <div class="srv-flags">
          <span class="srv-flag" :class="{ on: item.settings.publicVisible }">Публичный</span>
          <span class="srv-flag" :class="{ on: item.settings.trackStats }">Статистика</span>
          <span class="srv-flag" :class="{ on: item.settings.trackAchievements }">Достижения</span>
          <span class="srv-flag">Сигнал раз в {{ item.settings.heartbeatIntervalSec }} с</span>
        </div>

        <div class="srv-actions">
          <button class="srv-btn quiet small" type="button" :disabled="busy" @click="editServer(item)">
            <Settings2 :size="15" />
            Настроить
          </button>
          <button class="srv-btn quiet small" type="button" :disabled="busy" @click="toggleEnabled(item)">
            {{ item.enabled ? 'Отключить' : 'Включить' }}
          </button>
          <template v-if="confirmDeleteId === item.id">
            <button class="srv-btn danger small" type="button" :disabled="busy" @click="removeServer(item)">Подтвердить удаление</button>
            <button class="srv-btn quiet small" type="button" :disabled="busy" @click="confirmDeleteId = ''">Отмена</button>
          </template>
          <button v-else class="srv-btn danger-outline small" type="button" :disabled="busy" @click="confirmDeleteId = item.id">
            <Trash2 :size="15" />
            Удалить
          </button>
        </div>
      </article>
    </div>

    <p class="srv-hint">
      Игровой сервер использует переменные окружения <code>MEDIA_CHAT_URL</code>, <code>MEDIA_CHAT_SERVER_KEY</code> и <code>MEDIA_CHAT_SERVER_ID</code>.
    </p>
  </section>
</template>

<style scoped>
.srv-admin {
  display: grid;
  gap: 18px;
  min-width: 0;
  color: var(--text);
}

.srv-head,
.srv-head-actions,
.srv-editor-head,
.srv-editor-actions,
.srv-card-top,
.srv-card-title,
.srv-actions,
.srv-alert,
.srv-notice {
  display: flex;
  align-items: center;
  gap: 12px;
}

.srv-head,
.srv-editor-head,
.srv-card-top,
.srv-alert,
.srv-notice {
  justify-content: space-between;
}

.srv-head {
  align-items: flex-end;
  flex-wrap: wrap;
}

.srv-head h2 {
  margin: 0 0 6px;
  font-size: 22px;
}

.srv-head p {
  margin: 0;
  color: var(--dim);
  font-size: 14px;
}

.srv-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.srv-kpi {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 14px;
  color: var(--accent);
}

.srv-kpi div {
  display: grid;
  gap: 2px;
}

.srv-kpi strong {
  color: var(--text);
  font-size: 22px;
  line-height: 1.1;
}

.srv-kpi span {
  color: var(--dim);
  font-size: 12px;
}

.srv-editor,
.srv-card {
  display: grid;
  gap: 14px;
  padding: 18px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 15px;
}

.srv-editor-head {
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}

.srv-editor-head h3,
.srv-card-title h3 {
  margin: 0;
  font-size: 17px;
}

.srv-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.srv-span-2 {
  grid-column: 1 / -1;
}

.srv-field {
  display: grid;
  gap: 6px;
  font-size: 13px;
  color: var(--dim);
}

.srv-field input {
  min-height: 40px;
  padding: 8px 11px;
  color: var(--text);
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 9px;
  font: inherit;
}

.srv-field input:focus {
  outline: none;
  border-color: var(--accent);
}

.srv-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
}

.srv-checks label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  cursor: pointer;
}

.srv-checks input {
  width: 15px;
  height: 15px;
  accent-color: var(--key);
}

.srv-editor-actions {
  justify-content: flex-end;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

.srv-list {
  display: grid;
  gap: 12px;
}

.srv-card-title {
  flex-wrap: wrap;
  gap: 8px;
}

.srv-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  color: var(--dim);
  font-size: 13px;
}

.srv-status-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #6b767a;
}

.srv-status-dot.online {
  background: var(--accent);
}

.srv-status-dot.maintenance {
  background: #f3c46b;
}

.srv-status-dot.offline {
  background: #df7784;
}

.srv-id {
  padding: 2px 7px;
  color: var(--dim);
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 6px;
  font-size: 12px;
}

.srv-chip {
  padding: 3px 9px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 600;
  background: #2b3539;
  color: var(--dim);
}

.srv-chip.online {
  background: var(--active);
  color: var(--accent);
}

.srv-chip.maintenance {
  background: #46371c;
  color: #f6cf7c;
}

.srv-chip.offline {
  background: #42252d;
  color: #f4a4b0;
}

.srv-desc,
.srv-motd {
  margin: 0;
  font-size: 13px;
  color: var(--dim);
}

.srv-motd {
  padding: 8px 11px;
  border-left: 2px solid var(--accent);
  background: var(--night);
  border-radius: 0 8px 8px 0;
  color: var(--text);
}

.srv-metrics {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
  padding: 12px 0;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
}

.srv-metrics div {
  display: grid;
  gap: 3px;
}

.srv-metrics small {
  color: var(--dim);
  font-size: 11px;
}

.srv-metrics strong {
  font-size: 14px;
  color: var(--text);
}

.srv-flags {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.srv-flag {
  padding: 3px 8px;
  border-radius: 7px;
  border: 1px solid var(--line);
  color: var(--dim);
  font-size: 12px;
}

.srv-flag.on {
  border-color: #2f5b4d;
  background: #1a352e;
  color: var(--accent);
}

.srv-actions {
  flex-wrap: wrap;
}

.srv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 40px;
  padding: 0 14px;
  border: 0;
  border-radius: 9px;
  color: var(--ink);
  background: var(--accent);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.srv-btn:hover:enabled {
  background: #acf1d7;
}

.srv-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.srv-btn.small {
  min-height: 34px;
  padding: 0 11px;
  font-size: 12px;
}

.srv-btn.quiet {
  color: var(--text);
  background: var(--night);
  box-shadow: inset 0 0 0 1px var(--line);
}

.srv-btn.quiet:hover:enabled {
  background: #273035;
}

.srv-btn.danger {
  color: #ffe3e7;
  background: #6c2a3a;
}

.srv-btn.danger-outline {
  color: #f4a4b0;
  background: transparent;
  box-shadow: inset 0 0 0 1px #6c3643;
}

.srv-btn.danger-outline:hover:enabled {
  background: #42252d;
}

.srv-icon-btn {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 7px;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.srv-alert,
.srv-notice {
  padding: 10px 14px;
  border-radius: 10px;
  font-size: 13px;
}

.srv-alert {
  color: #ffd7dd;
  background: #552532;
  border: 1px solid #8a4152;
}

.srv-notice {
  color: #d5f9e9;
  background: #173a32;
  border: 1px solid #2e6353;
}

.srv-empty {
  padding: 28px;
  text-align: center;
  color: var(--dim);
  background: var(--well);
  border: 1px dashed var(--line);
  border-radius: 14px;
}

.srv-muted,
.srv-hint {
  margin: 0;
  color: var(--dim);
  font-size: 12px;
}

.srv-hint code,
.srv-muted code {
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--night);
  border: 1px solid var(--line);
  color: var(--text);
}

@media (max-width: 820px) {
  .srv-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 620px) {
  .srv-summary,
  .srv-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .srv-card-top {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
