<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RefreshCw, X } from 'lucide-vue-next'
import MetricsPlayers from './MetricsPlayers.vue'
import { useSite } from './store'
import './admin.css'

type Policy = {
  enabled: boolean
  intervalSeconds: number
  retentionDays: number
  alertThresholdSessions: number
  alertWindowMinutes: number
  alertCooldownMinutes: number
  updatedAt: string
}

type Me = { isOwner: boolean }

type Version = {
  version: string
  client: 'desktop' | 'game'
  samples: number
  crashes: number
  distinctSessions: number
  affectedSessions: number
  fps: number | null
  frameMs: number | null
  pingMs: number | null
  cpuPercent: number | null
  memoryMb: number | null
  desktopWorkingSetMb: number | null
  logicalCpuCount: number | null
  physicalRamMb: number | null
  osVersions: string[]
  startupMs: number | null
  joinMs: number | null
  errors: Record<string, number>
  errorsBySessionWindow: Record<string, number>
  alertCategories: string[]
  alert: boolean
  lastSampleAt: string | null
}

type AlertRecord = {
  id: string
  version: string
  category: string
  affectedSessions: number
  windowMinutes: number
  createdAt: string
}

type ChartMetric = 'fps' | 'frameMs' | 'pingMs' | 'cpuPercent' | 'memoryMb' | 'desktopWorkingSetMb' | 'startupMs' | 'joinMs' | 'affectedSessions'

const metricOptions: { key: ChartMetric; label: string; suffix: string }[] = [
  { key: 'fps', label: 'FPS', suffix: 'кадр/с' },
  { key: 'frameMs', label: 'Время кадра', suffix: 'мс' },
  { key: 'pingMs', label: 'Задержка', suffix: 'мс' },
  { key: 'cpuPercent', label: 'ЦП процесса', suffix: '%' },
  { key: 'memoryMb', label: 'Память JVM', suffix: 'МиБ' },
  { key: 'desktopWorkingSetMb', label: 'Память Windows-клиента', suffix: 'МиБ' },
  { key: 'startupMs', label: 'Запуск', suffix: 'мс' },
  { key: 'joinMs', label: 'Вход', suffix: 'мс' },
  { key: 'affectedSessions', label: 'Сеансы с ошибками', suffix: 'сеанс.' },
]

const categoryLabels: Record<string, string> = {
  mixin: 'Mixin',
  memory: 'Память',
  class_missing: 'Класс не найден',
  network: 'Сеть',
  other: 'Другое',
}

const policy = ref<Policy | null>(null)
const versions = ref<Version[]>([])
const alerts = ref<AlertRecord[]>([])
const selectedMetric = ref<ChartMetric>('fps')
const loading = ref(true)
const refreshing = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const section=ref<'players'|'alerts'|'settings'>('players')
const playerRefresh=ref(0)
const {t}=useSite()
const draft = ref({
  enabled: false,
  intervalSeconds: 60,
  retentionDays: 30,
  alertThresholdSessions: 3,
  alertWindowMinutes: 60,
  alertCooldownMinutes: 60,
})

const activeOption = computed(() => metricOptions.find(option => option.key === selectedMetric.value) ?? metricOptions[0])
const chartRows = computed(() => {
  const key = selectedMetric.value
  const values = versions.value.map(v => v[key])
  const max = Math.max(1, ...values.filter((val): val is number => typeof val === 'number' && Number.isFinite(val) && val > 0))
  return versions.value.map(v => {
    const value = v[key]
    const percent = typeof value === 'number' && Number.isFinite(value) && value > 0
      ? Math.min(100, Math.round((value / max) * 1000) / 10)
      : 0
    return { version: v.version, value, percent, alert: v.alert }
  })
})

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: init.body ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : `Ошибка запроса (${response.status})`)
  return data as T
}

