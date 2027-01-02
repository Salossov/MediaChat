<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Plus, RefreshCw, Settings2, Trash2, X } from 'lucide-vue-next'
import { errorText, get, post } from './api'
import { useSite } from './store'
import TabTextField from './TabTextField.vue'
import { tabTextRuns } from './tabText'

const site = useSite()

type TabMetricsMode = 'inherit' | 'off' | 'custom'
const DEFAULT_TAB_METRICS = 'TPS {tps}, MSPT {mspt}, {used} / {allocated}'
const MAX_TAB_TEXT_LENGTH = 512
const MAX_TAB_TEXT_LINES = 8
const MAX_TAB_METRICS_LENGTH = 240
const TAB_METRIC_TOKENS = [
  { token: '{tps}', ru: 'Тактов в секунду', en: 'Ticks per second', sample: '19.8' },
  { token: '{mspt}', ru: 'Время такта', en: 'Time per tick', sample: '12.4' },
  { token: '{used}', ru: 'Занятая память', en: 'Used memory', sample: '1856 MiB' },
  { token: '{allocated}', ru: 'Выделенная память', en: 'Allocated memory', sample: '4096 MiB' },
] as const

type ServerSettings = {
  motd: string
  maxPlayers: number
  heartbeatIntervalSec: number
  trackStats: boolean
  trackAchievements: boolean
  publicVisible: boolean
  maintenance: boolean
  tabHeader?: string
  tabFooter?: string
  tabMetricsFormat?: string | null
}

type AdminServer = {
  id: string
  name: string
  chatMerged: boolean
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
  tabHeader: string
  tabFooter: string
  tabMetricsMode: TabMetricsMode
  tabMetricsFormat: string
}

const list = ref<AdminServer[]>([])
const loading = ref(true)
const refreshing = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const draft = ref<ServerDraft | null>(null)
const tabMetricsInput = ref<HTMLInputElement | null>(null)
const confirmDeleteId = ref('')
const confirmChatMergeId = ref('')
let pollTimer = 0

const onlineServers = computed(() => list.value.filter(item => item.online).length)
const totalPlayers = computed(() => list.value.reduce((sum, item) => sum + (item.online ? item.onlineCount : 0), 0))
const tabPreview = computed(() => {
  const current = draft.value
  if (!current) return null
  const format = current.tabMetricsMode === 'custom' ? current.tabMetricsFormat : ''
  const metrics = TAB_METRIC_TOKENS.reduce((line, { token, sample }) => line.replaceAll(token, sample), format)
  if (!current.tabHeader && !current.tabFooter && !metrics) return null
  return { header: tabTextRuns(current.tabHeader), footer: tabTextRuns(current.tabFooter), metrics: tabTextRuns(metrics) }
})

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
    tabHeader: '',
    tabFooter: '',
    tabMetricsMode: 'inherit',
    tabMetricsFormat: DEFAULT_TAB_METRICS,
  }
}

function editServer(item: AdminServer) {
  error.value = ''
  const metrics = item.settings.tabMetricsFormat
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
    tabHeader: item.settings.tabHeader ?? '',
    tabFooter: item.settings.tabFooter ?? '',
    tabMetricsMode: metrics == null ? 'inherit' : metrics === '' ? 'off' : 'custom',
    tabMetricsFormat: metrics || DEFAULT_TAB_METRICS,
  }
}

function startCreate() {
  error.value = ''
  draft.value = blankDraft()
}

async function insertTabMetric(token: string) {
  const current = draft.value
  const input = tabMetricsInput.value
  if (!current || !input || current.tabMetricsMode !== 'custom') return
  const start = input.selectionStart ?? current.tabMetricsFormat.length
  const end = input.selectionEnd ?? start
  if (current.tabMetricsFormat.length - (end - start) + token.length > MAX_TAB_METRICS_LENGTH) return
  current.tabMetricsFormat = current.tabMetricsFormat.slice(0, start) + token + current.tabMetricsFormat.slice(end)
  const caret = start + token.length
  await nextTick()
  input.focus()
  input.setSelectionRange(caret, caret)
}

