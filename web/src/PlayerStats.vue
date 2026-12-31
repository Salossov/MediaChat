<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Award, ChevronDown, Clock, Compass, Hammer, MessageSquare, Pickaxe, RefreshCw, Server, Skull, Swords, Wrench } from 'lucide-vue-next'
import { errorText, get, siteUrl } from './api'
import { useSite } from './store'

const site=useSite()
const t=site.t

type Totals = {
  playtimeSec: number
  sessionsCount: number
  messagesCount: number
  blocksBroken: number
  blocksPlaced: number
  mobsKilled: number
  deaths: number
  distanceCm: number
  itemsCrafted: number
  achievementsCount: number
  lastJoinAt: number
  lastSeenAt: number
}

type ServerStat = Totals & {
  serverId: string
  serverName: string
  serverAddress: string
  serverOnline: boolean
  playerOnline: boolean
}

type SessionItem = {
  id: string
  serverId: string
  serverName: string
  startedAt: number
  lastSeenAt: number
  endedAt: number | null
  durationSec: number
  active: boolean
}

type AchievementItem = {
  serverId: string
  serverName: string
  key: string
  title: string
  category: string
  earnedAt: number
  iconItem?: string | null
  iconUrl?: string | null
}

type StatsPayload = {
  userId: string
  online: boolean
  onlineServerId: string | null
  onlineServerName: string | null
  totals: Totals
  servers: ServerStat[]
  recentSessions: SessionItem[]
  achievements: AchievementItem[]
}

const data = ref<StatsPayload | null>(null)
const loading = ref(true)
const error = ref('')
const categoryFilter = ref('all')
const brokenIcons = ref<Record<string, boolean>>({})

const categoryLabels: Record<string, string> = {
  story: 'Сюжет',
  nether: 'Незер',
  end: 'Энд',
  adventure: 'Приключения',
  husbandry: 'Хозяйство',
  general: 'Общее',
}

const categories = computed(() => {
  const present = new Set((data.value?.achievements ?? []).map(a => a.category))
  return ['all', ...Object.keys(categoryLabels).filter(key => present.has(key))]
})

const filteredAchievements = computed(() => {
  const items = data.value?.achievements ?? []
  if (categoryFilter.value === 'all') return items
  return items.filter(item => item.category === categoryFilter.value)
})

const hasMultipleServers = computed(() => {
  const ids = new Set<string>()
  for (const srv of data.value?.servers ?? []) ids.add(srv.serverId)
  for (const sess of data.value?.recentSessions ?? []) ids.add(sess.serverId)
  for (const ach of data.value?.achievements ?? []) ids.add(ach.serverId)
  return ids.size > 1
})

const flatSessions = computed(() =>
  [...(data.value?.recentSessions ?? [])].sort((a, b) =>
    Number(b.active) - Number(a.active) || b.startedAt - a.startedAt
  )
)

const serverSessionGroups = computed(() => {
  const payload = data.value
  if (!payload) return []
  const byServer = new Map<string, {
    serverId: string
    serverName: string
    serverAddress: string
    serverOnline: boolean
    playerOnline: boolean
    playtimeSec: number
    sessionsCount: number
    achievementsCount: number
    lastSeenAt: number
    sessions: SessionItem[]
  }>()
  for (const srv of payload.servers) {
    byServer.set(srv.serverId, {
      serverId: srv.serverId,
      serverName: srv.serverName,
      serverAddress: srv.serverAddress,
      serverOnline: srv.serverOnline,
      playerOnline: srv.playerOnline,
      playtimeSec: srv.playtimeSec,
      sessionsCount: srv.sessionsCount,
      achievementsCount: srv.achievementsCount,
      lastSeenAt: srv.lastSeenAt,
      sessions: [],
    })
  }
  for (const sess of payload.recentSessions) {
    let group = byServer.get(sess.serverId)
    if (!group) {
      group = {
        serverId: sess.serverId,
        serverName: sess.serverName,
        serverAddress: '',
        serverOnline: sess.active,
        playerOnline: sess.active,
        playtimeSec: sess.durationSec,
        sessionsCount: 1,
        achievementsCount: 0,
        lastSeenAt: sess.lastSeenAt,
        sessions: [],
      }
      byServer.set(sess.serverId, group)
    }
    group.sessions.push(sess)
  }
  return [...byServer.values()].sort((a, b) =>
    Number(b.playerOnline) - Number(a.playerOnline)
    || b.lastSeenAt - a.lastSeenAt
    || b.playtimeSec - a.playtimeSec
  )
})

