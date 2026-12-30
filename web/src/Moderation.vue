<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Search, ShieldCheck, X } from 'lucide-vue-next'
import { errorText, get, post } from './api'
import EntityPicker from './EntityPicker.vue'

const props = withDefaults(defineProps<{
  owner: boolean
  players?: { value: string; label: string; detail?: string; avatarUrl?: string | null }[]
}>(), {
  players: () => [],
})

const measures = {
  warning: 'Предупреждение',
  mute: 'Запрет чата',
  ban: 'Блокировка входа',
}

type Case = { id: string; player: string; reason: string; createdAt: string }
type Complaint = Case & { reporter: string; resolved: string | null; resolution: string | null }
type Sanction = Case & { moderator: string; kind: keyof typeof measures; untilAt: string | null; revoked: string | null; revokedName: string | null }

const history = ref<{ complaints: Complaint[]; sanctions: Sanction[] }>({ complaints: [], sanctions: [] })
const pending = computed(() => history.value.complaints.filter(c => !c.resolved))
const resolved = computed(() => history.value.complaints.filter(c => !!c.resolved))

const filter = ref('')
const name = ref('')
const reason = ref('')
const kind = ref<keyof typeof measures>('warning')
const minutes = ref(60)
const decision = ref<Record<string, string>>({})
const confirmingIssue = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')

const date = (v: string) => new Date(v).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })
const expired = (s: Sanction) => !!s.untilAt && Date.parse(s.untilAt) <= Date.now()
const durationText = computed(() => {
  if (kind.value === 'warning') return ''
  if (!minutes.value) return 'без срока'
  if (minutes.value === 15) return 'на 15 минут'
  if (minutes.value === 60) return 'на час'
  if (minutes.value === 1440) return 'на сутки'
  if (minutes.value === 10080) return 'на неделю'
  return `на ${minutes.value} мин`
})

async function load() {
  history.value = await get('/api/admin/moderation?name=' + encodeURIComponent(filter.value))
}

async function run(path?: string, data?: object) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    if (path) {
      await post('/api/admin/' + path, data)
      notice.value = 'Решение сохранено'
      if (path === 'moderation') {
        name.value = ''
        reason.value = ''
        kind.value = 'warning'
        confirmingIssue.value = false
      } else if (path.startsWith('complaints/') && path.endsWith('/resolve')) {
        const id = path.split('/')[1]
        if (id) delete decision.value[id]
      }
    }
    await load()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

function submitIssue() {
  if (!name.value.trim() || reason.value.trim().length < 3) return
  if (!confirmingIssue.value) {
    confirmingIssue.value = true
    return
  }
  void run('moderation', {
    name: name.value.trim(),
    kind: kind.value,
    minutes: minutes.value,
    reason: reason.value.trim(),
  })
}

function fillFromComplaint(item: Complaint) {
  name.value = item.player
  reason.value = item.reason.slice(0, 500)
  confirmingIssue.value = false
}

onMounted(() => void run())
</script>