async function load(quiet = false, fromPoll = false) {
  if (quiet) refreshing.value = true
  else loading.value = true
  if (!fromPoll) error.value = ''
  try {
    const res = await get<{ servers: AdminServer[] }>('/api/admin/servers')
    list.value = res.servers
    if (fromPoll) error.value = ''
  } catch (cause) {
    if (!fromPoll) error.value = errorText(cause)
  } finally {
    loading.value = false
    refreshing.value = false
  }
}

async function save() {
  if (!draft.value || busy.value) return
  if ([draft.value.tabHeader, draft.value.tabFooter].some(value => value.split('\n').length > MAX_TAB_TEXT_LINES)) {
    error.value = site.t(`В заголовке и подвале может быть до ${MAX_TAB_TEXT_LINES} строк`, `The header and footer can each have up to ${MAX_TAB_TEXT_LINES} lines`)
    return
  }
  if (draft.value.tabMetricsMode === 'custom' && !draft.value.tabMetricsFormat.trim()) {
    error.value = site.t('Введите шаблон метрик', 'Enter a metrics template')
    tabMetricsInput.value?.focus()
    return
  }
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
        tabHeader: current.tabHeader,
        tabFooter: current.tabFooter,
        tabMetricsFormat: current.tabMetricsMode === 'inherit' ? null : current.tabMetricsMode === 'off' ? '' : current.tabMetricsFormat.trim(),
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
  notice.value = ''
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

async function setChatMerge(item: AdminServer, enabled: boolean) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await post(`/api/admin/servers/${encodeURIComponent(item.id)}/chat-merge`, { enabled })
    confirmChatMergeId.value = ''
    notice.value = enabled ? site.t('Чаты объединены', 'Chats merged') : site.t('Чаты разделены', 'Chats separated')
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
  notice.value = ''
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
  if (!ts) return 'Сигнала не было'
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 60) return `${diffSec} с назад`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} мин назад`
  return new Date(ts).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
}

onMounted(() => {
  void load()
  pollTimer = window.setInterval(() => {
    if (!draft.value && !busy.value) void load(true, true)
  }, 15_000)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
})
</script>

<template>
  <section class="admin-panel srv-admin" aria-label="Игровые серверы">
    <div class="admin-heading">
      <div>
        <h2>Серверы</h2>
        <p>Контроль сигналов и параметров статистики Minecraft</p>
      </div>
      <div class="srv-head-actions">
        <button class="admin-button admin-button-quiet admin-button-small" type="button" :disabled="loading || refreshing || busy" @click="load(true)">
          <RefreshCw :size="14" :class="{ 'adm-spin': refreshing }" aria-hidden="true" />
          Обновить
        </button>
        <button class="admin-button admin-button-small" type="button" :disabled="busy" @click="startCreate">
          <Plus :size="14" aria-hidden="true" />
          Добавить сервер
        </button>
      </div>
    </div>

    <div class="srv-summary">
      <article class="srv-kpi">
        <span>В реестре</span>
        <strong>{{ list.length }}</strong>
      </article>
      <article class="srv-kpi">
        <span>Онлайн сейчас</span>
        <strong>{{ onlineServers }}</strong>
      </article>
      <article class="srv-kpi">
        <span>Игроков в сети</span>
        <strong>{{ totalPlayers }}</strong>
      </article>
    </div>

    <div v-if="error" class="admin-alert" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="admin-icon-button" aria-label="Скрыть ошибку" @click="error = ''">
        <X :size="14" />
      </button>
    </div>
    <div v-if="notice" class="admin-notice" role="status">
      <span>{{ notice }}</span>
      <button type="button" class="admin-icon-button" aria-label="Скрыть уведомление" @click="notice = ''">
        <X :size="14" />
      </button>
    </div>

    <form v-if="draft" class="srv-editor" @submit.prevent="save">
      <div class="admin-editor-head">
        <h3>{{ draft.isNew ? 'Новый сервер' : `Сервер ${draft.id}` }}</h3>
        <button type="button" class="admin-icon-button" aria-label="Закрыть форму" @click="draft = null">
          <X :size="16" />
        </button>
      </div>

      <div class="srv-form-grid">
        <label class="admin-field">
          Идентификатор (MEDIA_CHAT_SERVER_ID)
          <input v-model.trim="draft.id" :readonly="!draft.isNew" required maxlength="48" pattern="[a-z0-9][a-z0-9_-]{0,47}" placeholder="main">
        </label>
        <label class="admin-field">
          Название
          <input v-model.trim="draft.name" required maxlength="64" placeholder="Основной сервер">
        </label>
        <label class="admin-field">
          Адрес (host:port)
          <input v-model.trim="draft.address" required maxlength="255" placeholder="play.example.org:25565">
        </label>
        <label class="admin-field">
          Порядок сортировки
          <input v-model.number="draft.sortOrder" type="number" min="-1000" max="10000" step="1">
        </label>
        <label class="admin-field srv-span-2">
          Описание
          <input v-model.trim="draft.description" maxlength="240" placeholder="Выживание 1.21.1">
        </label>
        <label class="admin-field srv-span-2">
          Сообщение сервера (MOTD)
          <input v-model.trim="draft.motd" maxlength="160" placeholder="Добро пожаловать в MediaChat">
        </label>
        <label class="admin-field">
          Лимит игроков
          <input v-model.number="draft.maxPlayers" type="number" min="1" max="1000" step="1" required>
        </label>
        <label class="admin-field">
          Интервал сигнала, с
          <input v-model.number="draft.heartbeatIntervalSec" type="number" min="5" max="120" step="1" required>
        </label>
      </div>

      <div class="srv-checks">
        <label class="admin-check"><input v-model="draft.enabled" type="checkbox">Сервер включен</label>
        <label class="admin-check"><input v-model="draft.publicVisible" type="checkbox">Показывать игрокам</label>
        <label class="admin-check"><input v-model="draft.maintenance" type="checkbox">Режим обслуживания</label>
        <label class="admin-check"><input v-model="draft.trackStats" type="checkbox">Собирать статистику</label>
        <label class="admin-check"><input v-model="draft.trackAchievements" type="checkbox">Собирать достижения</label>
      </div>

      <fieldset class="srv-tab-settings" :disabled="busy">
        <legend>{{ site.t('Список игроков (TAB)', 'Player list (TAB)') }}</legend>
        <div class="srv-form-grid">
          <TabTextField v-model="draft.tabHeader" :label="site.t('Заголовок', 'Header')" :max-length="MAX_TAB_TEXT_LENGTH" />
          <TabTextField v-model="draft.tabFooter" :label="site.t('Подвал', 'Footer')" :max-length="MAX_TAB_TEXT_LENGTH" />
          <label class="admin-field srv-span-2">
            {{ site.t('Метрики в подвале', 'Metrics in footer') }}
            <select v-model="draft.tabMetricsMode">
              <option value="inherit">{{ site.t('По настройке сервера', 'Use server settings') }}</option>
              <option value="off">{{ site.t('Скрыть', 'Hide') }}</option>
              <option value="custom">{{ site.t('Свой шаблон', 'Custom template') }}</option>
            </select>
          </label>
          <div v-if="draft.tabMetricsMode === 'custom'" class="srv-tab-format srv-span-2">
            <label class="admin-field">
              {{ site.t('Шаблон метрик', 'Metrics template') }}
              <input ref="tabMetricsInput" v-model="draft.tabMetricsFormat" type="text" :maxlength="MAX_TAB_METRICS_LENGTH" required>
            </label>
            <div class="srv-tab-tokens" role="group" :aria-label="site.t('Вставить метрику', 'Insert metric')">
              <button v-for="metric in TAB_METRIC_TOKENS" :key="metric.token" class="admin-button admin-button-quiet admin-button-small"
                type="button" :aria-label="site.t(`Вставить ${metric.ru.toLowerCase()}`, `Insert ${metric.en.toLowerCase()}`)"
                :title="site.t(metric.ru, metric.en)" @click="insertTabMetric(metric.token)">
                <code>{{ metric.token }}</code>
              </button>
            </div>
            <p class="admin-hint">{{ site.t('Метрики обновляются каждые 15 секунд.', 'Metrics refresh every 15 seconds.') }}</p>
          </div>
          <div v-if="tabPreview" class="srv-tab-preview srv-span-2">
            <span class="admin-hint">{{ site.t('Предпросмотр', 'Preview') }}</span>
            <div class="srv-tab-preview-list">
              <div v-if="tabPreview.header.length"><span v-for="(run, index) in tabPreview.header" :key="index" :style="run.style">{{ run.text }}</span></div>
              <div class="srv-tab-preview-player">PlayerOne<span aria-hidden="true">20 ms</span></div>
              <div v-if="tabPreview.footer.length"><span v-for="(run, index) in tabPreview.footer" :key="index" :style="run.style">{{ run.text }}</span></div>
              <div v-if="tabPreview.metrics.length"><span v-for="(run, index) in tabPreview.metrics" :key="index" :style="run.style">{{ run.text }}</span></div>
            </div>
          </div>
        </div>
      </fieldset>

      <div class="admin-editor-actions">
        <button class="admin-button admin-button-quiet admin-button-small" type="button" @click="draft = null">Отмена</button>
        <button class="admin-button admin-button-small" type="submit" :disabled="busy">Сохранить</button>
      </div>
    </form>

    <div v-if="loading" class="admin-state" role="status">Загрузка серверов…</div>
    <div v-else-if="!list.length" class="admin-empty">
      <span>Серверы еще не добавлены</span>
      <span class="admin-hint">Идентификатор должен совпадать с <code>MEDIA_CHAT_SERVER_ID</code> на сервере Minecraft</span>
    </div>
    <div v-else class="srv-list">
      <article v-for="item in list" :key="item.id" class="srv-card">
        <div class="srv-card-top">
          <div class="srv-card-title">
            <span class="srv-status-dot" :class="statusClass(item)" aria-hidden="true"></span>
            <h3>{{ item.name }}</h3>
            <code class="srv-id">{{ item.id }}</code>
            <span class="adm-chip" :class="item.maintenance ? 'warn' : item.online && item.enabled ? 'accent' : item.enabled ? 'danger' : ''">
              {{ statusLabel(item) }}
            </span>
          </div>
          <div class="srv-card-meta">
            <span class="adm-mono">{{ item.address }}</span>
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
            <strong>{{ item.online ? `${item.mspt.toFixed(1)} мс` : '0.0 мс' }}</strong>
          </div>
          <div>
            <small>Последний сигнал</small>
            <strong>{{ formatHeartbeat(item.lastHeartbeat) }}</strong>
          </div>
        </div>

        <div class="srv-flags">
          <span v-if="item.chatMerged" class="adm-chip accent">{{ site.t('Объединен с общим чатом', 'Merged with general chat') }}</span>
          <span class="adm-chip" :class="{ accent: item.settings.publicVisible }">Публичный</span>
          <span class="adm-chip" :class="{ accent: item.settings.trackStats }">Статистика</span>
          <span class="adm-chip" :class="{ accent: item.settings.trackAchievements }">Достижения</span>
          <span class="adm-chip">Сигнал каждые {{ item.settings.heartbeatIntervalSec }} с</span>
        </div>

        <div class="srv-actions">
          <button class="admin-button admin-button-quiet admin-button-small" type="button" :disabled="busy" @click="editServer(item)">
            <Settings2 :size="14" aria-hidden="true" />
            Настроить
          </button>
          <button class="admin-button admin-button-quiet admin-button-small" type="button" :disabled="busy" @click="toggleEnabled(item)">
            {{ item.enabled ? 'Отключить' : 'Включить' }}
          </button>
          <button v-if="item.chatMerged" class="admin-button admin-button-quiet admin-button-small" type="button"
            :disabled="busy" @click="setChatMerge(item, false)">{{ site.t('Разделить чаты', 'Separate chats') }}</button>
          <button v-else class="admin-button admin-button-quiet admin-button-small" type="button" :disabled="busy"
            :aria-expanded="confirmChatMergeId === item.id" @click="confirmChatMergeId = confirmChatMergeId === item.id ? '' : item.id">
            {{ site.t('Объединить с общим', 'Merge with general') }}
          </button>
          <template v-if="confirmDeleteId === item.id">
            <button class="admin-button admin-button-danger admin-button-small" type="button" :disabled="busy" @click="removeServer(item)">
              Подтвердить
            </button>
            <button class="admin-button admin-button-quiet admin-button-small" type="button" :disabled="busy" @click="confirmDeleteId = ''">
              Отмена
            </button>
          </template>
          <button v-else class="admin-button admin-button-danger admin-button-small" type="button" :disabled="busy" @click="confirmDeleteId = item.id">
            <Trash2 :size="14" aria-hidden="true" />
            Удалить
          </button>
        </div>
        <div v-if="confirmChatMergeId === item.id" class="srv-actions">
          <span class="admin-hint">{{ site.t('Всем участникам общего чата станет доступна история этого сервера.', 'Everyone in general chat will be able to read this server’s history.') }}</span>
          <button class="admin-button admin-button-small" type="button" :disabled="busy" @click="setChatMerge(item, true)">{{ site.t('Объединить', 'Merge') }}</button>
        </div>
      </article>
    </div>

    <p class="admin-hint srv-env-hint">
      Переменные игрового сервера: <code>MEDIA_CHAT_URL</code>, <code>MEDIA_CHAT_SERVER_KEY</code>, <code>MEDIA_CHAT_SERVER_ID</code>
    </p>
  </section>
</template>

<style scoped>
.srv-admin {
  gap: 16px;
}

.srv-head-actions,
.srv-card-top,
.srv-card-title,
.srv-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.srv-card-top {
  justify-content: space-between;
  flex-wrap: wrap;
}

.srv-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.srv-kpi {
  display: grid;
  gap: 4px;
  padding: 16px 20px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-md);
}

.srv-kpi span {
  color: var(--adm-text-3);
  font-size: 12px;
}

.srv-kpi strong {
  color: var(--adm-text);
  font-size: 24px;
  font-weight: 600;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
}

.srv-editor,
.srv-card {
  display: grid;
  gap: 14px;
  padding: 20px;
  background: var(--adm-surface-raised);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-md);
}

.srv-card-title h3 {
  font-size: 15px;
  font-weight: 600;
}

.srv-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.srv-span-2 {
  grid-column: 1 / -1;
}

.srv-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.srv-tab-settings {
  min-width: 0;
  margin: 0;
  padding: 14px;
  border: 1px solid var(--adm-line-strong);
  border-radius: var(--adm-radius-sm);
}

.srv-tab-settings legend {
  padding-inline: 5px;
  color: var(--adm-text);
  font-size: 13px;
  font-weight: 600;
}

.srv-tab-settings textarea {
  min-height: 60px;
  resize: vertical;
}

.srv-tab-format,
.srv-tab-preview {
  display: grid;
  gap: 7px;
}

.srv-tab-tokens {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.srv-tab-tokens button {
  min-height: 28px;
}

.srv-tab-preview-list {
  display: grid;
  gap: 3px;
  width: min(100%, 30rem);
  padding: 8px;
  background: #181818;
  color: #fff;
  border: 1px solid var(--adm-line-strong);
  border-radius: var(--adm-radius-xs);
  font-size: 12px;
  text-align: center;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.srv-tab-preview-player {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 6px;
  background: #ffffff20;
  text-align: left;
}

.srv-tab-preview-player span {
  color: #b7d9c4;
}

.srv-list {
  display: grid;
  gap: 12px;
}

.srv-card-title {
  flex-wrap: wrap;
}

.srv-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  color: var(--adm-text-3);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.srv-status-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--adm-text-3);
}

.srv-status-dot.online {
  background: var(--adm-ok);
}

.srv-status-dot.maintenance {
  background: var(--adm-warn);
}

.srv-status-dot.offline {
  background: var(--adm-danger);
}

.srv-id {
  padding: 2px 6px;
  color: var(--adm-text-2);
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-xs);
  font-size: 11px;
}

.srv-desc,
.srv-motd {
  color: var(--adm-text-2);
  font-size: 13px;
}

.srv-motd {
  padding: 8px 12px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-sm);
  color: var(--adm-text);
}

.srv-metrics {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 12px;
  padding: 12px 0;
  border-top: 1px solid var(--adm-line);
  border-bottom: 1px solid var(--adm-line);
}

.srv-metrics div {
  display: grid;
  gap: 2px;
}

.srv-metrics small {
  color: var(--adm-text-3);
  font-size: 11px;
}

.srv-metrics strong {
  color: var(--adm-text);
  font-size: 13px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.srv-flags,
.srv-actions {
  flex-wrap: wrap;
}

.srv-flags {
  display: flex;
  gap: 6px;
}

.srv-env-hint code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  color: var(--adm-text-2);
  font-size: 11px;
}

@media (max-width: 820px) {
  .srv-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 640px) {
  .srv-summary,
  .srv-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .srv-editor,
  .srv-card {
    padding: 16px;
  }

  .srv-card-top {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