const achievementGroups = computed(() => {
  const byServer = new Map<string, {
    serverId: string
    serverName: string
    items: AchievementItem[]
  }>()
  for (const ach of filteredAchievements.value) {
    let group = byServer.get(ach.serverId)
    if (!group) {
      group = {
        serverId: ach.serverId,
        serverName: ach.serverName,
        items: [],
      }
      byServer.set(ach.serverId, group)
    }
    group.items.push(ach)
  }
  return [...byServer.values()]
})

function safeIconUrl(ach: AchievementItem) {
  if (!ach.iconUrl) return null
  const key = ach.serverId + ':' + ach.key
  if (brokenIcons.value[key]) return null
  return siteUrl(ach.iconUrl) ?? null
}

function markIconBroken(ach: AchievementItem) {
  const key = ach.serverId + ':' + ach.key
  if (!brokenIcons.value[key]) {
    brokenIcons.value = { ...brokenIcons.value, [key]: true }
  }
}

const metrics = computed(() => {
  const t = data.value?.totals
  if (!t) return []
  return [
    { label: 'Время в игре', value: formatDuration(t.playtimeSec), icon: Clock },
    { label: 'Сеансы', value: t.sessionsCount.toLocaleString('ru'), icon: Server },
    { label: 'Сообщения', value: t.messagesCount.toLocaleString('ru'), icon: MessageSquare },
    { label: 'Сломано блоков', value: t.blocksBroken.toLocaleString('ru'), icon: Pickaxe },
    { label: 'Поставлено блоков', value: t.blocksPlaced.toLocaleString('ru'), icon: Hammer },
    { label: 'Побеждено мобов', value: t.mobsKilled.toLocaleString('ru'), icon: Swords },
    { label: 'Смерти', value: t.deaths.toLocaleString('ru'), icon: Skull },
    { label: 'Пройдено', value: formatDistance(t.distanceCm), icon: Compass },
    { label: 'Создано предметов', value: t.itemsCrafted.toLocaleString('ru'), icon: Wrench },
    { label: 'Достижения', value: t.achievementsCount.toLocaleString('ru'), icon: Award },
  ]
})

function formatDuration(sec: number) {
  const total = Math.max(0, Math.floor(sec))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (hours > 0) return `${hours} ч ${minutes} мин`
  if (minutes > 0) return `${minutes} мин`
  return `${total} сек`
}

function formatDistance(cm: number) {
  const meters = Math.max(0, cm) / 100
  if (meters >= 1000) return `${(meters / 1000).toLocaleString('ru', { maximumFractionDigits: 1 })} км`
  return `${Math.round(meters).toLocaleString('ru')} м`
}

function formatDate(ts: number) {
  if (!ts) return 'Нет данных'
  return new Date(ts).toLocaleString('ru', { dateStyle: 'medium', timeStyle: 'short' })
}

