<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Award, Clock, Compass, Hammer, MessageSquare, Pickaxe, RefreshCw, Server, Skull, Swords, Wrench } from 'lucide-vue-next'
import { errorText, get } from './api'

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
  <section class="pstats" aria-label="Статистика игрока">
    <div class="pstats-head">
      <div>
        <h2>Игровая статистика</h2>
        <p class="pstats-status">
          <span class="pstats-dot" :class="{ online: data?.online }" aria-hidden="true"></span>
          <template v-if="data?.online">
            В сети на сервере <strong>{{ data.onlineServerName }}</strong>
          </template>
          <template v-else-if="data">
            Сейчас не в сети
          </template>
          <template v-else>
            Загружаем статус...
          </template>
        </p>
      </div>
      <button class="pstats-refresh" type="button" :disabled="loading" @click="load">
        <RefreshCw :size="15" />
        Обновить
      </button>
    </div>

    <div v-if="error" class="pstats-alert" role="alert">{{ error }}</div>
    <div v-else-if="loading && !data" class="pstats-empty" role="status">Загружаем статистику...</div>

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

      <section class="pstats-block" aria-labelledby="pstats-servers-title">
        <div class="pstats-block-head">
          <h3 id="pstats-servers-title">По серверам</h3>
          <span>{{ data.servers.length }}</span>
        </div>
        <div v-if="!data.servers.length" class="pstats-empty compact">
          Вы еще не заходили на игровые серверы MediaChat.
        </div>
        <div v-else class="pstats-list">
          <article v-for="srv in data.servers" :key="srv.serverId" class="pstats-row">
            <div class="pstats-row-main">
              <div class="pstats-row-title">
                <span class="pstats-dot" :class="{ online: srv.playerOnline }" aria-hidden="true"></span>
                <strong>{{ srv.serverName }}</strong>
                <span v-if="srv.playerOnline" class="pstats-pill">Сейчас здесь</span>
                <span v-else-if="!srv.serverOnline" class="pstats-pill muted">Сервер офлайн</span>
              </div>
              <small>{{ srv.serverAddress || srv.serverId }} · {{ srv.sessionsCount }} сеансов · {{ srv.achievementsCount }} достижений</small>
            </div>
            <div class="pstats-row-side">
              <strong>{{ formatDuration(srv.playtimeSec) }}</strong>
              <small>{{ srv.lastSeenAt ? formatDate(srv.lastSeenAt) : 'Нет активности' }}</small>
            </div>
          </article>
        </div>
      </section>

      <section class="pstats-block" aria-labelledby="pstats-sessions-title">
        <div class="pstats-block-head">
          <h3 id="pstats-sessions-title">Последние сеансы</h3>
          <span>{{ data.recentSessions.length }}</span>
        </div>
        <div v-if="!data.recentSessions.length" class="pstats-empty compact">
          Записанных сеансов пока нет.
        </div>
        <div v-else class="pstats-list">
          <article v-for="sess in data.recentSessions" :key="sess.id" class="pstats-row">
            <div class="pstats-row-main">
              <div class="pstats-row-title">
                <strong>{{ sess.serverName }}</strong>
                <span v-if="sess.active" class="pstats-pill">Идет сейчас</span>
              </div>
              <small>Начало: {{ formatDate(sess.startedAt) }}</small>
            </div>
            <div class="pstats-row-side">
              <strong>{{ formatDuration(sess.durationSec) }}</strong>
              <small>{{ sess.active ? 'Активный сеанс' : 'Завершен' }}</small>
            </div>
          </article>
        </div>
      </section>

      <section class="pstats-block" aria-labelledby="pstats-ach-title">
        <div class="pstats-block-head">
          <h3 id="pstats-ach-title">Достижения</h3>
          <div v-if="categories.length > 2" class="pstats-filters" role="group" aria-label="Категория достижений">
            <button
              v-for="cat in categories"
              :key="cat"
              type="button"
              :class="{ active: categoryFilter === cat }"
              @click="categoryFilter = cat"
            >
              {{ cat === 'all' ? 'Все' : (categoryLabels[cat] ?? cat) }}
            </button>
          </div>
        </div>
        <div v-if="!filteredAchievements.length" class="pstats-empty compact">
          Достижения еще не получены.
        </div>
        <div v-else class="pstats-ach-grid">
          <article v-for="ach in filteredAchievements" :key="ach.serverId + ':' + ach.key" class="pstats-ach" :title="ach.key">
            <Award :size="18" aria-hidden="true" />
            <div>
              <strong>{{ ach.title }}</strong>
              <small>{{ categoryLabels[ach.category] ?? ach.category }} · {{ ach.serverName }} · {{ formatDate(ach.earnedAt) }}</small>
            </div>
          </article>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.pstats {
  display: grid;
  gap: 18px;
  min-width: 0;
  color: var(--text);
}

.pstats-head,
.pstats-block-head,
.pstats-row,
.pstats-row-title {
  display: flex;
  align-items: center;
  gap: 10px;
}

.pstats-head,
.pstats-block-head,
.pstats-row {
  justify-content: space-between;
}

.pstats-head {
  flex-wrap: wrap;
}

.pstats-head h2 {
  margin: 0 0 5px;
  font-size: 20px;
}

.pstats-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  color: var(--dim);
  font-size: 13px;
}

.pstats-status strong {
  color: var(--text);
}

.pstats-dot {
  width: 9px;
  height: 9px;
  flex: none;
  border-radius: 50%;
  background: #6b767a;
}

.pstats-dot.online {
  background: var(--accent);
}

.pstats-refresh {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 36px;
  padding: 0 12px;
  color: var(--text);
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 9px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.pstats-refresh:hover:enabled {
  background: #273035;
}

.pstats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 10px;
}

.pstats-kpi {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 13px 14px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 13px;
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
  line-height: 1.15;
}

.pstats-kpi span {
  color: var(--dim);
  font-size: 12px;
}

.pstats-block {
  display: grid;
  gap: 10px;
  padding: 16px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 15px;
}

.pstats-block-head {
  flex-wrap: wrap;
}

.pstats-block-head h3 {
  margin: 0;
  font-size: 16px;
}

.pstats-block-head > span {
  color: var(--dim);
  font-size: 13px;
}

.pstats-list {
  display: grid;
}

.pstats-row {
  padding: 11px 0;
  border-top: 1px solid var(--line);
  gap: 14px;
}

.pstats-row-main,
.pstats-row-side {
  display: grid;
  gap: 3px;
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
  background: #2b3539;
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
  border-color: #2f5b4d;
}

.pstats-ach-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 9px;
}

.pstats-ach {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  background: var(--night);
  border: 1px solid var(--line);
  border-radius: 11px;
  color: var(--accent);
}

.pstats-ach div {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.pstats-ach strong {
  color: var(--text);
  font-size: 13px;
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
  border-radius: 13px;
  font-size: 13px;
}

.pstats-empty.compact {
  padding: 16px;
  background: var(--night);
}

.pstats-alert {
  padding: 11px 14px;
  border-radius: 10px;
  color: #ffd7dd;
  background: #552532;
  border: 1px solid #8a4152;
  font-size: 13px;
}

@media (max-width: 560px) {
  .pstats-row {
    flex-direction: column;
    align-items: flex-start;
  }
  .pstats-row-side {
    text-align: left;
  }
}
</style>