async function load(quiet = false) {
  if(quiet)playerRefresh.value++
  if (quiet) refreshing.value = true
  else loading.value = true
  error.value = ''
  try {
    const me = await request<Me>('/api/me')
    if (!me.isOwner) throw new Error('Этот раздел доступен только владельцу сети')
    const [p, result] = await Promise.all([
      request<Policy>('/api/metrics/policy'),
      request<{ policy: Policy; alerts?: AlertRecord[]; versions: Version[] }>('/api/admin/metrics'),
    ])
    policy.value = p
    draft.value = {
      enabled: p.enabled,
      intervalSeconds: p.intervalSeconds,
      retentionDays: p.retentionDays,
      alertThresholdSessions: p.alertThresholdSessions ?? 3,
      alertWindowMinutes: p.alertWindowMinutes ?? 60,
      alertCooldownMinutes: p.alertCooldownMinutes ?? 60,
    }
    versions.value = result.versions
    alerts.value = result.alerts ?? []
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Не удалось загрузить диагностику'
  } finally {
    loading.value = false
    refreshing.value = false
  }
}

async function save() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const saved = await request<Policy>('/api/metrics/policy', {
      method: 'POST',
      body: JSON.stringify(draft.value),
    })
    policy.value = saved
    await load(true)
    notice.value = 'Политика диагностики сохранена'
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Не удалось сохранить политику'
  } finally {
    busy.value = false
  }
}

const format = (value: number | null | undefined, suffix: string) =>
  value == null ? 'Нет данных' : `${value.toLocaleString('ru', { maximumFractionDigits: 1 })} ${suffix}`

const categoryLabel = (key: string) => categoryLabels[key] ?? key

const formatTime = (iso: string | null) => {
  if (!iso) return 'Нет данных'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
}

onMounted(() => void load())
</script>