async function load() {
  loading.value = true
  error.value = ''
  brokenIcons.value = {}
  try {
    data.value = await get<StatsPayload>('/api/stats/me')
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    loading.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="pstats" :aria-label="t('Статистика игрока','Player stats')">
    <div class="pstats-head">
      <div>
        <h2>{{t('Статистика','Stats')}}</h2>
        <p v-if="data?.online" class="pstats-status">
          <span class="pstats-dot online" aria-hidden="true"></span>
          {{t('На сервере','Playing on')}} {{ data.onlineServerName }}
        </p>
      </div>
      <button class="pstats-refresh" type="button" :disabled="loading" @click="load">
        <RefreshCw :size="15" aria-hidden="true" />
        {{t('Обновить','Refresh')}}
      </button>
    </div>

    <div v-if="error" class="pstats-alert" role="alert">{{ error }}</div>
    <div v-else-if="loading && !data" class="pstats-empty" role="status">{{t('Загрузка…','Loading…')}}</div>

    <template v-else-if="data">
      <div class="pstats-grid">
        <article v-for="metric in metrics" :key="metric.label" class="pstats-kpi">
          <component :is="metric.icon" :size="17" aria-hidden="true" />
          <div>
            <strong>{{ metric.value }}</strong>
            <span>{{ metric.label }}</span>
          </div>
        </article>
      </div>

      <section class="pstats-block" aria-labelledby="pstats-sessions-title">
        <div class="pstats-block-head">
          <h3 id="pstats-sessions-title">{{ hasMultipleServers ? t('Сеансы по серверам','Sessions by server') : t('Сеансы','Sessions') }}</h3>
          <span>{{ hasMultipleServers ? serverSessionGroups.length : flatSessions.length }}</span>
        </div>
        <div v-if="hasMultipleServers ? !serverSessionGroups.length : !flatSessions.length" class="pstats-empty compact">
          {{t('Сеансов пока нет','No sessions yet')}}
        </div>
        <div v-else-if="!hasMultipleServers" class="pstats-list pstats-list-flat">
          <article v-for="sess in flatSessions" :key="sess.id" class="pstats-row">
            <div class="pstats-row-main">
              <div class="pstats-row-title">
                <strong>{{ formatDate(sess.startedAt) }}</strong>
                <span v-if="sess.active" class="pstats-pill">{{t('Идет','Active')}}</span>
              </div>
              <small v-if="!sess.active && sess.endedAt">{{t('Завершен','Ended')}} {{ formatDate(sess.endedAt) }}</small>
            </div>
            <div class="pstats-row-side">
              <strong>{{ formatDuration(sess.durationSec) }}</strong>
            </div>
          </article>
        </div>
        <div v-else class="pstats-server-groups">
          <details
            v-for="(group, index) in serverSessionGroups"
            :key="group.serverId"
            class="pstats-server-card"
            :open="group.playerOnline || index === 0"
          >
            <summary class="pstats-server-summary">
              <div class="pstats-row-main">
                <div class="pstats-row-title">
                  <span v-if="group.playerOnline" class="pstats-dot online" aria-hidden="true"></span>
                  <strong>{{ group.serverName }}</strong>
                  <span v-if="group.playerOnline" class="pstats-pill">{{t('В сети','Online')}}</span>
                  <span v-else-if="!group.serverOnline" class="pstats-pill muted">{{t('Офлайн','Offline')}}</span>
                </div>
                <small>{{ group.serverAddress || group.serverId }}</small>
              </div>
              <div class="pstats-summary-side">
                <div class="pstats-row-side">
                  <strong>{{ formatDuration(group.playtimeSec) }}</strong>
                  <small>{{ group.sessionsCount }} {{t('сеанс.','sessions')}}</small>
                </div>
                <ChevronDown class="pstats-chevron" :size="16" aria-hidden="true" />
              </div>
            </summary>
            <div class="pstats-server-body">
              <div v-if="!group.sessions.length" class="pstats-empty compact">
                {{t('Сеансов пока нет','No sessions yet')}}
              </div>
              <div v-else class="pstats-list">
                <article v-for="sess in group.sessions" :key="sess.id" class="pstats-row">
                  <div class="pstats-row-main">
                    <div class="pstats-row-title">
                      <strong>{{ formatDate(sess.startedAt) }}</strong>
                      <span v-if="sess.active" class="pstats-pill">{{t('Идет','Active')}}</span>
                    </div>
                    <small v-if="!sess.active && sess.endedAt">{{t('Завершен','Ended')}} {{ formatDate(sess.endedAt) }}</small>
                  </div>
                  <div class="pstats-row-side">
                    <strong>{{ formatDuration(sess.durationSec) }}</strong>
                  </div>
                </article>
              </div>
            </div>
          </details>
        </div>
      </section>

      <section class="pstats-block" aria-labelledby="pstats-ach-title">
        <div class="pstats-block-head">
          <h3 id="pstats-ach-title">{{t('Достижения','Advancements')}}</h3>
          <div v-if="categories.length > 2" class="pstats-filters" role="group" aria-label="Категория достижений">
            <button
              v-for="cat in categories"
              :key="cat"
              type="button"
              :class="{ active: categoryFilter === cat }"
              @click="categoryFilter = cat"
            >
              {{ cat === 'all' ? t('Все','All') : (categoryLabels[cat] ?? cat) }}
            </button>
          </div>
          <span v-else>{{ filteredAchievements.length }}</span>
        </div>
        <div v-if="!filteredAchievements.length" class="pstats-empty compact">
          {{t('Достижений пока нет','No advancements yet')}}
        </div>
        <div v-else-if="!hasMultipleServers" class="pstats-ach-grid">
          <article
            v-for="ach in filteredAchievements"
            :key="ach.serverId + ':' + ach.key"
            class="pstats-ach"
            :title="ach.iconItem || ach.key"
          >
            <span class="pstats-ach-icon">
              <img
                v-if="safeIconUrl(ach)"
                :src="safeIconUrl(ach)!"
                :alt="ach.title"
                loading="lazy"
                decoding="async"
                @error="markIconBroken(ach)"
              >
              <Award v-else :size="18" aria-hidden="true" />
            </span>
            <div>
              <strong>{{ ach.title }}</strong>
              <small>{{ categoryLabels[ach.category] ?? ach.category }}</small>
              <small>{{ formatDate(ach.earnedAt) }}</small>
            </div>
          </article>
        </div>
        <div v-else class="pstats-ach-groups">
          <div v-for="group in achievementGroups" :key="group.serverId" class="pstats-ach-group">
            <div class="pstats-ach-group-head">
              <h4>{{ group.serverName }}</h4>
              <span>{{ group.items.length }}</span>
            </div>
            <div class="pstats-ach-grid">
              <article
                v-for="ach in group.items"
                :key="ach.serverId + ':' + ach.key"
                class="pstats-ach"
                :title="ach.iconItem || ach.key"
              >
                <span class="pstats-ach-icon">
                  <img
                    v-if="safeIconUrl(ach)"
                    :src="safeIconUrl(ach)!"
                    :alt="ach.title"
                    loading="lazy"
                    decoding="async"
                    @error="markIconBroken(ach)"
                  >
                  <Award v-else :size="18" aria-hidden="true" />
                </span>
                <div>
                  <strong>{{ ach.title }}</strong>
                  <small>{{ categoryLabels[ach.category] ?? ach.category }}</small>
                  <small>{{ formatDate(ach.earnedAt) }}</small>
                </div>
              </article>
            </div>
          </div>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.pstats {
  display: grid;
  gap: 20px;
  min-width: 0;
  color: var(--text);
}

.pstats-head,
.pstats-block-head,
.pstats-ach-group-head,
.pstats-row,
.pstats-row-title,
.pstats-summary-side {
  display: flex;
  align-items: center;
  gap: 10px;
}

.pstats-head,
.pstats-block-head,
.pstats-ach-group-head,
.pstats-row {
  justify-content: space-between;
}

.pstats-head {
  flex-wrap: wrap;
}

.pstats-head h2 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
}

.pstats-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0 0;
  color: var(--dim);
  font-size: 13px;
}

