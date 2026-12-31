<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Check, LogOut, Plus, Search, Trash2, UserMinus, UserPlus, X } from 'lucide-vue-next'
import EntityPicker from './EntityPicker.vue'
import MessengerAvatar from './MessengerAvatar.vue'
import { useSite } from './store'
import { formatLocaleDate, intlLocale } from './preferences'
import {
  preferredChatName,
  type ChatGroupAccess,
  type ChatGroupDetails,
  type ChatGroupSummary,
  type ChatPlayer,
} from './messengerApi'

const site = useSite()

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
    const nick = preferredChatName(player.name, player.minecraftName, player.chatNameStyle)
    const handle = player.handle ? `@${player.handle}` : ''
    const status = player.online
      ? (player.serverName ? site.t(`В игре: ${player.serverName}`, `In game: ${player.serverName}`) : site.t('В игре', 'In game'))
      : site.t('Не в сети', 'Offline')
    return {
      value: player.id,
      label: nick,
      detail: [handle, status].filter(Boolean).join(' / '),
      avatar: { name: nick, skinUrl: player.skinUrl ?? null },
      avatarUrl: player.avatarUrl ?? null,
    }
  })
)

const filteredPlayers = computed(() => {
  const loc = intlLocale(site.locale)
  const term = dmQuery.value.trim().toLocaleLowerCase(loc).replace(/^@/, '')
  if (!term) return props.players
  return props.players.filter(p =>
    (p.minecraftName || p.name).toLocaleLowerCase(loc).includes(term) ||
    p.name.toLocaleLowerCase(loc).includes(term) ||
    (p.handle || '').toLocaleLowerCase(loc).includes(term)
  )
})

const filteredGroups = computed(() => {
  const loc = intlLocale(site.locale)
  const term = groupSearch.value.trim().toLocaleLowerCase(loc)
  if (!term) return props.groups
  return props.groups.filter(g =>
    g.title.toLocaleLowerCase(loc).includes(term) ||
    g.ownerName.toLocaleLowerCase(loc).includes(term)
  )
})

const existingMemberSet = computed(() => new Set(props.groupDetails?.members.map(m => m.userId) ?? []))
const inviteOptions = computed(() =>
  playerOptions.value.filter(opt => !existingMemberSet.value.has(opt.value) && opt.value !== props.meId)
)

