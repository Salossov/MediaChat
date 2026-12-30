<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Check, LogOut, Plus, Search, Trash2, UserMinus, UserPlus, X } from 'lucide-vue-next'
import EntityPicker from './EntityPicker.vue'
import MessengerAvatar from './MessengerAvatar.vue'
import type {
  ChatGroupAccess,
  ChatGroupDetails,
  ChatGroupSummary,
  ChatPlayer,
} from './messengerApi'

const props = defineProps<{
  meId: string
  canCreateGroup: boolean
  canSend: boolean
  players: ChatPlayer[]
  playersLoading: boolean
  groups: ChatGroupSummary[]
  groupsLoading: boolean
  groupDetails: ChatGroupDetails | null
}>()

const emit = defineEmits<{
  'search-players': [query: string]
  'open-dm': [userId: string]
  'create-group': [payload: { title: string; access: ChatGroupAccess; members: string[]; fullHistory: boolean }]
  'load-groups': []
  'join-group': [groupId: string]
  'update-group': [payload: { id: string; title: string; access: ChatGroupAccess; fullHistory: boolean }]
  'invite-members': [payload: { id: string; members: string[] }]
  'approve-request': [payload: { id: string; userId: string }]
  'reject-request': [payload: { id: string; userId: string }]
  'remove-member': [payload: { id: string; userId: string }]
  'leave-group': [groupId: string]
}>()

const dmDialog = ref<HTMLDialogElement>()
const createDialog = ref<HTMLDialogElement>()
const browseDialog = ref<HTMLDialogElement>()
const manageDialog = ref<HTMLDialogElement>()
const linkDialog = ref<HTMLDialogElement>()
const lightboxDialog = ref<HTMLDialogElement>()

const busy = ref(false)
const dialogError = ref('')
const dialogNotice = ref('')

// DM dialog state
const dmQuery = ref('')

// Create group state
const groupTitle = ref('')
const groupAccess = ref<ChatGroupAccess>('invite')
const groupFullHistory = ref(true)
const groupMemberPick = ref('')
const groupMemberIds = ref<string[]>([])

// Browse groups state
const groupSearch = ref('')

// Manage group state
const editTitle = ref('')
const editAccess = ref<ChatGroupAccess>('invite')
const editFullHistory = ref(true)
const invitePick = ref('')
const confirmingLeave = ref(false)

// Link dialog state
const linkUrl = ref('')
const linkName = ref('')
let onLinkSubmit: ((payload: { url: string; name?: string }) => void) | null = null

// Lightbox state
const lightboxUrl = ref('')
const lightboxName = ref('')

const playerOptions = computed(() =>
  props.players.map(player => {
    const nick = player.minecraftName || player.name
    const handle = player.handle ? `@${player.handle}` : ''
    const status = player.online
      ? (player.serverName ? `В игре: ${player.serverName}` : 'В игре')
      : 'Не в сети'
    return {
      value: player.id,
      label: nick,
      detail: [handle, status].filter(Boolean).join(' · '),
      avatar: { name: nick, skinUrl: player.skinUrl ?? player.avatarUrl ?? null },
      avatarUrl: player.avatarUrl ?? null,
      skinUrl: player.skinUrl ?? null,
    }
  })
)

const filteredPlayers = computed(() => {
  const term = dmQuery.value.trim().toLocaleLowerCase('ru').replace(/^@/, '')
  if (!term) return props.players
  return props.players.filter(p =>
    (p.minecraftName || p.name).toLocaleLowerCase('ru').includes(term) ||
    p.name.toLocaleLowerCase('ru').includes(term) ||
    (p.handle || '').toLocaleLowerCase('ru').includes(term)
  )
})

const filteredGroups = computed(() => {
  const term = groupSearch.value.trim().toLocaleLowerCase('ru')
  if (!term) return props.groups
  return props.groups.filter(g =>
    g.title.toLocaleLowerCase('ru').includes(term) ||
    g.ownerName.toLocaleLowerCase('ru').includes(term)
  )
})

const existingMemberSet = computed(() => new Set(props.groupDetails?.members.map(m => m.userId) ?? []))
const inviteOptions = computed(() =>
  playerOptions.value.filter(opt => !existingMemberSet.value.has(opt.value) && opt.value !== props.meId)
)

const selectedNewMembers = computed(() =>
  groupMemberIds.value.map(id => {
    const found = props.players.find(p => p.id === id)
    return { id, label: found ? (found.minecraftName || found.name) : id }
  })
)