.pstats-dot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--accent);
}

.pstats-refresh {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 12px;
  color: var(--text);
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 10px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.pstats-refresh:hover:enabled {
  background: var(--surface);
}

.pstats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 12px;
}

.pstats-kpi {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 12px;
  color: var(--accent);
}

.pstats-kpi div {
  display: grid;
  min-width: 0;
  gap: 2px;
}

.pstats-kpi strong {
  color: var(--text);
  font-size: 18px;
  font-weight: 600;
  line-height: 1.15;
}

.pstats-kpi span {
  color: var(--dim);
  font-size: 12px;
}

.pstats-block {
  display: grid;
  gap: 12px;
  padding: 16px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 16px;
}

.pstats-block-head {
  flex-wrap: wrap;
}

.pstats-block-head h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.pstats-block-head > span,
.pstats-ach-group-head > span {
  color: var(--dim);
  font-size: 13px;
}

.pstats-server-groups {
  display: grid;
  gap: 10px;
}

.pstats-server-card {
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
}

.pstats-server-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  cursor: pointer;
  list-style: none;
}

.pstats-server-summary::-webkit-details-marker {
  display: none;
}

.pstats-server-summary:hover {
  background: color-mix(in srgb, var(--surface) 45%, transparent);
}

.pstats-server-summary small {
  color: var(--dim);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.pstats-chevron {
  color: var(--dim);
  transition: transform 150ms ease-out;
}

.pstats-server-card[open] .pstats-chevron {
  transform: rotate(180deg);
}

.pstats-server-body {
  padding: 0 14px 12px;
  border-top: 1px solid var(--line);
}

.pstats-list {
  display: grid;
}

.pstats-list-flat {
  padding: 2px 14px;
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 12px;
}

.pstats-row {
  padding: 10px 0;
  gap: 12px;
}

.pstats-row + .pstats-row {
  border-top: 1px solid var(--line);
}

.pstats-row-main,
.pstats-row-side {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.pstats-row-side {
  text-align: right;
  white-space: nowrap;
}

.pstats-row small {
  color: var(--dim);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.pstats-pill {
  padding: 2px 8px;
  border-radius: 99px;
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
  background: var(--active);
}

.pstats-pill.muted {
  color: var(--dim);
  background: var(--well);
}

.pstats-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pstats-filters button {
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 99px;
  background: var(--night);
  color: var(--dim);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.pstats-filters button.active {
  color: var(--accent);
  background: var(--active);
  border-color: var(--accent);
}

.pstats-ach-groups {
  display: grid;
  gap: 16px;
}

.pstats-ach-group {
  display: grid;
  gap: 10px;
}

.pstats-ach-group + .pstats-ach-group {
  padding-top: 14px;
  border-top: 1px solid var(--line);
}

.pstats-ach-group-head h4 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.pstats-ach-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.pstats-ach {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 12px;
}

.pstats-ach-icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 8px;
  background: var(--well);
  border: 1px solid var(--line);
  color: var(--accent);
  overflow: hidden;
}

.pstats-ach-icon img {
  display: block;
  width: 24px;
  height: 24px;
  object-fit: contain;
  image-rendering: pixelated;
}

.pstats-ach div {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.pstats-ach strong {
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.pstats-ach small {
  color: var(--dim);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.pstats-empty {
  padding: 24px;
  text-align: center;
  color: var(--dim);
  background: var(--well);
  border: 1px dashed var(--line);
  border-radius: 12px;
  font-size: 13px;
}

.pstats-empty.compact {
  padding: 14px;
  margin-top: 10px;
  background: var(--night);
}

.pstats-alert {
  padding: 12px 14px;
  border-radius: 10px;
  color: var(--error);
  background: var(--error-bg);
  border: 1px solid var(--error-line);
  font-size: 13px;
  overflow-wrap: anywhere;
}

@media (max-width: 560px) {
  .pstats {
    gap: 14px;
  }
  .pstats-refresh {
    min-height: 44px;
    padding: 0 14px;
  }
  .pstats-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .pstats-kpi {
    min-width: 0;
    gap: 9px;
    padding: 10px 12px;
  }
  .pstats-kpi strong {
    font-size: 16px;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .pstats-block {
    min-width: 0;
    padding: 12px;
    border-radius: 12px;
  }
  .pstats-server-card,
  .pstats-ach {
    min-width: 0;
  }
  .pstats-server-body {
    padding: 0 12px 12px;
  }
  .pstats-list-flat {
    padding: 2px 12px;
  }
  .pstats-server-summary,
  .pstats-row {
    flex-direction: column;
    align-items: flex-start;
  }
  .pstats-row-title {
    flex-wrap: wrap;
  }
  .pstats-summary-side {
    width: 100%;
    justify-content: space-between;
  }
  .pstats-row-side {
    text-align: left;
    white-space: normal;
  }
  .pstats-filters button {
    min-height: 44px;
    padding: 0 12px;
  }
  .pstats-ach-grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .pstats-chevron {
    transition: none;
  }
}
</style>