const selectedNewMembers = computed(() =>
  groupMemberIds.value.map(id => {
    const found = props.players.find(p => p.id === id)
    return { id, label: found ? preferredChatName(found.name, found.minecraftName, found.chatNameStyle) : id }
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
    dialogError.value = site.t('Введите название группы.', 'Enter a group name.')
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
    dialogError.value = site.t('Введите название группы.', 'Enter a group name.')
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
    dialogError.value = site.t('Нужна корректная HTTPS-ссылка без логина и пароля.', 'Provide a valid HTTPS link without credentials.')
    return
  }
  const name = linkName.value.trim()
  onLinkSubmit?.({ url: parsed.toString(), ...(name ? { name: name.slice(0, 120) } : {}) })
  linkDialog.value?.close()
}

function accessLabel(access: string) {
  if (access === 'open') return site.t('Открытая', 'Open')
  if (access === 'request') return site.t('По заявке', 'Request')
  return site.t('По приглашению', 'Invite only')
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
      <h2 id="msg-dm-title">{{ site.t('Новое личное сообщение', 'New direct message') }}</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" :aria-label="site.t('Закрыть', 'Close')" @click="dmDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div class="messenger-form">
      <label class="messenger-field">
        <span>{{ site.t('Поиск по нику или @handle', 'Search by name or @handle') }}</span>
        <div class="messenger-search">
          <Search :size="15" aria-hidden="true" />
          <input
            v-model="dmQuery"
            type="search"
            placeholder="@steve"
            autocomplete="off"
            @input="emit('search-players', dmQuery)"
          >
        </div>
      </label>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <p v-if="playersLoading" class="messenger-composer-hint" role="status">{{ site.t('Ищем игроков', 'Searching players') }}</p>
      <div v-else-if="filteredPlayers.length" class="messenger-dialog-list">
        <div v-for="player in filteredPlayers" :key="player.id" class="messenger-dialog-row">
          <div class="messenger-dialog-row-copy">
            <MessengerAvatar
              :name="preferredChatName(player.name, player.minecraftName, player.chatNameStyle)"
              :avatar-url="player.avatarUrl"
              :skin-url="player.skinUrl"
              :size="32"
            />
            <div>
              <strong>{{ preferredChatName(player.name, player.minecraftName, player.chatNameStyle) }}</strong>
              <small>
                <span v-if="player.handle">@{{ player.handle }}</span>
                <span v-if="player.online" class="is-online">
                  / {{ player.serverName ? site.t(`В игре: ${player.serverName}`, `In game: ${player.serverName}`) : site.t('В игре', 'In game') }}
                </span>
                <span v-else> / {{ site.t('Не в сети', 'Offline') }}</span>
              </small>
            </div>
          </div>
          <button
            type="button"
            class="msg-btn msg-btn-compact"
            :disabled="busy || !canSend"
            @click="emit('open-dm', player.id)"
          >
            {{ site.t('Написать', 'Message') }}
          </button>
        </div>
      </div>
      <p v-else class="messenger-empty">{{ site.t('Игроки не найдены.', 'No players found.') }}</p>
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
      <h2 id="msg-create-title">{{ site.t('Создать группу', 'Create group') }}</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" :aria-label="site.t('Закрыть', 'Close')" @click="createDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <form class="messenger-form" @submit.prevent="submitCreateGroup">
      <label class="messenger-field">
        <span>{{ site.t('Название', 'Name') }}</span>
        <input v-model="groupTitle" type="text" maxlength="48" :placeholder="site.t('Строители', 'Builders')" required>
      </label>
      <label class="messenger-field">
        <span>{{ site.t('Доступ', 'Access') }}</span>
        <select v-model="groupAccess">
          <option value="invite">{{ site.t('По приглашению', 'Invite only') }}</option>
          <option value="request">{{ site.t('По заявке', 'Request') }}</option>
          <option value="open">{{ site.t('Открытая группа', 'Open group') }}</option>
        </select>
      </label>
      <label class="messenger-check">
        <input v-model="groupFullHistory" type="checkbox">
        <span>{{ site.t('Новые участники видят всю историю', 'New members see full history') }}</span>
      </label>
      <div class="messenger-field">
        <label for="msg-create-member-pick">{{ site.t('Пригласить участников', 'Invite members') }}</label>
        <EntityPicker
          id="msg-create-member-pick"
          v-model="groupMemberPick"
          :options="playerOptions"
          :placeholder="site.t('Выберите игрока', 'Select player')"
          @change="addCreateMember"
        />
        <div v-if="selectedNewMembers.length" class="messenger-chip-list">
          <span v-for="item in selectedNewMembers" :key="item.id" class="messenger-member-chip">
            {{ item.label }}
            <button
              type="button"
              :aria-label="site.t(`Убрать ${item.label}`, `Remove ${item.label}`)"
              @click="removeCreateMember(item.id)"
            >
              <X :size="12" aria-hidden="true" />
            </button>
          </span>
        </div>
      </div>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <div class="messenger-dialog-actions">
        <button type="button" class="msg-btn-secondary" :disabled="busy" @click="createDialog?.close()">{{ site.t('Отмена', 'Cancel') }}</button>
        <button type="submit" class="msg-btn" :disabled="busy || !canCreateGroup || !groupTitle.trim()">
          <Plus :size="15" aria-hidden="true" />{{ site.t('Создать', 'Create') }}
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
      <h2 id="msg-browse-title">{{ site.t('Поиск групп', 'Browse groups') }}</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" :aria-label="site.t('Закрыть', 'Close')" @click="browseDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div class="messenger-form">
      <div class="messenger-search">
        <Search :size="15" aria-hidden="true" />
        <input v-model="groupSearch" type="search" :aria-label="site.t('Поиск групп', 'Search groups')" :placeholder="site.t('Название или владелец', 'Name or owner')">
      </div>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <p v-if="dialogNotice" class="messenger-banner is-info" role="status">{{ dialogNotice }}</p>
      <p v-if="groupsLoading" class="messenger-composer-hint" role="status">{{ site.t('Загружаем группы', 'Loading groups') }}</p>
      <div v-else-if="filteredGroups.length" class="messenger-dialog-list">
        <div v-for="group in filteredGroups" :key="group.id" class="messenger-dialog-row">
          <div class="messenger-dialog-row-copy">
            <div>
              <strong>{{ group.title }}</strong>
              <small>
                {{ accessLabel(group.access) }} / {{ site.t(`Участников: ${group.memberCount}`, `Members: ${group.memberCount}`) }}
                <span v-if="group.ownerName"> / {{ group.ownerName }}</span>
              </small>
            </div>
          </div>
          <span v-if="group.joined" class="messenger-badge is-muted">{{ site.t('Вы в группе', 'Joined') }}</span>
          <span v-else-if="group.requested" class="messenger-badge is-muted">{{ site.t('Заявка подана', 'Requested') }}</span>
          <button
            v-else-if="group.access === 'open' || group.access === 'request'"
            type="button"
            class="msg-btn msg-btn-compact"
            :disabled="busy"
            @click="emit('join-group', group.id)"
          >
            {{ group.access === 'open' ? site.t('Вступить', 'Join') : site.t('Подать заявку', 'Request') }}
          </button>
        </div>
      </div>
      <p v-else class="messenger-empty">{{ site.t('Доступных групп пока нет.', 'No available groups yet.') }}</p>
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
      <h2 id="msg-manage-title">{{ groupDetails?.channel.title || site.t('Управление группой', 'Manage group') }}</h2>
      <button type="button" class="msg-btn-icon" :disabled="busy" :aria-label="site.t('Закрыть', 'Close')" @click="manageDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div v-if="groupDetails" class="messenger-form">
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <p v-if="dialogNotice" class="messenger-banner is-info" role="status">{{ dialogNotice }}</p>

      <form v-if="groupDetails.isOwner" class="messenger-form" @submit.prevent="submitUpdateGroup">
        <label class="messenger-field">
          <span>{{ site.t('Название', 'Name') }}</span>
          <input v-model="editTitle" type="text" maxlength="48" required>
        </label>
        <label class="messenger-field">
          <span>{{ site.t('Доступ', 'Access') }}</span>
          <select v-model="editAccess">
            <option value="invite">{{ site.t('По приглашению', 'Invite only') }}</option>
            <option value="request">{{ site.t('По заявке', 'Request') }}</option>
            <option value="open">{{ site.t('Открытая группа', 'Open group') }}</option>
          </select>
        </label>
        <label class="messenger-check">
          <input v-model="editFullHistory" type="checkbox">
          <span>{{ site.t('Новые участники видят всю историю', 'New members see full history') }}</span>
        </label>
        <div class="messenger-dialog-actions">
          <button type="submit" class="msg-btn msg-btn-compact" :disabled="busy || !editTitle.trim()">
            {{ site.t('Сохранить', 'Save') }}
          </button>
        </div>
      </form>
      <p v-else class="messenger-chat-sub">
        {{ accessLabel(groupDetails.channel.access) }} /
        {{ groupDetails.channel.fullHistory ? site.t('Полная история', 'Full history') : site.t('История после входа', 'History after join') }}
      </p>

      <div v-if="groupDetails.isOwner" class="messenger-section-divider">
        <h3>{{ site.t('Пригласить игрока', 'Invite player') }}</h3>
        <div class="messenger-invite-row">
          <div class="messenger-field">
            <EntityPicker
              id="msg-invite-pick"
              v-model="invitePick"
              :options="inviteOptions"
              :placeholder="site.t('Выберите игрока', 'Select player')"
            />
          </div>
          <button type="button" class="msg-btn msg-btn-compact" :disabled="busy || !invitePick" @click="submitInvite">
            <UserPlus :size="14" aria-hidden="true" />{{ site.t('Пригласить', 'Invite') }}
          </button>
        </div>
      </div>

      <div v-if="groupDetails.isOwner && groupDetails.requests.length" class="messenger-section-divider">
        <h3>{{ site.t(`Заявки (${groupDetails.requests.length})`, `Requests (${groupDetails.requests.length})`) }}</h3>
        <div class="messenger-dialog-list">
          <div v-for="req in groupDetails.requests" :key="req.userId" class="messenger-dialog-row">
            <div class="messenger-dialog-row-copy">
              <MessengerAvatar :name="req.name" :size="28" />
              <div>
                <strong>{{ req.name }}</strong>
                <small>{{ formatLocaleDate(req.createdAt, site.locale, { dateStyle: 'short', timeStyle: 'short' }) }}</small>
              </div>
            </div>
            <div class="messenger-chat-head-actions">
              <button
                type="button"
                class="msg-btn msg-btn-compact"
                :disabled="busy"
                :aria-label="site.t('Одобрить заявку', 'Approve request')"
                @click="emit('approve-request', { id: groupDetails.channel.id, userId: req.userId })"
              >
                <Check :size="14" aria-hidden="true" />
              </button>
              <button
                type="button"
                class="msg-btn-danger msg-btn-compact"
                :disabled="busy"
                :aria-label="site.t('Отклонить заявку', 'Reject request')"
                @click="emit('reject-request', { id: groupDetails.channel.id, userId: req.userId })"
              >
                <X :size="14" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="messenger-section-divider">
        <h3>{{ site.t(`Участники (${groupDetails.members.length})`, `Members (${groupDetails.members.length})`) }}</h3>
        <div class="messenger-dialog-list">
          <div v-for="member in groupDetails.members" :key="member.userId" class="messenger-dialog-row">
            <div class="messenger-dialog-row-copy">
              <MessengerAvatar :name="member.name" :size="28" />
              <div>
                <strong>{{ member.name }}</strong>
                <small>{{ member.isOwner ? site.t('Владелец', 'Owner') : site.t('Участник', 'Member') }}</small>
              </div>
            </div>
            <button
              v-if="groupDetails.isOwner && !member.isOwner"
              type="button"
              class="msg-btn-danger msg-btn-compact"
              :disabled="busy"
              :aria-label="site.t(`Удалить ${member.name}`, `Remove ${member.name}`)"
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
            <LogOut :size="14" aria-hidden="true" />{{ site.t('Выйти из группы', 'Leave group') }}
          </button>
        </div>
        <div v-else class="messenger-dialog-actions">
          <span class="messenger-chat-sub">{{ site.t(`Выйти из "${groupDetails.channel.title}"?`, `Leave "${groupDetails.channel.title}"?`) }}</span>
          <button type="button" class="msg-btn-secondary msg-btn-compact" :disabled="busy" @click="confirmingLeave = false">
            {{ site.t('Отмена', 'Cancel') }}
          </button>
          <button
            type="button"
            class="msg-btn-danger msg-btn-compact"
            :disabled="busy"
            @click="emit('leave-group', groupDetails.channel.id)"
          >
            <Trash2 :size="14" aria-hidden="true" />{{ site.t('Выйти', 'Leave') }}
          </button>
        </div>
      </div>
    </div>
    <p v-else class="messenger-empty" role="status">{{ site.t('Загружаем данные группы', 'Loading group details') }}</p>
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
      <h2 id="msg-link-title">{{ site.t('Прикрепить ссылку', 'Attach link') }}</h2>
      <button type="button" class="msg-btn-icon" :aria-label="site.t('Закрыть', 'Close')" @click="linkDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <form class="messenger-form" @submit.prevent="submitLink">
      <label class="messenger-field">
        <span>{{ site.t('HTTPS-ссылка', 'HTTPS URL') }}</span>
        <input v-model="linkUrl" type="url" placeholder="https://example.org/file" required>
      </label>
      <label class="messenger-field">
        <span>{{ site.t('Подпись', 'Label') }}</span>
        <input v-model="linkName" type="text" maxlength="120" :placeholder="site.t('Необязательно', 'Optional')">
      </label>
      <p v-if="dialogError" class="messenger-banner" role="alert">{{ dialogError }}</p>
      <div class="messenger-dialog-actions">
        <button type="button" class="msg-btn-secondary" @click="linkDialog?.close()">{{ site.t('Отмена', 'Cancel') }}</button>
        <button type="submit" class="msg-btn">{{ site.t('Прикрепить', 'Attach') }}</button>
      </div>
    </form>
  </dialog>

  <!-- Lightbox -->
  <dialog
    ref="lightboxDialog"
    class="messenger-dialog is-lightbox"
    :aria-label="lightboxName || site.t('Просмотр изображения', 'Image preview')"
    @cancel.prevent="lightboxDialog?.close()"
    @click="backdropClose($event, lightboxDialog)"
  >
    <header class="messenger-dialog-head">
      <h2>{{ lightboxName || site.t('Изображение', 'Image') }}</h2>
      <button type="button" class="msg-btn-icon" :aria-label="site.t('Закрыть просмотр', 'Close preview')" @click="lightboxDialog?.close()">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <img v-if="lightboxUrl" :src="lightboxUrl" :alt="lightboxName" class="messenger-lightbox-img">
  </dialog>
</template>