watch(() => props.groupDetails, details => {
  if (!details) return
  editTitle.value = details.channel.title
  editAccess.value = (details.channel.access === 'open' || details.channel.access === 'request'
    ? details.channel.access
    : 'invite')
  editFullHistory.value = details.channel.fullHistory
})

function resetFeedback() {
  dialogError.value = ''
  dialogNotice.value = ''
}

function backdropClose(event: MouseEvent, dialog: HTMLDialogElement | undefined) {
  if (busy.value || !dialog || event.target !== dialog) return
  const rect = dialog.getBoundingClientRect()
  if (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  ) {
    dialog.close()
  }
}

function openDm() {
  resetFeedback()
  dmQuery.value = ''
  emit('search-players', '')
  if (dmDialog.value && !dmDialog.value.open) dmDialog.value.showModal()
}

function openCreateGroup() {
  resetFeedback()
  groupTitle.value = ''
  groupAccess.value = 'invite'
  groupFullHistory.value = true
  groupMemberPick.value = ''
  groupMemberIds.value = []
  emit('search-players', '')
  if (createDialog.value && !createDialog.value.open) createDialog.value.showModal()
}

function openBrowseGroups() {
  resetFeedback()
  groupSearch.value = ''
  emit('load-groups')
  if (browseDialog.value && !browseDialog.value.open) browseDialog.value.showModal()
}

function openManageGroup() {
  resetFeedback()
  invitePick.value = ''
  confirmingLeave.value = false
  if (props.groupDetails) {
    editTitle.value = props.groupDetails.channel.title
    editAccess.value = (props.groupDetails.channel.access === 'open' || props.groupDetails.channel.access === 'request'
      ? props.groupDetails.channel.access
      : 'invite')
    editFullHistory.value = props.groupDetails.channel.fullHistory
  }
  emit('search-players', '')
  if (manageDialog.value && !manageDialog.value.open) manageDialog.value.showModal()
}

function openLink(cb: (payload: { url: string; name?: string }) => void) {
  resetFeedback()
  linkUrl.value = ''
  linkName.value = ''
  onLinkSubmit = cb
  if (linkDialog.value && !linkDialog.value.open) linkDialog.value.showModal()
}

function openLightbox(payload: { url: string; name: string }) {
  lightboxUrl.value = payload.url
  lightboxName.value = payload.name
  if (lightboxDialog.value && !lightboxDialog.value.open) lightboxDialog.value.showModal()
}

function setFeedback(error?: string, notice?: string) {
  dialogError.value = error ?? ''
  dialogNotice.value = notice ?? ''
}

function closeAll() {
  dmDialog.value?.close()
  createDialog.value?.close()
  browseDialog.value?.close()
  manageDialog.value?.close()
  linkDialog.value?.close()
  lightboxDialog.value?.close()
}

function setBusy(state: boolean) {
  busy.value = state
}

function addCreateMember(userId: string) {
  if (!userId || userId === props.meId) return
  if (!groupMemberIds.value.includes(userId)) {
    groupMemberIds.value = [...groupMemberIds.value, userId]
  }
  groupMemberPick.value = ''
}

function removeCreateMember(userId: string) {
  groupMemberIds.value = groupMemberIds.value.filter(id => id !== userId)
}

function submitCreateGroup() {
  const title = groupTitle.value.trim()
  if (!title) {
    dialogError.value = 'Введите название группы.'
    return
  }
  resetFeedback()
  emit('create-group', {
    title,
    access: groupAccess.value,
    members: groupMemberIds.value,
    fullHistory: groupFullHistory.value,
  })
}

function submitUpdateGroup() {
  if (!props.groupDetails) return
  const title = editTitle.value.trim()
  if (!title) {
    dialogError.value = 'Введите название группы.'
    return
  }
  resetFeedback()
  emit('update-group', {
    id: props.groupDetails.channel.id,
    title,
    access: editAccess.value,
    fullHistory: editFullHistory.value,
  })
}

function submitInvite() {
  if (!props.groupDetails || !invitePick.value) return
  resetFeedback()
  emit('invite-members', { id: props.groupDetails.channel.id, members: [invitePick.value] })
  invitePick.value = ''
}

function submitLink() {
  const raw = linkUrl.value.trim()
  let parsed: URL | null = null
  try {
    parsed = new URL(raw)
  } catch {}
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    dialogError.value = 'Нужна корректная HTTPS-ссылка без логина и пароля.'
    return
  }
  const name = linkName.value.trim()
  onLinkSubmit?.({ url: parsed.toString(), ...(name ? { name: name.slice(0, 120) } : {}) })
  linkDialog.value?.close()
}

