<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Check, Flag, RefreshCw, Send, Shield, ShieldOff, UserMinus, UserPlus, X } from 'lucide-vue-next'
import { errorText, get, post, type User } from './api'
import { useSite } from './store'
import MessengerAvatar from './MessengerAvatar.vue'
import EntityPicker from './EntityPicker.vue'

type Person = { id: string; name: string; online?: boolean; avatarUrl?: string | null; skinUrl?: string | null }
type CommunityData = { friends: Person[]; incoming: Person[]; outgoing: Person[]; blocks: Person[] }

const props = withDefaults(defineProps<{
  view?: 'all' | 'friends' | 'reports'
  embedded?: boolean
}>(), {
  view: 'all',
  embedded: false,
})

const site = useSite()
const communityData = ref<CommunityData>({ friends: [], incoming: [], outgoing: [], blocks: [] })
const emit = defineEmits<{ changed: []; 'open-admin': []; 'open-dm': [userId: string]; counts: [payload: { incoming: number }] }>()
const friendDialog = ref<HTMLDialogElement>()
const reportDialog = ref<HTMLDialogElement>()
const me = ref<User | null>(null)
const nickname = ref('')
const players = ref<Person[]>([])

const canOpenModeration = computed(() =>
  Boolean(me.value?.isOwner || site.can('chat.moderate') || site.can('reports.view'))
)

const playerMetaByName = computed(() => {
  const map = new Map<string, { avatarUrl: string | null; skinUrl: string | null }>()
  for (const person of players.value) {
    map.set(person.name.toLowerCase(), {
      avatarUrl: person.avatarUrl ?? null,
      skinUrl: person.skinUrl ?? null,
    })
  }
  return map
})

const suggestions = computed(() => {
  const { friends, incoming, outgoing, blocks } = communityData.value
  const names = new Map<string, Person>()
  for (const person of [...players.value, ...friends, ...incoming, ...outgoing, ...blocks]) {
    const key = person.name.toLowerCase()
    if (!names.has(key)) names.set(key, person)
  }
  return [...names.values()].map(person => {
    const meta = playerMetaByName.value.get(person.name.toLowerCase())
    const avatarUrl = person.avatarUrl ?? meta?.avatarUrl ?? null
    const skinUrl = person.skinUrl ?? meta?.skinUrl ?? null
    return {
      value: person.name,
      label: person.name,
      avatar: { name: person.name, skinUrl },
      avatarUrl: avatarUrl ?? skinUrl,
    }
  })
})

const announcement = ref('')
const complaintName = ref(''), complaintReason = ref('')
const busy = ref(false)
const loading = ref(true)
const loaded = ref(false)
const error = ref('')
const dialogError = ref('')
const notice = ref('')

watch(nickname, value => { if (value.length > 16) nickname.value = value.slice(0, 16) })
watch(complaintName, value => { if (value.length > 16) complaintName.value = value.slice(0, 16) })

function avatarOf(person: Person) {
  return person.avatarUrl ?? playerMetaByName.value.get(person.name.toLowerCase())?.avatarUrl ?? null
}
function skinOf(person: Person) {
  return person.skinUrl ?? playerMetaByName.value.get(person.name.toLowerCase())?.skinUrl ?? null
}

function backdropClose(event: MouseEvent, dialog: HTMLDialogElement | undefined, close: () => void) {
  if (busy.value || !dialog || event.target !== dialog) return
  const rect = dialog.getBoundingClientRect()
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close()
}

function openFriendDialog() {
  dialogError.value = ''; error.value = ''; notice.value = ''
  if (friendDialog.value && !friendDialog.value.open) friendDialog.value.showModal()
}
function closeFriendDialog() {
  friendDialog.value?.close()
  dialogError.value = ''
}
function openReportDialog() {
  dialogError.value = ''; error.value = ''; notice.value = ''
  if (reportDialog.value && !reportDialog.value.open) reportDialog.value.showModal()
}
function closeReportDialog() {
  reportDialog.value?.close()
  dialogError.value = ''
}