<template>
  <section class="admin-panel moderation" aria-labelledby="admin-moderation-title">
    <div class="admin-heading">
      <h2 id="admin-moderation-title">Модерация</h2>
      <form class="mod-lookup" @submit.prevent="run()">
        <label class="adm-search-field">
          <Search :size="15" aria-hidden="true" />
          <input
            v-model.trim="filter"
            type="search"
            aria-label="Поиск по нику"
            maxlength="16"
            placeholder="Точный ник игрока"
            @search="run()"
          >
          <button
            v-if="filter"
            type="button"
            class="adm-picker-clear"
            aria-label="Очистить"
            @click="filter = ''; run()"
          >
            <X :size="14" />
          </button>
        </label>
        <button class="admin-button admin-button-quiet admin-button-small" type="submit" :disabled="busy">
          Найти
        </button>
      </form>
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

    <div class="mod-grid">
      <section class="mod-card" aria-label="Открытые жалобы">
        <div class="adm-section-head">
          <h3>Открытые жалобы</h3>
          <span class="admin-count">{{ pending.length }}</span>
        </div>

        <div v-if="!pending.length" class="admin-empty">
          {{ busy ? 'Загрузка…' : 'Нет открытых жалоб' }}
        </div>
        <article v-for="item in pending" :key="item.id" class="mod-entry">
          <div class="mod-entry-head">
            <strong>{{ item.reporter }} → {{ item.player }}</strong>
            <time :datetime="item.createdAt">{{ date(item.createdAt) }}</time>
          </div>
          <p>{{ item.reason }}</p>
          <form class="mod-resolve" @submit.prevent="run('complaints/' + item.id + '/resolve', { resolution: decision[item.id] })">
            <label class="admin-field">
              Ответ автору
              <input v-model.trim="decision[item.id]" required minlength="3" maxlength="400">
            </label>
            <div class="mod-actions">
              <button class="admin-button admin-button-small" type="submit" :disabled="busy">Закрыть жалобу</button>
              <button type="button" class="admin-button admin-button-small admin-button-quiet" @click="fillFromComplaint(item)">
                В форму мер
              </button>
            </div>
          </form>
        </article>
      </section>

      <form class="mod-card mod-issue" @submit.prevent="submitIssue">
        <h3>Принять меры</h3>

        <div v-if="players.length" class="admin-field">
          <label for="mod-player-picker">Ник</label>
          <EntityPicker
            id="mod-player-picker"
            v-model="name"
            :options="players"
            placeholder="Выберите игрока"
            :required="true"
            @change="confirmingIssue = false"
          />
        </div>
        <label v-else class="admin-field">
          Ник
          <input v-model.trim="name" required maxlength="16" placeholder="Игрок" @input="confirmingIssue = false">
        </label>

        <label class="admin-field">
          Действие
          <select v-model="kind" @change="confirmingIssue = false">
            <option value="warning">Предупреждение</option>
            <option value="mute">Запрет чата</option>
            <option v-if="owner" value="ban">Блокировка входа</option>
          </select>
        </label>

        <label v-if="kind !== 'warning'" class="admin-field">
          Срок
          <select v-model.number="minutes" @change="confirmingIssue = false">
            <option :value="15">15 минут</option>
            <option :value="60">Час</option>
            <option :value="1440">Сутки</option>
            <option :value="10080">Неделя</option>
            <option :value="0">Бессрочно</option>
          </select>
        </label>

        <label class="admin-field">
          Причина
          <textarea v-model.trim="reason" minlength="3" maxlength="500" rows="3" required @input="confirmingIssue = false"></textarea>
        </label>

        <div v-if="confirmingIssue" class="adm-lock-banner">
          <ShieldCheck :size="14" aria-hidden="true" />
          <span>{{ measures[kind] }} {{ durationText }} для {{ name }}</span>
        </div>

        <div class="mod-actions">
          <button
            class="admin-button admin-button-small"
            :class="{ 'admin-button-danger': confirmingIssue && kind === 'ban' }"
            type="submit"
            :disabled="busy || !name"
          >
            <ShieldCheck :size="15" aria-hidden="true" />
            {{ confirmingIssue ? 'Подтвердить' : 'Применить' }}
          </button>
          <button
            v-if="confirmingIssue"
            type="button"
            class="admin-button admin-button-small admin-button-quiet"
            @click="confirmingIssue = false"
          >
            Отмена
          </button>
        </div>
      </form>
    </div>

    <section class="mod-card" aria-label="История решений">
      <div class="adm-section-head">
        <h3>История решений</h3>
        <span class="admin-count">{{ history.sanctions.length }}</span>
      </div>
      <div v-if="!history.sanctions.length" class="admin-empty">История пуста</div>
      <article v-for="s in history.sanctions" :key="s.id" class="mod-entry">
        <div class="mod-entry-head">
          <strong>{{ s.player }} · {{ measures[s.kind] }}</strong>
          <time :datetime="s.createdAt">{{ date(s.createdAt) }} · {{ s.moderator }}</time>
        </div>
        <p>{{ s.reason }}</p>
        <div class="mod-entry-foot">
          <span v-if="s.revoked" class="adm-chip">Отменил {{ s.revokedName }} · {{ date(s.revoked) }}</span>
          <span v-else-if="expired(s)" class="adm-chip">Срок истек</span>
          <template v-else>
            <span class="adm-chip" :class="s.kind === 'ban' ? 'danger' : s.kind === 'mute' ? 'warn' : 'accent'">
              {{ s.untilAt ? 'До ' + date(s.untilAt) : s.kind === 'warning' ? 'Доставлено' : 'Бессрочно' }}
            </span>
            <button type="button" class="admin-text-button danger" :disabled="busy" @click="run('moderation/' + s.id + '/revoke')">
              Отменить
            </button>
          </template>
        </div>
      </article>
    </section>

    <details v-if="resolved.length" class="mod-card mod-resolved">
      <summary>Закрытые жалобы ({{ resolved.length }})</summary>
      <article v-for="c in resolved" :key="c.id" class="mod-entry">
        <div class="mod-entry-head">
          <strong>{{ c.reporter }} → {{ c.player }}</strong>
          <time v-if="c.resolved" :datetime="c.resolved">{{ date(c.resolved) }}</time>
        </div>
        <p>{{ c.reason }}</p>
        <small class="admin-muted">{{ c.resolution }}</small>
      </article>
    </details>
  </section>
</template>

<style scoped>
.moderation {
  gap: 16px;
}

.mod-lookup {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mod-lookup .adm-search-field {
  min-width: 180px;
}

.mod-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(240px, 1fr);
  gap: 16px;
  align-items: start;
}

.mod-card {
  display: grid;
  gap: 12px;
  min-width: 0;
  padding: 20px;
  background: var(--adm-surface-raised);
  border: 1px solid var(--adm-line);
  border-radius: var(--adm-radius-md);
}

.mod-card h3 {
  font-size: 15px;
  font-weight: 600;
}

.mod-entry {
  display: grid;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--adm-line);
  overflow-wrap: anywhere;
}

.mod-entry p {
  color: var(--adm-text-2);
  font-size: 13px;
}

.mod-entry-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 12px;
}

.mod-entry-head strong {
  color: var(--adm-text);
  font-size: 13px;
  font-weight: 500;
}

.mod-entry-head time {
  color: var(--adm-text-3);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.mod-entry-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.mod-resolve {
  display: grid;
  gap: 8px;
}

.mod-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.mod-issue :deep(.entity-picker input[role=combobox]) {
  width: 100%;
  min-height: 36px;
  padding: 0 36px 0 12px;
  background: var(--adm-bg-sunken);
  border: 1px solid var(--adm-line-strong);
  border-radius: var(--adm-radius-sm);
  color: var(--adm-text);
  font: inherit;
  font-size: 13px;
}

.mod-issue :deep(.entity-picker input[role=combobox]:focus) {
  outline: none;
  border-color: var(--adm-accent);
}

.mod-resolved summary {
  color: var(--adm-text);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
}

@media (max-width: 780px) {
  .mod-grid {
    grid-template-columns: 1fr;
  }

  .mod-card {
    padding: 16px;
  }
}
</style>