function accessLabel(access: string) {
  if (access === 'open') return 'Открытая'
  if (access === 'request') return 'По заявке'
  return 'По приглашению'
}

defineExpose({
  openDm,
  openCreateGroup,
  openBrowseGroups,
  openManageGroup,
  openLink,
  openLightbox,
  closeAll,
  setFeedback,
  setBusy,
})
</script>

<template>
  <!-- New DM -->
  <dialog
    ref="dmDialog"
    class="messenger-dialog"
    aria-labelledby="msg-dm-title"
    @cancel.prevent="!busy && dmDialog?.close()"
    @click="backdropClose($event, dmDialog)"
  >
    <header class="messenger-dialog-head">
      <h2 id="msg-dm-title">Новое личное сообщение</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" aria-label="Закрыть" @click="dmDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div class="messenger-form">
      <label class="messenger-field">
        <span>Поиск игрока по нику или @handle</span>
        <div class="messenger-search">
          <Search :size="15" aria-hidden="true" />
          <input
            v-model="dmQuery"
            type="search"
            placeholder="Например, @steve"
            autocomplete="off"
            @input="emit('search-players', dmQuery)"
          >
        </div>
      </label>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <p v-if="playersLoading" class="messenger-composer-hint" role="status">Ищем игроков…</p>
      <div v-else-if="filteredPlayers.length" class="messenger-dialog-list">
        <div v-for="player in filteredPlayers" :key="player.id" class="messenger-dialog-row">
          <div class="messenger-dialog-row-copy">
            <MessengerAvatar
              :name="player.minecraftName || player.name"
              :avatar-url="player.avatarUrl"
              :skin-url="player.skinUrl"
              :size="32"
            />
            <div>
              <strong>{{ player.minecraftName || player.name }}</strong>
              <small>
                <span v-if="player.handle">@{{ player.handle }}</span>
                <span v-if="player.online" class="is-online">
                  · {{ player.serverName ? `В игре: ${player.serverName}` : 'В игре' }}
                </span>
                <span v-else> · Не в сети</span>
              </small>
            </div>
          </div>
          <button
            type="button"
            class="msg-btn msg-btn-compact"
            :disabled="busy || !canSend"
            @click="emit('open-dm', player.id)"
          >
            Написать
          </button>
        </div>
      </div>
      <p v-else class="messenger-empty">Игроки не найдены.</p>
    </div>
  </dialog>

  <!-- Create Group -->
  <dialog
    ref="createDialog"
    class="messenger-dialog"
    aria-labelledby="msg-create-title"
    @cancel.prevent="!busy && createDialog?.close()"
    @click="backdropClose($event, createDialog)"
  >
    <header class="messenger-dialog-head">
      <h2 id="msg-create-title">Создать группу</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" aria-label="Закрыть" @click="createDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <form class="messenger-form" @submit.prevent="submitCreateGroup">
      <label class="messenger-field">
        <span>Название</span>
        <input v-model="groupTitle" type="text" maxlength="48" placeholder="Например, Строители" required>
      </label>
      <label class="messenger-field">
        <span>Доступ</span>
        <select v-model="groupAccess">
          <option value="invite">По приглашению</option>
          <option value="request">По заявке</option>
          <option value="open">Открытая группа</option>
        </select>
      </label>
      <label class="messenger-check">
        <input v-model="groupFullHistory" type="checkbox">
        <span>Новые участники видят всю историю</span>
      </label>
      <div class="messenger-field">
        <label for="msg-create-member-pick">Пригласить участников</label>
        <EntityPicker
          id="msg-create-member-pick"
          v-model="groupMemberPick"
          :options="playerOptions"
          placeholder="Выберите игрока"
          @change="addCreateMember"
        />
        <div v-if="selectedNewMembers.length" class="messenger-chip-list">
          <span v-for="item in selectedNewMembers" :key="item.id" class="messenger-member-chip">
            {{ item.label }}
            <button
              type="button"
              :aria-label="`Убрать ${item.label}`"
              @click="removeCreateMember(item.id)"
            >
              <X :size="12" aria-hidden="true" />
            </button>
          </span>
        </div>
      </div>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <div class="messenger-dialog-actions">
        <button type="button" class="msg-btn-secondary" :disabled="busy" @click="createDialog?.close()">Отмена</button>
        <button type="submit" class="msg-btn" :disabled="busy || !canCreateGroup || !groupTitle.trim()">
          <Plus :size="15" aria-hidden="true" />Создать
        </button>
      </div>
    </form>
  </dialog>

  <!-- Browse / Join Groups -->
  <dialog
    ref="browseDialog"
    class="messenger-dialog"
    aria-labelledby="msg-browse-title"
    @cancel.prevent="!busy && browseDialog?.close()"
    @click="backdropClose($event, browseDialog)"
  >
    <header class="messenger-dialog-head">
      <h2 id="msg-browse-title">Поиск групп</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" aria-label="Закрыть" @click="browseDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div class="messenger-form">
      <div class="messenger-search">
        <Search :size="15" aria-hidden="true" />
        <input v-model="groupSearch" type="search" placeholder="Поиск по названию или владельцу">
      </div>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <p v-if="dialogNotice" class="messenger-banner is-info" role="status">{{ dialogNotice }}</p>
      <p v-if="groupsLoading" class="messenger-composer-hint" role="status">Загружаем группы…</p>
      <div v-else-if="filteredGroups.length" class="messenger-dialog-list">
        <div v-for="group in filteredGroups" :key="group.id" class="messenger-dialog-row">
          <div class="messenger-dialog-row-copy">
            <div>
              <strong>{{ group.title }}</strong>
              <small>
                {{ accessLabel(group.access) }} · Участников: {{ group.memberCount }}
                <span v-if="group.ownerName"> · {{ group.ownerName }}</span>
              </small>
            </div>
          </div>
          <span v-if="group.joined" class="messenger-badge is-muted">Вы в группе</span>
          <span v-else-if="group.requested" class="messenger-badge is-muted">Заявка подана</span>
          <button
            v-else-if="group.access === 'open' || group.access === 'request'"
            type="button"
            class="msg-btn msg-btn-compact"
            :disabled="busy"
            @click="emit('join-group', group.id)"
          >
            {{ group.access === 'open' ? 'Вступить' : 'Подать заявку' }}
          </button>
        </div>
      </div>
      <p v-else class="messenger-empty">Доступных групп пока нет.</p>
    </div>
  </dialog>

  <!-- Manage Group -->
  <dialog
    ref="manageDialog"
    class="messenger-dialog"
    aria-labelledby="msg-manage-title"
    @cancel.prevent="!busy && manageDialog?.close()"
    @click="backdropClose($event, manageDialog)"
  >
    <header class="messenger-dialog-head">
      <h2 id="msg-manage-title">{{ groupDetails?.channel.title || 'Управление группой' }}</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" aria-label="Закрыть" @click="manageDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div v-if="groupDetails" class="messenger-form">
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <p v-if="dialogNotice" class="messenger-banner is-info" role="status">{{ dialogNotice }}</p>

      <form v-if="groupDetails.isOwner" class="messenger-form" @submit.prevent="submitUpdateGroup">
        <label class="messenger-field">
          <span>Название</span>
          <input v-model="editTitle" type="text" maxlength="48" required>
        </label>
        <label class="messenger-field">
          <span>Доступ</span>
          <select v-model="editAccess">
            <option value="invite">По приглашению</option>
            <option value="request">По заявке</option>
            <option value="open">Открытая группа</option>
          </select>
        </label>
        <label class="messenger-check">
          <input v-model="editFullHistory" type="checkbox">
          <span>Новые участники видят всю историю</span>
        </label>
        <div class="messenger-dialog-actions">
          <button type="submit" class="msg-btn msg-btn-compact" :disabled="busy || !editTitle.trim()">
            Сохранить настройки
          </button>
        </div>
      </form>
      <p v-else class="messenger-chat-sub">
        Режим доступа: {{ accessLabel(groupDetails.channel.access) }} ·
        {{ groupDetails.channel.fullHistory ? 'Полная история' : 'История после входа' }}
      </p>

      <div v-if="groupDetails.isOwner" class="messenger-section-divider">
        <h3>Пригласить игрока</h3>
        <div class="messenger-composer">
          <div class="messenger-field" style="flex: 1 1 auto">
            <EntityPicker
              id="msg-invite-pick"
              v-model="invitePick"
              :options="inviteOptions"
              placeholder="Выберите игрока"
            />
          </div>
          <button type="button" class="msg-btn msg-btn-compact" :disabled="busy || !invitePick" @click="submitInvite">
            <UserPlus :size="14" aria-hidden="true" />Пригласить
          </button>
        </div>
      </div>

      <div v-if="groupDetails.isOwner && groupDetails.requests.length" class="messenger-section-divider">
        <h3>Заявки на вступление ({{ groupDetails.requests.length }})</h3>
        <div class="messenger-dialog-list">
          <div v-for="req in groupDetails.requests" :key="req.userId" class="messenger-dialog-row">
            <div class="messenger-dialog-row-copy">
              <MessengerAvatar :name="req.name" :size="28" />
              <div>
                <strong>{{ req.name }}</strong>
                <small>{{ new Date(req.createdAt).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' }) }}</small>
              </div>
            </div>
            <div class="messenger-chat-head-actions">
              <button
                type="button"
                class="msg-btn msg-btn-compact"
                :disabled="busy"
                aria-label="Одобрить заявку"
                @click="emit('approve-request', { id: groupDetails.channel.id, userId: req.userId })"
              >
                <Check :size="14" aria-hidden="true" />
              </button>
              <button
                type="button"
                class="msg-btn-danger msg-btn-compact"
                :disabled="busy"
                aria-label="Отклонить заявку"
                @click="emit('reject-request', { id: groupDetails.channel.id, userId: req.userId })"
              >
                <X :size="14" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="messenger-section-divider">
        <h3>Участники ({{ groupDetails.members.length }})</h3>
        <div class="messenger-dialog-list">
          <div v-for="member in groupDetails.members" :key="member.userId" class="messenger-dialog-row">
            <div class="messenger-dialog-row-copy">
              <MessengerAvatar :name="member.name" :size="28" />
              <div>
                <strong>{{ member.name }}</strong>
                <small>{{ member.isOwner ? 'Владелец' : 'Участник' }}</small>
              </div>
            </div>
            <button
              v-if="groupDetails.isOwner && !member.isOwner"
              type="button"
              class="msg-btn-danger msg-btn-compact"
              :disabled="busy"
              :aria-label="`Удалить ${member.name}`"
              @click="emit('remove-member', { id: groupDetails.channel.id, userId: member.userId })"
            >
              <UserMinus :size="14" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div class="messenger-section-divider">
        <div v-if="!confirmingLeave" class="messenger-dialog-actions">
          <button type="button" class="msg-btn-danger msg-btn-compact" :disabled="busy" @click="confirmingLeave = true">
            <LogOut :size="14" aria-hidden="true" />Выйти из группы
          </button>
        </div>
        <div v-else class="messenger-dialog-actions">
          <span class="messenger-chat-sub">Выйти из «{{ groupDetails.channel.title }}»?</span>
          <button type="button" class="msg-btn-secondary msg-btn-compact" :disabled="busy" @click="confirmingLeave = false">
            Отмена
          </button>
          <button
            type="button"
            class="msg-btn-danger msg-btn-compact"
            :disabled="busy"
            @click="emit('leave-group', groupDetails.channel.id)"
          >
            <Trash2 :size="14" aria-hidden="true" />Выйти
          </button>
        </div>
      </div>
    </div>
    <p v-else class="messenger-empty" role="status">Загружаем данные группы…</p>
  </dialog>

  <!-- Link Attachment Dialog -->
  <dialog
    ref="linkDialog"
    class="messenger-dialog"
    aria-labelledby="msg-link-title"
    @cancel.prevent="linkDialog?.close()"
    @click="backdropClose($event, linkDialog)"
  >
    <header class="messenger-dialog-head">
      <h2 id="msg-link-title">Прикрепить ссылку</h2>
      <button type="button" class="msg-btn-icon" aria-label="Закрыть" @click="linkDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <form class="messenger-form" @submit.prevent="submitLink">
      <label class="messenger-field">
        <span>HTTPS-ссылка</span>
        <input v-model="linkUrl" type="url" placeholder="https://example.org/file" required>
      </label>
      <label class="messenger-field">
        <span>Подпись (необязательно)</span>
        <input v-model="linkName" type="text" maxlength="120" placeholder="Название ссылки">
      </label>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <div class="messenger-dialog-actions">
        <button type="button" class="msg-btn-secondary" @click="linkDialog?.close()">Отмена</button>
        <button type="submit" class="msg-btn">Прикрепить</button>
      </div>
    </form>
  </dialog>

  <!-- Lightbox -->
  <dialog
    ref="lightboxDialog"
    class="messenger-dialog is-lightbox"
    :aria-label="lightboxName || 'Просмотр изображения'"
    @cancel.prevent="lightboxDialog?.close()"
    @click="backdropClose($event, lightboxDialog)"
  >
    <header class="messenger-dialog-head">
      <h2>{{ lightboxName || 'Изображение' }}</h2>
      <button type="button" class="msg-btn-icon" aria-label="Закрыть просмотр" @click="lightboxDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <img v-if="lightboxUrl" :src="lightboxUrl" :alt="lightboxName" class="messenger-lightbox-img">
  </dialog>
</template>