async function refresh() {
  loading.value = true
  error.value = ''
  try {
    const [friends, user] = await Promise.all([
      get<CommunityData>('/api/community'), get<User>('/api/me'),
    ])
    communityData.value = friends
    me.value = user
    emit('counts', { incoming: friends.incoming.length })
    if (user.permissions.includes('game.join')) {
      try {
        players.value = (await post<{ players: Person[] }>('/api/chat/players', { query: '' })).players
      } catch {
        players.value = []
      }
    } else players.value = []
  } catch (cause) {
    error.value = errorText(cause)
  } finally {
    loading.value = false
    loaded.value = true
  }
}

async function action(path: string, data: object, message: string, inDialog = false) {
  if (busy.value) return false
  busy.value = true
  if (inDialog) dialogError.value = ''; else error.value = ''
  notice.value = ''
  try {
    await post(path, data)
    notice.value = message
    await refresh()
    emit('changed')
    return true
  } catch (cause) {
    const msg = errorText(cause)
    if (inDialog) dialogError.value = msg; else error.value = msg
    return false
  } finally {
    busy.value = false
  }
}

async function addFriend() {
  const name = nickname.value.trim()
  if (!name) return
  if (await action('/api/community/request', { nickname: name }, site.t('Запрос отправлен', 'Request sent'), true)) {
    nickname.value = ''; closeFriendDialog()
  }
}

async function reportPlayer(inDialog = false) {
  const name = complaintName.value.trim()
  if (!name) return
  if (await action('/api/complaints', { name, reason: complaintReason.value }, site.t('Жалоба отправлена модератору', 'Report sent to moderator'), inDialog)) {
    complaintName.value = ''; complaintReason.value = ''
    if (inDialog) closeReportDialog()
  }
}

async function publish() {
  const text = announcement.value.trim()
  if (!text) return
  if (await action('/api/community/announce', { text }, site.t('Объявление опубликовано', 'Announcement published'))) {
    announcement.value = ''
  }
}

const showFriends = computed(() => props.view === 'all' || props.view === 'friends')
const showReports = computed(() => props.view === 'all' || props.view === 'reports')

onMounted(refresh)
defineExpose({ refresh, openFriendDialog, openReportDialog })
</script>