<template>
  <section class="admin-panel metrics" aria-labelledby="metrics-title">
    <div v-if="loading" class="admin-state" role="status">Загрузка диагностики…</div>
    <template v-else>
      <div class="admin-heading">
        <div>
          <h2 id="metrics-title">{{t('Мониторинг','Monitoring')}}</h2>
        </div>
        <button
          class="admin-button admin-button-quiet admin-button-small"
          type="button"
          :disabled="refreshing || busy"
          @click="load(true)"
        >
          <RefreshCw :size="14" :class="{ 'adm-spin': refreshing }" aria-hidden="true" />
          {{t('Обновить','Refresh')}}
        </button>
      </div>
      <div class="metrics-metric-tabs" role="group" :aria-label="t('Раздел мониторинга','Monitoring view')">
        <button type="button" class="metrics-pill" :class="{active:section==='players'}" :aria-pressed="section==='players'"
                @click="section='players'">{{t('Игроки и устройства','Players and devices')}}</button>
        <button type="button" class="metrics-pill" :class="{active:section==='alerts'}" :aria-pressed="section==='alerts'"
                @click="section='alerts'">{{t('Сбои','Incidents')}}</button>
        <button type="button" class="metrics-pill" :class="{active:section==='settings'}" :aria-pressed="section==='settings'"
                @click="section='settings'">{{t('Настройки','Settings')}}</button>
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

      <MetricsPlayers v-if="section==='players'" :refresh="playerRefresh"/>
      <form v-else-if="section==='settings'" class="metrics-card" @submit.prevent="save">
        <h3>{{t('Сбор показателей','Metrics collection')}}</h3>
        <label class="admin-check metrics-toggle">
          <input v-model="draft.enabled" type="checkbox">
          Включить сбор показателей
        </label>
        <div class="metrics-policy-grid">
          <label class="admin-field">
            Интервал, с
            <input v-model.number="draft.intervalSeconds" type="number" min="15" max="3600" step="1">
          </label>
          <label class="admin-field">
            Хранение, дн.
            <input v-model.number="draft.retentionDays" type="number" min="1" max="90" step="1">
          </label>
          <label class="admin-field">
            Порог тревоги, сеансов
            <input v-model.number="draft.alertThresholdSessions" type="number" min="1" max="1000" step="1">
          </label>
          <label class="admin-field">
            Окно тревоги, мин
            <input v-model.number="draft.alertWindowMinutes" type="number" min="5" max="1440" step="1">
          </label>
          <label class="admin-field">
            Пауза уведомлений, мин
            <input v-model.number="draft.alertCooldownMinutes" type="number" min="5" max="1440" step="1">
          </label>
        </div>
        <div>
          <button class="admin-button admin-button-small" type="submit" :disabled="busy">
            {{ busy ? 'Сохранение…' : 'Сохранить политику' }}
          </button>
        </div>
      </form>

      <template v-else>
      <section class="metrics-card" aria-label="Сравнение по версиям">
        <div class="adm-section-head">
          <h3>{{ activeOption.label }} по версиям</h3>
          <span class="admin-count">Окно {{ policy?.alertWindowMinutes ?? 60 }} мин</span>
        </div>

        <div class="metrics-metric-tabs" role="group" aria-label="Показатель">
          <button
            v-for="option in metricOptions"
            :key="option.key"
            type="button"
            class="metrics-pill"
            :class="{ active: selectedMetric === option.key }"
            :aria-pressed="selectedMetric === option.key"
            @click="selectedMetric = option.key"
          >
            {{ option.label }}
          </button>
        </div>

        <div v-if="!chartRows.length" class="admin-empty">Данных пока нет</div>
        <div v-else class="metrics-chart" role="img" :aria-label="`${activeOption.label} по версиям`">
          <div v-for="row in chartRows" :key="row.version" class="metrics-chart-row">
            <div class="metrics-chart-label">
              <span class="adm-mono">{{ row.version }}</span>
              <span v-if="row.alert" class="adm-chip danger">Тревога</span>
            </div>
            <div class="metrics-chart-track">
              <div
                class="metrics-chart-bar"
                :class="{ 'metrics-chart-bar-alert': row.alert }"
                :style="{ width: row.value === null ? '0%' : `${row.percent}%` }"
              ></div>
            </div>
            <div class="metrics-chart-value">{{ format(row.value, activeOption.suffix) }}</div>
          </div>
        </div>
      </section>

      <section class="metrics-card" aria-label="Уведомления о сбоях">
        <div class="adm-section-head">
          <h3>Уведомления о сбоях</h3>
          <span class="admin-count">
            от {{ policy?.alertThresholdSessions ?? 3 }} сеанс. за {{ policy?.alertWindowMinutes ?? 60 }} мин
          </span>
        </div>
        <div v-if="!alerts.length" class="admin-empty">Тревог за период хранения не было</div>
        <ul v-else class="metrics-alert-list">
          <li v-for="entry in alerts" :key="entry.id" class="metrics-alert-item">
            <strong class="adm-mono">{{ entry.version }}</strong>
            <span class="adm-chip danger">{{ categoryLabel(entry.category) }}</span>
            <span>{{ entry.affectedSessions }} сеанс. за {{ entry.windowMinutes }} мин</span>
            <time :datetime="entry.createdAt">{{ formatTime(entry.createdAt) }}</time>
          </li>
        </ul>
      </section>

      <section class="metrics-card" aria-label="Версии">
        <div class="adm-section-head">
          <h3>Версии</h3>
          <span class="admin-count">{{ versions.length }}</span>
        </div>
        <div v-if="!versions.length" class="admin-empty">Данных пока нет</div>
        <div v-else class="metrics-version-list">
          <article v-for="item in versions" :key="item.version" class="metrics-version-row">
            <div class="metrics-version-head">
              <div class="metrics-version-title">
                <strong class="adm-mono">{{ item.version }}</strong>
                <span v-if="item.alert" class="adm-chip danger">Тревога</span>
              </div>
              <span class="admin-muted adm-mono">
                {{ formatTime(item.lastSampleAt) }}
              </span>
            </div>

            <div v-if="item.client === 'desktop'" class="metrics-kv-grid">
              <div><span>ЦП процесса</span><strong>{{ format(item.cpuPercent, '%') }}</strong></div>
              <div><span>Память приложения</span><strong>{{ format(item.desktopWorkingSetMb, 'МиБ') }}</strong></div>
              <div><span>Логические процессоры</span><strong>{{ format(item.logicalCpuCount, 'в среднем') }}</strong></div>
              <div><span>ОЗУ компьютера</span><strong>{{ format(item.physicalRamMb, 'МиБ') }}</strong></div>
              <div><span>Сборки Windows</span><strong>{{ item.osVersions?.join(', ') || 'Нет данных' }}</strong></div>
            </div>
            <div v-else class="metrics-kv-grid">
              <div><span>FPS</span><strong>{{ format(item.fps, 'кадр/с') }}</strong></div>
              <div><span>Время кадра</span><strong>{{ format(item.frameMs, 'мс') }}</strong></div>
              <div><span>Задержка</span><strong>{{ format(item.pingMs, 'мс') }}</strong></div>
              <div><span>ЦП процесса</span><strong>{{ format(item.cpuPercent, '%') }}</strong></div>
              <div><span>Память JVM</span><strong>{{ format(item.memoryMb, 'МиБ') }}</strong></div>
              <div><span>Запуск</span><strong>{{ format(item.startupMs, 'мс') }}</strong></div>
              <div><span>Вход</span><strong>{{ format(item.joinMs, 'мс') }}</strong></div>
              <div><span>Ошибки</span><strong>{{ item.crashes }}</strong></div>
            </div>

            <div v-if="Object.keys(item.errors).length" class="metrics-tags">
              <span
                v-for="(count, category) in item.errors"
                :key="category"
                class="adm-chip"
                :class="{ danger: item.alertCategories?.includes(String(category)) }"
              >
                {{ categoryLabel(String(category)) }}: {{ count }}
                <template v-if="item.errorsBySessionWindow?.[String(category)]">
                  ({{ item.errorsBySessionWindow[String(category)] }} сеанс.)
                </template>
              </span>
            </div>
          </article>
        </div>
      </section>
      </template>
    </template>
  </section>
