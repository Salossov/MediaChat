<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Activity, ChevronRight, Monitor, Pickaxe, RefreshCw, Settings2, TriangleAlert, Users, X } from 'lucide-vue-next'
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
const section=ref<'overview'|'players'|'alerts'|'settings'>('overview')
const playerRefresh=ref(0)
const site=useSite()
const {t}=site
const views = [
  { id: 'overview', label: ['Обзор', 'Overview'], icon: Activity },
  { id: 'players', label: ['Игроки и устройства', 'Players and devices'], icon: Users },
  { id: 'alerts', label: ['Сбои', 'Incidents'], icon: TriangleAlert },
  { id: 'settings', label: ['Настройки', 'Settings'], icon: Settings2 },
] as const
const draft = ref({
  enabled: false,
  intervalSeconds: 60,
  retentionDays: 30,
  alertThresholdSessions: 3,
  alertWindowMinutes: 60,
  alertCooldownMinutes: 60,
})

const activeOption = computed(() => metricOptions.find(option => option.key === selectedMetric.value) ?? metricOptions[0])
const activeAlerts = computed(() => versions.value.filter(item => item.alert))
const latestSample = computed(() => versions.value.reduce<string | null>((latest, item) =>
  item.lastSampleAt && (!latest || item.lastSampleAt > latest) ? item.lastSampleAt : latest, null))