<template>
  <div class="community-page" :class="{ 'is-embedded': embedded }">
    <p v-if="error" class="community-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="community-notice" role="status">{{ notice }}</p>

    <section v-if="showFriends" class="community-panel" :class="{ 'community-card': !embedded }">
      <header class="community-head">
        <div class="community-title">
          <h2>{{ site.t('Друзья', 'Friends') }}</h2>
          <p class="community-subtitle">
            {{ site.t(`Друзей: ${communityData.friends.length}`, `Friends: ${communityData.friends.length}`) }}
            <template v-if="communityData.incoming.length">
              / {{ site.t(`Входящих: ${communityData.incoming.length}`, `Incoming: ${communityData.incoming.length}`) }}
            </template>
          </p>
        </div>
        <div class="community-controls">
          <button class="community-button" type="button" @click="openFriendDialog">
            <UserPlus :size="15" aria-hidden="true"/>{{ site.t('Добавить', 'Add friend') }}
          </button>
          <button v-if="props.view === 'all'" class="community-secondary" type="button" @click="openReportDialog">
            <Flag :size="15" aria-hidden="true"/>{{ site.t('Пожаловаться', 'Report') }}
          </button>
          <button class="community-secondary" type="button" :disabled="loading" @click="refresh">
            <RefreshCw :size="14" aria-hidden="true"/>{{ site.t('Обновить', 'Refresh') }}
          </button>
        </div>
      </header>

      <p v-if="loading && !loaded" class="community-empty" role="status">{{ site.t('Загружаем список друзей', 'Loading friends') }}</p>

      <div v-else class="community-lists">
        <div class="community-section">
          <h3>{{ site.t('Ваши друзья', 'Your friends') }} <span>{{ communityData.friends.length }}</span></h3>
          <p v-if="!communityData.friends.length" class="community-empty">{{ site.t('Здесь появятся принятые запросы.', 'Accepted requests appear here.') }}</p>
          <article v-for="friend in communityData.friends" :key="friend.id" class="community-person">
            <div class="community-person-name">
              <MessengerAvatar :name="friend.name" :avatar-url="avatarOf(friend)" :skin-url="skinOf(friend)" :size="32"/>
              <div class="community-person-meta">
                <strong>{{ friend.name }}</strong>
                <small class="community-presence" :class="friend.online ? 'is-online' : 'is-offline'">
                  {{ friend.online ? site.t('В игре', 'In game') : site.t('Не в сети', 'Offline') }}
                </small>
              </div>
            </div>
            <div class="community-person-actions">
              <button
                v-if="embedded && site.can('chat.send')"
                class="community-secondary compact"
                type="button"
                @click="emit('open-dm', friend.id)"
              >
                {{ site.t('Чат', 'Message') }}
              </button>
              <button
                class="community-icon-action"
                type="button"
                :disabled="busy"
                :aria-label="site.t('Удалить из друзей', 'Remove friend')"
                :title="site.t('Удалить из друзей', 'Remove friend')"
                @click="action('/api/community/remove', { userId: friend.id }, site.t('Друг удален', 'Friend removed'))"
              >
                <UserMinus :size="15" aria-hidden="true"/>
              </button>
              <button
                class="community-icon-action is-danger"
                type="button"
                :disabled="busy"
                :aria-label="site.t('Заблокировать', 'Block')"
                :title="site.t('Заблокировать', 'Block')"
                @click="action('/api/community/block', { userId: friend.id }, site.t('Игрок заблокирован', 'Player blocked'))"
              >
                <Shield :size="15" aria-hidden="true"/>
              </button>
            </div>
          </article>
        </div>

        <div class="community-side-sections">
          <div class="community-section">
            <h3>{{ site.t('Входящие запросы', 'Incoming requests') }} <span>{{ communityData.incoming.length }}</span></h3>
            <p v-if="!communityData.incoming.length" class="community-empty">{{ site.t('Новых запросов нет.', 'No pending requests.') }}</p>
            <article v-for="person in communityData.incoming" :key="person.id" class="community-person">
              <div class="community-person-name">
                <MessengerAvatar :name="person.name" :avatar-url="avatarOf(person)" :skin-url="skinOf(person)" :size="30"/>
                <div class="community-person-meta">
                  <strong>{{ person.name }}</strong>
                  <small>{{ site.t('Запрос в друзья', 'Friend request') }}</small>
                </div>
              </div>
              <div class="community-person-actions">
                <button
                  type="button"
                  class="community-accept"
                  :disabled="busy"
                  @click="action('/api/community/accept', { userId: person.id }, site.t('Теперь вы друзья', 'Friend added'))"
                >
                  <Check :size="14" aria-hidden="true"/>{{ site.t('Принять', 'Accept') }}
                </button>
                <button
                  class="community-secondary compact"
                  type="button"
                  :disabled="busy"
                  @click="action('/api/community/decline', { userId: person.id }, site.t('Запрос отклонен', 'Request declined'))"
                >
                  {{ site.t('Отклонить', 'Decline') }}
                </button>
              </div>
            </article>
          </div>

          <div v-if="communityData.outgoing.length" class="community-section">
            <h3>{{ site.t('Отправленные', 'Sent requests') }} <span>{{ communityData.outgoing.length }}</span></h3>
            <article v-for="person in communityData.outgoing" :key="person.id" class="community-person">
              <div class="community-person-name">
                <MessengerAvatar :name="person.name" :avatar-url="avatarOf(person)" :skin-url="skinOf(person)" :size="30"/>
                <div class="community-person-meta">
                  <strong>{{ person.name }}</strong>
                  <small>{{ site.t('Ожидает ответа', 'Pending') }}</small>
                </div>
              </div>
            </article>
          </div>

          <div v-if="communityData.blocks.length" class="community-section">
            <h3>{{ site.t('Заблокированные', 'Blocked') }} <span>{{ communityData.blocks.length }}</span></h3>
            <article v-for="person in communityData.blocks" :key="person.id" class="community-person">
              <div class="community-person-name">
                <MessengerAvatar :name="person.name" :avatar-url="avatarOf(person)" :skin-url="skinOf(person)" :size="30"/>
                <strong>{{ person.name }}</strong>
              </div>
              <button
                class="community-secondary compact"
                type="button"
                :disabled="busy"
                @click="action('/api/community/unblock', { userId: person.id }, site.t('Блокировка снята', 'Player unblocked'))"
              >
                <ShieldOff :size="14" aria-hidden="true"/>{{ site.t('Разблокировать', 'Unblock') }}
              </button>
            </article>
          </div>
        </div>
      </div>
    </section>

    <section v-if="showReports && props.view === 'reports'" class="community-panel" :class="{ 'community-card': !embedded }">
      <header class="community-head">
        <div class="community-title">
          <h2>{{ site.t('Жалобы и обращения', 'Reports and appeals') }}</h2>
        </div>
        <div class="community-controls">
          <button
            v-if="canOpenModeration"
            class="community-secondary"
            type="button"
            @click="emit('open-admin')"
          >
            <Shield :size="15" aria-hidden="true"/>{{ site.t('Модерация', 'Moderation') }}
          </button>
        </div>
      </header>

      <div class="community-reports-grid">
        <form class="community-add" @submit.prevent="reportPlayer(false)">
          <h3>{{ site.t('Пожаловаться на игрока', 'Report a player') }}</h3>
          <label for="chat-subject">{{ site.t('Ник игрока', 'Player name') }}</label>
          <EntityPicker id="chat-subject" v-model="complaintName" :options="suggestions" :placeholder="site.t('Введите ник игрока', 'Enter player name')" free-text required/>
          <label for="chat-complaint">{{ site.t('Описание', 'Details') }}</label>
          <textarea
            id="chat-complaint"
            v-model.trim="complaintReason"
            minlength="4"
            maxlength="600"
            rows="4"
            :placeholder="site.t('От 4 символов', 'At least 4 characters')"
            required
          ></textarea>
          <div class="community-dialog-actions">
            <button class="community-button" type="submit" :disabled="busy || !complaintName.trim()">
              <Flag :size="14" aria-hidden="true"/>{{ site.t('Отправить жалобу', 'Submit report') }}
            </button>
          </div>
        </form>

        <form v-if="me?.isOwner" class="community-announce" @submit.prevent="publish">
          <div class="community-announce-head">
            <label for="community-announcement">{{ site.t('Объявление для игроков', 'Announcement for all players') }}</label>
            <span>{{ announcement.length }}/500</span>
          </div>
          <textarea
            id="community-announcement"
            v-model="announcement"
            maxlength="500"
            rows="4"
            :placeholder="site.t('Текст объявления', 'Announcement text')"
          ></textarea>
          <button class="community-button" type="submit" :disabled="busy || !announcement.trim()">
            <Send :size="14" aria-hidden="true"/>{{ site.t('Опубликовать', 'Publish') }}
          </button>
        </form>
      </div>
    </section>

    <section v-if="props.view === 'all' && me?.isOwner" class="community-card community-announce-card" :aria-label="site.t('Объявления', 'Announcements')">
      <form class="community-announce" @submit.prevent="publish">
        <div class="community-announce-head">
          <label for="community-announcement-all">{{ site.t('Объявление для всех игроков', 'Announcement for all players') }}</label>
          <span>{{ announcement.length }}/500</span>
        </div>
        <textarea id="community-announcement-all" v-model="announcement" maxlength="500" rows="4" :placeholder="site.t('Текст объявления', 'Announcement text')"></textarea>
        <button class="community-button" type="submit" :disabled="busy || !announcement.trim()">
          <Send :size="14" aria-hidden="true"/>{{ site.t('Опубликовать', 'Publish') }}
        </button>
      </form>
    </section>

    <dialog ref="friendDialog" class="community-dialog" aria-labelledby="friend-dialog-title" @cancel.prevent="!busy && closeFriendDialog()" @click="backdropClose($event, friendDialog, closeFriendDialog)">
      <header class="community-dialog-head">
        <h2 id="friend-dialog-title">{{ site.t('Добавить друга', 'Add friend') }}</h2>
        <button class="community-dialog-close" type="button" :disabled="busy" :aria-label="site.t('Закрыть окно', 'Close dialog')" @click="closeFriendDialog">
          <X :size="17" aria-hidden="true"/>
        </button>
      </header>
      <form class="community-add" @submit.prevent="addFriend">
        <label for="friend-nickname">{{ site.t('Ник игрока', 'Player name') }}</label>
        <EntityPicker id="friend-nickname" v-model="nickname" :options="suggestions" :placeholder="site.t('Введите ник игрока', 'Enter player name')" free-text required/>
        <p v-if="dialogError" class="community-error" role="alert">{{ dialogError }}</p>
        <div class="community-dialog-actions">
          <button class="community-secondary" type="button" :disabled="busy" @click="closeFriendDialog">{{ site.t('Отмена', 'Cancel') }}</button>
          <button class="community-button" type="submit" :disabled="busy || !nickname.trim()">{{ site.t('Отправить запрос', 'Send request') }}</button>
        </div>
      </form>
    </dialog>

    <dialog ref="reportDialog" class="community-dialog" aria-labelledby="report-dialog-title" @cancel.prevent="!busy && closeReportDialog()" @click="backdropClose($event, reportDialog, closeReportDialog)">
      <header class="community-dialog-head">
        <h2 id="report-dialog-title">{{ site.t('Пожаловаться на игрока', 'Report a player') }}</h2>
        <button class="community-dialog-close" type="button" :disabled="busy" :aria-label="site.t('Закрыть окно', 'Close dialog')" @click="closeReportDialog">
          <X :size="17" aria-hidden="true"/>
        </button>
      </header>
      <form class="community-add" @submit.prevent="reportPlayer(true)">
        <label for="subject">{{ site.t('Ник игрока', 'Player name') }}</label>
        <EntityPicker id="subject" v-model="complaintName" :options="suggestions" :placeholder="site.t('Введите ник игрока', 'Enter player name')" free-text required/>
        <label for="complaint">{{ site.t('Описание', 'Details') }}</label>
        <textarea id="complaint" v-model.trim="complaintReason" minlength="4" maxlength="600" rows="4" :placeholder="site.t('От 4 символов', 'At least 4 characters')" required></textarea>
        <p v-if="dialogError" class="community-error" role="alert">{{ dialogError }}</p>
        <div class="community-dialog-actions">
          <button class="community-secondary" type="button" :disabled="busy" @click="closeReportDialog">{{ site.t('Отмена', 'Cancel') }}</button>
          <button class="community-button" type="submit" :disabled="busy">{{ site.t('Отправить жалобу', 'Submit report') }}</button>
        </div>
      </form>
    </dialog>
  </div>