</template>

<style scoped>
.metrics {
  gap: 16px;
}

.metrics-card {
  display: grid;
  gap: 12px;
  min-width: 0;
  padding: 20px;
  background: var(--adm-surface-raised);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-md);
}

.metrics-card h3 {
  font-size: 15px;
  font-weight: 600;
}

.metrics-toggle {
  justify-self: start;
}

.metrics-policy-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(152px, 1fr));
  gap: 12px;
}

.metrics-metric-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.metrics-pill {
  min-height: 32px;
  padding: 0 12px;
  color: var(--adm-text-2);
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-sm);
  font-size: 12px;
  font-weight: 500;
  transition: background-color 140ms var(--adm-ease), border-color 140ms var(--adm-ease), color 140ms var(--adm-ease);
}

.metrics-pill:hover {
  color: var(--adm-text);
  background: var(--adm-surface-hover);
  border-color: var(--adm-line-strong);
}

.metrics-pill.active {
  color: var(--adm-accent-text);
  background: var(--adm-accent-soft);
  border-color: var(--adm-accent-line);
}

.metrics-chart {
  display: grid;
  gap: 10px;
  padding-top: 4px;
}

.metrics-chart-row {
  display: grid;
  grid-template-columns: minmax(120px, 180px) minmax(0, 1fr) minmax(96px, 128px);
  align-items: center;
  gap: 12px;
}

.metrics-chart-label {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  color: var(--adm-text);
  overflow-wrap: anywhere;
}

.metrics-chart-track {
  height: 12px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-xs);
  overflow: hidden;
}

.metrics-chart-bar {
  height: 100%;
  background: var(--adm-accent);
  border-radius: 0 var(--adm-radius-xs) var(--adm-radius-xs) 0;
  transition: width 180ms var(--adm-ease);
}

.metrics-chart-bar-alert {
  background: var(--adm-danger);
}

.metrics-chart-value {
  text-align: right;
  font-size: 12px;
  color: var(--adm-text-2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.metrics-alert-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.metrics-alert-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 10px 12px;
  background: var(--adm-danger-soft);
  border: 1px solid var(--adm-danger-line);
  border-radius: var(--adm-radius-sm);
  font-size: 13px;
  color: var(--adm-text);
}

.metrics-alert-item time {
  margin-left: auto;
  color: var(--adm-text-2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.metrics-version-list {
  display: grid;
  gap: 10px;
}

.metrics-version-row {
  display: grid;
  gap: 12px;
  padding: 14px 16px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-sm);
}

.metrics-version-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
}

.metrics-version-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.metrics-version-title strong {
  color: var(--adm-text);
  font-size: 14px;
  font-weight: 600;
}

.metrics-kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(124px, 1fr));
  gap: 10px 12px;
}

.metrics-kv-grid > div {
  display: grid;
  gap: 2px;
}

.metrics-kv-grid span {
  color: var(--adm-text-3);
  font-size: 11px;
}

.metrics-kv-grid strong {
  color: var(--adm-text);
  font-size: 13px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.metrics-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

@media (max-width: 640px) {
  .metrics-card {
    padding: 16px;
  }

  .metrics-chart-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }

  .metrics-chart-track {
    grid-column: 1 / -1;
    order: 3;
  }
}
</style>