const sampleCount = computed(() => versions.value.reduce((sum, item) => sum + item.samples, 0))
const chartRows = computed(() => {
  const key = selectedMetric.value
  const rows = versions.value.flatMap(item => {
    const value = item[key]
    return value == null || !Number.isFinite(value)
      ? []
      : [{ version: item.version, client: item.client, alert: item.alert, value }]
  }).sort((a, b) => b.value - a.value)
  const max = rows[0]?.value || 1
  return rows.map(item => ({ ...item, percent: item.value / max * 100 }))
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
const desktopVersionPrefix = 'MediaChat Windows '
const displayVersion = (version: string) => version.startsWith(desktopVersionPrefix) ? version.slice(desktopVersionPrefix.length) : version

const formatTime = (iso: string | null) => {
  if (!iso) return 'Нет данных'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(site.locale, { dateStyle: 'short', timeStyle: 'short' })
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
      <div class="metrics-nav" role="group" :aria-label="t('Раздел мониторинга','Monitoring view')">
        <button v-for="view in views" :key="view.id" type="button" class="metrics-tab" :aria-pressed="section===view.id"
                @click="section=view.id">
          <component :is="view.icon" :size="16" aria-hidden="true" />
          {{t(view.label[0],view.label[1])}}
        </button>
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

      <section v-else-if="section==='alerts'" class="metrics-card" aria-labelledby="metrics-alerts-title">
        <div class="adm-section-head">
          <h3 id="metrics-alerts-title">{{t('История тревог','Alert history')}}</h3>
          <span v-if="policy" class="admin-count">
            {{t('Порог','Threshold')}} {{ policy.alertThresholdSessions }} {{t('сеанс. за','sessions in')}} {{ policy.alertWindowMinutes }} {{t('мин','min')}}
          </span>
        </div>
        <div v-if="!alerts.length" class="admin-empty">{{t('Тревог за период хранения не было','No alerts in the retention period')}}</div>
        <ul v-else class="metrics-alert-list">
          <li v-for="entry in alerts" :key="entry.id" class="metrics-alert-item">
            <strong class="adm-mono">{{ entry.version }}</strong>
            <span class="adm-chip danger">{{ categoryLabel(entry.category) }}</span>
            <span>{{ entry.affectedSessions }} сеанс. за {{ entry.windowMinutes }} мин</span>
            <time :datetime="entry.createdAt">{{ formatTime(entry.createdAt) }}</time>
          </li>
        </ul>
      </section>

      <template v-else>
      <dl v-if="policy" class="metrics-summary">
        <div>
          <dt>{{t('Сбор показателей','Metrics collection')}}</dt>
          <dd class="metrics-health" :class="{ enabled: policy.enabled }">
            {{policy.enabled?t('Включен','On'):t('Выключен','Off')}}
          </dd>
        </div>
        <div>
          <dt>{{t('Получено замеров','Samples received')}}</dt>
          <dd>{{sampleCount.toLocaleString(site.locale)}}</dd>
        </div>
        <div>
          <dt>{{t('Последний замер','Latest sample')}}</dt>
          <dd><time v-if="latestSample" :datetime="latestSample">{{formatTime(latestSample)}}</time>
            <template v-else>{{t('Нет данных','No data')}}</template>
          </dd>
        </div>
        <div :class="{ 'metrics-summary-alert': activeAlerts.length }">
          <dt>{{t('Версии с активными тревогами','Versions with active alerts')}}</dt>
          <dd>{{activeAlerts.length}}</dd>
        </div>
      </dl>

      <section v-if="activeAlerts.length" class="metrics-card metrics-current-alerts" aria-labelledby="metrics-active-alerts">
        <div class="adm-section-head">
          <h3 id="metrics-active-alerts">{{t('Активные тревоги','Active alerts')}}</h3>
          <button type="button" class="admin-button admin-button-quiet admin-button-small" @click="section='alerts'">
            {{t('История','History')}}
            <ChevronRight :size="15" aria-hidden="true" />
          </button>
        </div>
        <ul class="metrics-alert-list">
          <li v-for="item in activeAlerts" :key="item.version" class="metrics-active-item">
            <TriangleAlert :size="16" aria-hidden="true" />
            <strong>{{ item.version }}</strong>
            <span v-for="category in item.alertCategories" :key="category">
              {{ categoryLabel(category) }} · {{ item.errorsBySessionWindow[category] }} {{t('сеанс.','sessions')}}
            </span>
          </li>
        </ul>
      </section>

      <section class="metrics-card" aria-labelledby="metrics-compare-title">
        <div class="adm-section-head metrics-compare-head">
          <div>
            <h3 id="metrics-compare-title">{{t('Сравнение версий','Compare versions')}}</h3>
            <p v-if="policy" class="admin-muted">
              {{ selectedMetric==='affectedSessions'
                ? t('За последние','Over the last')+' '+policy.alertWindowMinutes+' '+t('мин','min')
                : t('Средние за период хранения','Averages over the retention period') }}
            </p>
          </div>
          <label class="admin-field">
            <span class="admin-sr-only">{{t('Показатель','Metric')}}</span>
            <select v-model="selectedMetric">
              <option v-for="option in metricOptions" :key="option.key" :value="option.key">{{option.label}}</option>
            </select>
          </label>
        </div>
        <div v-if="!chartRows.length" class="admin-empty">{{t('Нет замеров выбранного показателя','No samples for this metric')}}</div>
        <ol v-else class="metrics-chart" :aria-label="activeOption.label">
          <li v-for="row in chartRows" :key="row.version" class="metrics-chart-row">
            <div class="metrics-chart-label">
              <component :is="row.client==='desktop'?Monitor:Pickaxe" :size="15" aria-hidden="true" />
              <span>{{ row.client==='desktop'?'Windows':'Minecraft' }} {{ displayVersion(row.version) }}</span>
            </div>
            <div class="metrics-chart-track" aria-hidden="true">
              <div class="metrics-chart-bar" :class="{ 'metrics-chart-bar-alert': row.alert && selectedMetric==='affectedSessions' }"
                   :style="{ width: `${row.percent}%` }"></div>
            </div>
            <div class="metrics-chart-value">{{ format(row.value, activeOption.suffix) }}</div>
          </li>
        </ol>
      </section>

      <section class="metrics-card" aria-label="Версии">
        <div class="adm-section-head">
          <h3>Версии</h3>
          <span class="admin-count">{{ versions.length }}</span>
        </div>
        <div v-if="!versions.length" class="admin-empty">Данных пока нет</div>
        <div v-else class="metrics-version-list">
          <details v-for="item in versions" :key="item.version" class="metrics-version-row">
            <summary class="metrics-version-head">
              <div class="metrics-version-title">
                <ChevronRight :size="15" aria-hidden="true" />
                <strong>{{ item.client==='desktop'?'Windows':'Minecraft' }} {{ displayVersion(item.version) }}</strong>
                <span v-if="item.alert" class="adm-chip danger">Тревога</span>
              </div>
              <span class="admin-muted">{{ item.samples }} {{t('замеров','samples')}}</span>
            </summary>
            <div class="metrics-version-detail">
              <p class="admin-muted">
                {{t('Последний замер','Latest sample')}} {{formatTime(item.lastSampleAt)}} ·
                {{item.distinctSessions}} {{t('сеанс.','sessions')}}
              </p>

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
            </div>
          </details>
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

.metrics-nav {
  display: flex;
  flex-wrap: wrap;
  column-gap: 16px;
  border-bottom: 1px solid var(--adm-line-strong);
}

.metrics-tab {
  display: inline-flex;
  align-items: center;
  min-height: 40px;
  gap: 6px;
  padding: 0 4px;
  color: var(--adm-text-2);
  background: transparent;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.metrics-tab:hover {
  color: var(--adm-text);
}

.metrics-tab[aria-pressed=true] {
  color: var(--adm-accent-text);
  border-color: var(--adm-accent-text);
}

.metrics-summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  gap: 1px;
  margin: 0;
  overflow: hidden;
  background: var(--adm-line-strong);
  border: 1px solid var(--adm-line-strong);
  border-radius: var(--adm-radius-md);
}

.metrics-summary > div {
  display: grid;
  align-content: space-between;
  gap: 6px;
  padding: 12px 16px;
  background: var(--adm-bg-sunken);
}

.metrics-summary dt {
  color: var(--adm-text-2);
  font-size: 12px;
}

.metrics-summary dd {
  margin: 0;
  color: var(--adm-text);
  font-size: 17px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.metrics-summary .metrics-health {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--adm-text-2);
}

.metrics-health.enabled {
  color: var(--adm-accent-text);
}

.metrics-health::before {
  content: '';
  width: 7px;
  height: 7px;
  background: currentColor;
  border-radius: 50%;
}

.metrics-summary .metrics-summary-alert {
  background: var(--adm-danger-soft);
}

.metrics-summary-alert dd,
.metrics-active-item svg {
  color: var(--adm-danger);
}

.metrics-active-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  padding-block: 9px;
  border-block-start: 1px solid var(--adm-line);
}

.metrics-active-item span {
  color: var(--adm-text-2);
}

.metrics-compare-head {
  flex-wrap: wrap;
}

.metrics-chart {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 4px 0 0;
  list-style: none;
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
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  color: var(--adm-text);
  overflow-wrap: anywhere;
}

.metrics-chart-label svg {
  flex: none;
  color: var(--adm-text-2);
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
}

.metrics-version-row {
  border-block-start: 1px solid var(--adm-line);
}

.metrics-version-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding: 12px 0;
  cursor: pointer;
  list-style: none;
}

.metrics-version-head::-webkit-details-marker {
  display: none;
}

.metrics-version-row[open] .metrics-version-title > svg {
  transform: rotate(90deg);
}

.metrics-version-detail {
  display: grid;
  gap: 12px;
  padding: 0 0 12px 23px;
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

@media (prefers-reduced-motion: reduce) {
  .metrics-chart-bar {
    transition: none;
  }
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