</template>

<style scoped>
.community-page{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;min-width:0;color:var(--text)}
.community-page.is-embedded{padding:16px 20px;overflow-y:auto;height:100%;align-content:start}
.community-card{min-width:0;padding:20px;background:var(--well);border:1px solid var(--line);border-radius:12px}
.community-panel{container:community / inline-size;min-width:0;display:grid;gap:16px}
.community-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 16px;padding-bottom:12px;border-bottom:1px solid var(--line)}
.community-title{display:grid;gap:4px;min-width:0}
.community-title h2{margin:0;font-size:18px;font-weight:600;line-height:1.2}
.community-subtitle{margin:0;color:var(--dim);font-size:13px;font-variant-numeric:tabular-nums}
.community-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.community-lists{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;align-items:start}
.community-reports-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:24px;align-items:start}
.community-side-sections{display:grid;gap:20px;min-width:0}
.community-section{display:grid;gap:8px;min-width:0}
.community-section h3,.community-add h3{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:0;font-size:14px;font-weight:600}
.community-section h3 span{color:var(--dim);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}
.community-person{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:52px;padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--night)}
.community-person-name{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 120px}
.community-person-name strong{font-size:14px;font-weight:500;overflow-wrap:anywhere}
.community-person-meta{display:grid;gap:2px;min-width:0}
.community-person-meta small,.community-empty{color:var(--dim);font-size:12px}
.community-presence.is-online{color:var(--accent)}
.community-presence.is-offline{color:var(--dim)}
.community-person-actions{display:flex;align-items:center;gap:6px;flex:none}
.community-button,.community-person-actions .community-accept{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 12px;border:0;border-radius:8px;background:var(--accent);color:var(--ink);font:inherit;font-size:13px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color 150ms ease-out}
.community-button:hover:enabled,.community-person-actions .community-accept:hover:enabled{background:var(--accent-hover)}
.community-secondary,.community-icon-action{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 12px;border:1px solid var(--line);border-radius:8px;background:var(--control-bg);color:var(--text);font:inherit;font-size:13px;font-weight:500;white-space:nowrap;cursor:pointer;transition:background-color 150ms ease-out,color 150ms ease-out}
.community-secondary.compact,.community-person-actions .community-accept{min-height:32px;padding:0 10px;font-size:12px}
.community-icon-action{width:32px;min-height:32px;padding:0;color:var(--dim)}
.community-secondary:hover:enabled,.community-icon-action:hover:enabled{background:var(--control-hover);color:var(--text)}
.community-icon-action.is-danger:hover:enabled{color:var(--error);border-color:var(--error-line);background:var(--error-bg)}
.community-button:disabled,.community-secondary:disabled,.community-icon-action:disabled,.community-person-actions button:disabled{opacity:.5;cursor:default}
.community-empty{margin:0;padding:16px;text-align:center;border:1px dashed var(--line);border-radius:8px;background:var(--night);font-size:13px}
.community-error,.community-notice{margin:0;padding:10px 12px;border-radius:8px;font-size:13px;overflow-wrap:anywhere}
.community-error{color:var(--error);background:var(--error-bg);border:1px solid var(--error-line)}
.community-notice{color:var(--accent);background:var(--active);border:1px solid var(--active-line)}
.community-announce,.community-add{display:grid;gap:10px;margin:0}
.community-announce-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.community-announce-head label,.community-add label{font-size:13px;font-weight:500;color:var(--text)}
.community-announce-head span{color:var(--dim);font-size:12px;font-variant-numeric:tabular-nums;flex:none}
.community-announce textarea,.community-add textarea{width:100%;min-width:0;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--night);color:var(--text);font:inherit;font-size:14px;resize:vertical}
.community-announce textarea:focus-visible,.community-add textarea:focus-visible,.community-add :deep(input[role=combobox]:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
.community-announce .community-button{justify-self:end}
.community-dialog{width:min(440px,calc(100% - 24px));max-width:none;max-height:calc(100dvh - 32px);padding:20px;margin:auto;border:1px solid var(--line);border-radius:12px;background:var(--well);color:var(--text);overflow:visible}
.community-dialog::backdrop{background:var(--backdrop)}
.community-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
.community-dialog-head h2{margin:0;font-size:18px;font-weight:600;line-height:1.25}
.community-dialog-close{display:grid;place-items:center;width:32px;height:32px;flex:none;border:0;border-radius:8px;background:transparent;color:var(--dim);cursor:pointer}
.community-dialog-close:hover:enabled{background:var(--surface);color:var(--text)}
.community-add :deep(input[role=combobox]){width:100%;min-width:0;min-height:40px;padding:8px 36px 8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--night);color:var(--text);font:inherit;font-size:14px}
.community-add :deep(input[role=combobox].has-avatar){padding-left:42px}
.community-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-top:4px}
@container community (max-width:680px){.community-lists{grid-template-columns:minmax(0,1fr)}}
@media(max-height:520px){.community-dialog{overflow-y:auto}}
@media(max-width:480px){
  .community-page.is-embedded{padding:12px}
  .community-person{flex-wrap:wrap;align-items:center}
  .community-person-actions{margin-left:auto}
  .community-controls{width:100%}
  .community-controls button{flex:1 1 auto}
}
</style>
