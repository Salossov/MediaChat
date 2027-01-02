<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Component } from 'vue'
import {
  Activity,
  ExternalLink,
  Feather,
  Flag,
  Globe,
  HardDrive,
  Lock,
  Menu,
  Package,
  Search,
  Server,
  Shield,
  ShieldCheck,
  Shirt,
  SlidersHorizontal,
  Trash2,
  UserRound,
  Users,
  X,
} from 'lucide-vue-next'
import './workspace-surfaces.css'
import './admin.css'
import { useSite } from './store'
import { formatLocaleDate, intlLocale } from './preferences'
import { ROLE_COLOR_PATTERN, sampleRoleColor, validRoleGradient, type RoleGradientStop } from './roleGradient'
import { playerQuotaBytes, playerQuotaDraft, playerQuotaUnits, type PlayerQuotaDraft, type PlayerQuotaUnit } from './playerQuota'
import { lookImage, type ChatNameStyle } from './api'
import type { Look as PlayerLook, Part } from './model'
import AdminSkinFace from './AdminSkinFace.vue'
import EntityPicker from './EntityPicker.vue'
import Player from './Player.vue'
import PlayerIdentity from './PlayerIdentity.vue'
import ModpackAdmin from './ModpackAdmin.vue'
import Servers from './Servers.vue'
import Metrics from './Metrics.vue'
import Moderation from './Moderation.vue'
import MinecraftRolePermissions from './MinecraftRolePermissions.vue'
import RoleGradientEditor from './RoleGradientEditor.vue'
import OutboundProxyAdmin from './OutboundProxyAdmin.vue'

const site = useSite()

type Look = {
  skin: string | null
  cape: string | null
  wings: string | null
  thin: boolean
}

type User = {
  id: string
  name: string
  email: string
  handle?: string
  minecraftName?: string
  chatNameStyle?: ChatNameStyle
  nameColors?: RoleGradientStop[]
  linked?: boolean
  isOwner: boolean
  permissions: string[]
  roleIds: string[]
  used: number
  quota: number
  avatarUrl?: string | null
  look?: Look
  effectiveLook?: Look
}

type Role = {
  id: string
  name: string
  color: string
  gradientStops?: RoleGradientStop[] | null
  position: number
  allow: string[]
  deny: string[]
  system: boolean
}
type RoleEvent = { id: number; actorName: string | null; createdAt: string; operation: string; member: { id: string; name: string } | null }
type RoleTab = 'basic' | 'permissions' | 'minecraft' | 'members' | 'history'
const DEFAULT_ROLE_COLOR = '#82dfbf'
const DEFAULT_GRADIENT_END = '#a1b5ff'

type Report = {
  id: string
  ownerName: string
  text: string
  createdAt: string
}

type AdminPayload = {
  roles: Role[]
  users: User[]
  permissions: string[]
  minecraftRoleIds?: string[]
}

type UploadLimitsPayload = {
  chatMediaMaxBytes: number
  diskFileMaxBytes: number | null
  maxRequestBodyBytes: number
  chatMediaInputMaxBytes: number
  chatMediaOutputMaxBytes: number
  watermediaMaxBytes: number
  sharedDrive?: { quota: number; used: number }
}

type Section = 'users' | 'roles' | 'files' | 'limits' | 'pack' | 'servers' | 'metrics' | 'proxy'
type PlayerTab = 'list' | 'moderation' | 'reports'
type NavItem = { id: Section; label: string; icon: Component; count?: number }
type NavGroup = { label: string; items: NavItem[] }

const emit = defineEmits<{
  'open-drive': [userId: string]
}>()

const permissionLabels: Record<string, string> = {
  'roles.view': 'Просмотр ролей и игроков',
  'roles.manage': 'Создание и изменение ролей',
  'minecraft.permissions.manage': 'Изменение прав Minecraft',
  'roles.assign': 'Назначение ролей игрокам',
  'quota.manage': 'Управление квотами и лимитами',
  'files.upload': 'Загрузка файлов на диск',
  'files.share': 'Публичные ссылки на файлы',
  'files.manage': 'Управление файлами игроков',
  'packs.view': 'Просмотр наборов стикеров',
  'packs.create': 'Создание наборов стикеров',
  'packs.add': 'Добавление в наборы',
  'packs.official': 'Официальные наборы',
  'packs.manage': 'Управление наборами',
  'packs.limit.manage': 'Изменение лимитов наборов',
  'reports.view': 'Просмотр обращений',
  'chat.send': 'Отправка сообщений в чат',
  'chat.moderate': 'Модерация чата и жалоб',
  'groups.create': 'Создание групп чата',
  'game.join': 'Вход на игровой сервер',
}

const permissionGroups = [
  { title: 'Аккаунты и роли', items: ['roles.view', 'roles.manage', 'roles.assign', 'quota.manage', 'minecraft.permissions.manage'] },
  { title: 'Файлы и наборы', items: ['files.upload', 'files.share', 'files.manage', 'packs.view', 'packs.create', 'packs.add', 'packs.official', 'packs.manage', 'packs.limit.manage'] },
  { title: 'Сообщество', items: ['reports.view', 'chat.send', 'chat.moderate', 'groups.create', 'game.join'] },
]

const quotaPresets = [512 * 1024 ** 2, 2 * 1024 ** 3, 5 * 1024 ** 3, 10 * 1024 ** 3]

const chatMediaPresets = [
  { label: '5 МиБ', mib: '5' },
  { label: '8 МиБ', mib: '8' },
  { label: '20 МиБ', mib: '20' },
  { label: '50 МиБ', mib: '50' },
  { label: '64 МиБ', mib: '64' },
]

const diskFilePresets = [
  { label: '50 МиБ', mib: '50' },
  { label: '256 МиБ', mib: '256' },
  { label: '1 ГиБ', mib: '1024' },
  { label: '2 ГиБ', mib: '2048' },
]

const sharedDrivePresets = [
  { label: '512 МиБ', mib: '512' },
  { label: '1 ГиБ', mib: '1024' },
  { label: '5 ГиБ', mib: '5120' },
  { label: '10 ГиБ', mib: '10240' },
]

const uploadLimits = ref<UploadLimitsPayload | null>(null)
const sharedDrive = ref<{ quota: number; used: number } | null>(null)
const chatMediaMaxDraft = ref('')
const diskFileMaxDraft = ref('')
const sharedDriveQuotaDraft = ref('')

const me = ref<User | null>(null)
const roles = ref<Role[]>([])
const users = ref<User[]>([])
const permissions = ref<string[]>([])
const allPermissions = ref<string[]>([])
const minecraftRoleIds = ref(new Set<string>())
const reports = ref<Report[]>([])

const active = ref<Section>('users')
const mobileNavOpen = ref(false)
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const notice = ref('')

// Players master-detail state
const userSearch = ref('')
const selectedUserId = ref('')
const quotaDraft = ref<Record<string, PlayerQuotaDraft>>({})
const roleDraftIds = ref<Record<string, string[]>>({})
const appearanceDialog = ref<HTMLDialogElement>()
const appearanceLook = shallowRef<PlayerLook | null>(null)
const appearancePreview = shallowRef<{ player: string; part: Part; title: string } | null>(null)
const appearanceError = ref('')
let appearanceRequest = 0

// Roles master-detail state
const selectedRoleId = ref('')
const isCreatingRole = ref(false)
const roleDraft = ref<Role | null>(null)
const confirmDeleteRoleId = ref('')
const roleSearch = ref('')
const permissionSearch = ref('')
const roleTab = ref<RoleTab>('basic')
const roleMemberToAdd = ref('')
const confirmRemoveMemberId = ref('')
const roleHistory = ref<RoleEvent[]>([])
const historyLoading = ref(false)
const historyError = ref('')
const roleTabs = computed<{ id: RoleTab; label: string }[]>(() => [
  { id: 'basic', label: site.t('Основное', 'General') },
  { id: 'permissions', label: site.t('Права', 'Permissions') },
  { id: 'minecraft', label: 'Minecraft' },
  { id: 'members', label: site.t('Участники', 'Members') },
  { id: 'history', label: site.t('История', 'History') },
])

const can = (permission: string) => permissions.value.includes(permission)

const visibleRoles = computed(() =>
  [...roles.value]
    .filter(role => role.id !== 'owner')
    .sort((a, b) => b.position - a.position || a.name.localeCompare(b.name, 'ru'))
)

const roleById = computed(() => new Map(visibleRoles.value.map(role => [role.id, role])))

function cloneRole(role: Role): Role {
  return {
    ...role,
    gradientStops: validRoleGradient(role.gradientStops) ? role.gradientStops.map(stop => ({ ...stop })) : null,
    allow: [...role.allow],
    deny: [...role.deny],
  }
}

function roleColorStyle(role: Pick<Role, 'color' | 'gradientStops'>) {
  const stops = role.gradientStops
  const background = validRoleGradient(stops)
    ? `linear-gradient(90deg, ${stops.map(stop => `${stop.color} ${stop.position}%`).join(', ')})`
    : ROLE_COLOR_PATTERN.test(role.color) ? role.color : '#ffffff'
  return { '--adm-role-color': background }
}

function setRoleGradient(enabled: boolean) {
  const draft = roleDraft.value
  if (!draft) return
  draft.color = draft.gradientStops?.[0]?.color ?? draft.color
  draft.gradientStops = enabled
    ? [{ color: draft.color, position: 0 }, { color: DEFAULT_GRADIENT_END, position: 100 }]
    : null
}

function rolePositionOf(user: User): number {
  if (user.isOwner) return Number.POSITIVE_INFINITY
  return Math.max(
    ...visibleRoles.value.filter(role => user.roleIds.includes(role.id)).map(role => role.position),
    Number.NEGATIVE_INFINITY
  )
}

const myPosition = computed(() => (me.value ? rolePositionOf(me.value) : Number.NEGATIVE_INFINITY))

const maxRolePosition = computed(() => {
  if (me.value?.isOwner) return undefined
  if (!Number.isFinite(myPosition.value)) return 0
  return Math.floor(myPosition.value) - 1
})

const canCreateRole = computed(() => {
  if (!can('roles.manage')) return false
  if (me.value?.isOwner) return true
  return (maxRolePosition.value ?? 0) >= 1
})

function canManageHierarchy(target: User): boolean {
  if (!me.value || target.id === me.value.id) return false
  return rolePositionOf(target) < myPosition.value
}

function canEditUserRoles(target: User): boolean {
  if (!me.value || !can('roles.assign')) return false
  if (me.value.isOwner && target.isOwner) return true
  return canManageHierarchy(target)
}

function canEditUserQuota(target: User): boolean {
  if (!can('quota.manage')) return false
  if (target.id === me.value?.id) return me.value.isOwner
  return canManageHierarchy(target)
}

function canTogglePermission(permission: string): boolean {
  if (me.value?.isOwner) return true
  return permissions.value.includes(permission)
}

function rolePermissionsCovered(role: Role): boolean {
  if (me.value?.isOwner) return true
  if (minecraftRoleIds.value.has(role.id) && !can('minecraft.permissions.manage')) return false
  return [...role.allow, ...role.deny].every(p => permissions.value.includes(p))
}

function canEditMinecraft(role: Role): boolean {
  if (!can('minecraft.permissions.manage')) return false
  if (me.value?.isOwner && role.id === 'everyone') return true
  return !role.system && role.position < myPosition.value && rolePermissionsCovered(role) && !roleUsedByHigherUser(role)
}

function updateMinecraftRole(id: string, configured: boolean) {
  if (configured) minecraftRoleIds.value.add(id)
  else minecraftRoleIds.value.delete(id)
}

function roleUsedByHigherUser(role: Role): boolean {
  if (me.value?.isOwner || !me.value) return false
  return users.value.some(user =>
    user.roleIds.includes(role.id) && (user.id === me.value!.id || rolePositionOf(user) >= myPosition.value)
  )
}

function canEditRole(role: Role): boolean {
  if (!can('roles.manage') || role.system || role.id === 'owner') return false
  if (me.value?.isOwner) return true
  return role.position < myPosition.value && rolePermissionsCovered(role) && !roleUsedByHigherUser(role)
}

function roleLockReason(role: Role): string {
  if (role.system) return 'Системная роль, изменение отключено'
  if (!can('roles.manage')) return 'Режим просмотра ролей'
  if (!me.value?.isOwner) {
    if (role.position >= myPosition.value) return 'Приоритет роли равен или выше вашего'
    if (!rolePermissionsCovered(role)) return 'В роли есть права, которых у вас нет'
    if (roleUsedByHigherUser(role)) return 'Роль назначена игроку с равным или более высоким приоритетом'
  }
  return ''
}

const selectedRole = computed(() =>
  isCreatingRole.value ? null : visibleRoles.value.find(role => role.id === selectedRoleId.value) ?? null
)
const displayRole = computed(() => roleDraft.value ?? selectedRole.value)
const rolePreview = computed(() => {
  const role = displayRole.value
  const stops = role && role.id !== 'everyone'
    ? validRoleGradient(role.gradientStops) ? role.gradientStops : [{ color: role.color, position: 0 }]
    : []
  function samples(name: string, brightness: number) {
    const characters = Array.from(name)
    return characters.map((character, index) => ({
      character,
      color: sampleRoleColor(stops, 100 * index / Math.max(1, characters.length - 1), brightness),
    }))
  }
  return { name: samples('PlayerOne', 1), handle: samples('@playerone', 0.8) }
})
const filteredRoles = computed(() => {
  const term = roleSearch.value.trim().toLocaleLowerCase('ru')
  return visibleRoles.value.filter(role => role.name.toLocaleLowerCase('ru').includes(term))
})
const roleMembers = computed(() => {
  const id = selectedRole.value?.id
  return id ? users.value.filter(user => user.roleIds.includes(id)) : []
})
function canManageRoleMembers(role: Role): boolean {
  if (!can('roles.assign') || role.id === 'owner') return false
  if (minecraftRoleIds.value.has(role.id) && !can('minecraft.permissions.manage')) return false
  if (role.id === 'everyone' && me.value?.isOwner) return true
  return !role.system && role.position < myPosition.value && rolePermissionsCovered(role)
}
function canChangeRoleMember(role: Role, user: User, assigned: boolean): boolean {
  return canEditUserRoles(user) && canManageRoleMembers(role) && (role.id !== 'everyone' || assigned || !!user.isOwner)
}
const roleMemberOptions = computed(() => {
  const role = selectedRole.value
  if (!role) return []
  return users.value.filter(user => !user.roleIds.includes(role.id) && canChangeRoleMember(role, user, true)).map(user => ({
    value: user.id,
    label: user.name,
    detail: [user.handle ? `@${user.handle}` : '', user.minecraftName !== user.name ? user.minecraftName : ''].filter(Boolean).join(' · '),
    avatar: { name: user.name, skinUrl: skinOf(user) },
    avatarUrl: user.avatarUrl,
  }))
})
const pickedRoleMember = computed(() => users.value.find(user => user.id === roleMemberToAdd.value) ?? null)
const filteredPermissions = computed(() => {
  const term = permissionSearch.value.trim().toLocaleLowerCase('ru')
  return permissionGroups.map(group => ({
    title: group.title,
    items: group.items.filter(item => allPermissions.value.includes(item)
      && `${permissionTitle(item)} ${item}`.toLocaleLowerCase('ru').includes(term)),
  })).filter(group => group.items.length)
})

function sameSet(a: string[], b: string[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  if (left.size !== right.size) return false
  for (const item of left) if (!right.has(item)) return false
  return true
}

function sameGradient(a: RoleGradientStop[] | null | undefined, b: RoleGradientStop[] | null | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((stop, index) =>
    stop.color.toLowerCase() === right[index]!.color.toLowerCase() && stop.position === right[index]!.position,
  )
}

const roleDraftDirty = computed(() => {
  const draft = roleDraft.value
  if (!draft) return false
  if (!draft.id) return draft.name.trim().length > 0 || draft.color !== DEFAULT_ROLE_COLOR || !!draft.gradientStops
    || Number(draft.position) !== 1 || draft.allow.length > 0 || draft.deny.length > 0
  const saved = roleById.value.get(draft.id)
  if (!saved) return true
  return (
    draft.name.trim() !== saved.name ||
    draft.color.toLowerCase() !== saved.color.toLowerCase() ||
    !sameGradient(draft.gradientStops, saved.gradientStops) ||
    Number(draft.position) !== saved.position ||
    !sameSet(draft.allow, saved.allow) ||
    !sameSet(draft.deny, saved.deny)
  )
})

function roleOptionState(target: User, role: Role) {
  const draft = roleDraftIds.value[target.id] ?? []
  if (role.id === 'everyone') {
    if (!target.isOwner) {
      return { checked: true, disabled: true, reason: 'Обязательная' }
    }
    const editable = canEditUserRoles(target)
    return { checked: draft.includes(role.id), disabled: !editable, reason: '' }
  }
  if (role.system) {
    return { checked: draft.includes(role.id), disabled: true, reason: 'Системная' }
  }
  if (!canEditUserRoles(target)) {
    return { checked: draft.includes(role.id), disabled: true, reason: '' }
  }
  if (!me.value?.isOwner) {
    if (role.position >= myPosition.value) {
      return { checked: draft.includes(role.id), disabled: true, reason: 'Выше приоритет' }
    }
    if (!rolePermissionsCovered(role)) {
      return { checked: draft.includes(role.id), disabled: true, reason: 'Нет прав роли' }
    }
  }
  return { checked: draft.includes(role.id), disabled: false, reason: '' }
}

function toggleUserRole(target: User, role: Role, enabled: boolean) {
  if (roleOptionState(target, role).disabled) return
  const current = new Set(roleDraftIds.value[target.id] ?? target.roleIds)
  if (enabled) current.add(role.id)
  else current.delete(role.id)
  if (!target.isOwner) current.add('everyone')
  current.delete('owner')
  roleDraftIds.value[target.id] = [...current]
}

function resetUserRoles(target: User) {
  roleDraftIds.value[target.id] = target.roleIds.filter(id => id !== 'owner')
}

function userLockReason(target: User): string {
  if (!me.value) return ''
  if (target.isOwner && !me.value.isOwner) return 'Учетная запись владельца защищена от изменений'
  if (me.value.isOwner && target.isOwner) return 'Обычные роли и «Все игроки» доступны для правки. Владение и квота защищены'
  if (target.id === me.value.id) return 'Нельзя менять роли и квоту собственной учетной записи'
  if (rolePositionOf(target) >= myPosition.value) return 'Приоритет игрока равен или выше вашего'
  return ''
}

function rolesDirty(target: User): boolean {
  const saved = target.roleIds.filter(id => id !== 'owner')
  const draft = (roleDraftIds.value[target.id] ?? []).filter(id => id !== 'owner')
  if (!target.isOwner) {
    if (!saved.includes('everyone')) saved.push('everyone')
    if (!draft.includes('everyone')) draft.push('everyone')
  }
  return !sameSet(saved, draft)
}

function userRoleDots(user: User): Role[] {
  return visibleRoles.value.filter(role => role.id !== 'everyone' && user.roleIds.includes(role.id)).slice(0, 4)
}

const navGroups = computed<NavGroup[]>(() => {
  const groups: NavGroup[] = []
  const people: NavItem[] = [
    ...(playerTabs.value.length ? [{ id: 'users' as const, label: site.t('Игроки', 'Players'), icon: Users, count: users.value.length || undefined }] : []),
    ...(can('roles.view') ? [{ id: 'roles' as const, label: site.t('Роли и права', 'Roles'), icon: Shield, count: visibleRoles.value.length || undefined }] : []),
  ]
  if (people.length) groups.push({ label: site.t('Люди', 'People'), items: people })

  const storage: NavItem[] = [
    ...(can('files.manage') ? [{ id: 'files' as const, label: site.t('Файлы', 'Files'), icon: HardDrive }] : []),
    ...(can('quota.manage') ? [{ id: 'limits' as const, label: site.t('Лимиты', 'Limits'), icon: SlidersHorizontal }] : []),
  ]
  if (storage.length) groups.push({ label: site.t('Данные', 'Data'), items: storage })

  const infra: NavItem[] = me.value?.isOwner
    ? [
        { id: 'servers', label: site.t('Серверы', 'Servers'), icon: Server },
        { id: 'metrics', label: site.t('Мониторинг', 'Metrics'), icon: Activity },
        { id: 'pack', label: site.t('Сборка игры', 'Modpack'), icon: Package },
        { id: 'proxy', label: site.t('Прокси', 'Proxy'), icon: Globe },
      ]
    : []
  if (infra.length) groups.push({ label: site.t('Инфраструктура', 'Infrastructure'), items: infra })

  return groups
})

const playerTab = ref<PlayerTab>('list')
const playerTabs = computed(() => [
  ...(can('roles.view') ? [{ id: 'list' as const, label: site.t('Список', 'Directory'), icon: Users }] : []),
  ...(can('chat.moderate') ? [{ id: 'moderation' as const, label: site.t('Модерация', 'Moderation'), icon: ShieldCheck }] : []),
  ...(can('reports.view') ? [{ id: 'reports' as const, label: site.t('Обращения', 'Reports'), icon: Flag }] : []),
])
const currentPlayerTab = computed(() => playerTabs.value.find(tab => tab.id === playerTab.value)?.id ?? playerTabs.value[0]?.id)

const sections = computed(() => navGroups.value.flatMap(group => group.items))
const nonFileSections = computed(() => sections.value.filter(item => item.id !== 'files'))
const currentSection = computed(() => sections.value.find(item => item.id === active.value) ?? sections.value[0] ?? null)

const meRoleLabel = computed(() => {
  if (!me.value) return ''
  if (me.value.isOwner) return site.t('Владелец', 'Owner')
  const top = visibleRoles.value.find(role => role.id !== 'everyone' && me.value!.roleIds.includes(role.id))
  return top?.name ?? site.t('Участник', 'Member')
})

const visibleUsers = computed(() => {
  const loc = intlLocale(site.locale)
  const term = userSearch.value.trim().toLocaleLowerCase(loc)
  return users.value.filter(user => !term || `${user.name} ${user.email}`.toLocaleLowerCase(loc).includes(term))
})

const selectedUser = computed(() =>
  users.value.find(user => user.id === selectedUserId.value) ?? visibleUsers.value[0] ?? null
)
const selectedQuota = computed(() => {
  const draft = selectedUser.value && quotaDraft.value[selectedUser.value.id]
  return draft ? playerQuotaBytes(draft) : null
})

function skinOf(user: User) {
  return user.effectiveLook?.skin ?? user.look?.skin ?? null
}

const moderationPlayers = computed(() =>
  users.value.map(user => ({
    value: user.name,
    label: user.name,
    avatarUrl: user.avatarUrl ?? skinOf(user),
  }))
)

const packPlayers = computed(() =>
  users.value.map(user => ({
    id: user.id,
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarUrl ?? skinOf(user),
  }))
)

function selectSection(id: Section) {
  mobileNavOpen.value = false
  if (id === 'files') {
    if (can('files.manage')) emit('open-drive', '')
    return
  }
  active.value = id
  if (id === 'limits' && can('quota.manage')) {
    void loadUploadLimits().catch(cause => {
      error.value = cause instanceof Error ? cause.message : 'Не удалось загрузить настройки лимитов'
    })
  }
  if (id === 'roles' && !isCreatingRole.value && !selectedRole.value && visibleRoles.value.length) {
    const initial = visibleRoles.value.find(canEditRole) ?? visibleRoles.value[0]
    selectRole(initial)
  }
}

function quotaPercent(user: User): number {
  if (!user.quota || user.quota <= 0) return user.used > 0 ? 100 : 0
  return Math.min(100, Math.round((user.used / user.quota) * 100))
}

function quotaTone(user: User): string {
  const pct = quotaPercent(user)
  if (pct >= 98) return 'is-full'
  if (pct >= 80) return 'is-high'
  return ''
}

function lookSlots(user: User) {
  const look = user.effectiveLook ?? user.look
  return [
    { key: 'skin' as const, label: 'Скин', url: look?.skin ?? null, hint: 'Не задан', icon: UserRound, preview: site.t('Показать скин', 'Show skin') },
    { key: 'cape' as const, label: 'Плащ', url: look?.cape ?? null, hint: 'Не задан', icon: Shirt, preview: site.t('Показать плащ', 'Show cape') },
    { key: 'wings' as const, label: 'Элитры', url: look?.wings ?? null, hint: 'Не заданы', icon: Feather, preview: site.t('Показать элитры', 'Show elytra') },
  ]
}

function closeAppearanceTextures(look: PlayerLook | null) {
  look?.skin?.image.close()
  look?.cape?.image.close()
  look?.wings?.image.close()
}

function clearAppearancePreview() {
  appearanceRequest++
  closeAppearanceTextures(appearanceLook.value)
  appearanceLook.value = null
  appearancePreview.value = null
  appearanceError.value = ''
}

async function showAppearance(user: User, part: Part, title: string) {
  const dialog = appearanceDialog.value
  const saved = user.effectiveLook ?? user.look
  if (!dialog || dialog.open || !saved?.[part]) return

  const current = ++appearanceRequest
  appearancePreview.value = { player: user.name, part, title }
  dialog.showModal()
  const parts: Part[] = ['skin', part === 'wings' ? 'wings' : 'cape']
  const results = await Promise.allSettled(parts.map(async key => {
    const url = saved[key]
    return url ? { image: await lookImage(url), name: key } : null
  }))

  const look: PlayerLook = { skin: null, cape: null, wings: null, thin: saved.thin }
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') look[parts[index]!] = result.value
  })
  if (current !== appearanceRequest || !dialog.open || !look[part]) {
    closeAppearanceTextures(look)
    if (current === appearanceRequest && dialog.open) {
      appearanceError.value = site.t('Не удалось загрузить внешний вид игрока.', 'Could not load the player’s appearance.')
    }
    return
  }
  appearanceLook.value = look
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: init.body ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `Ошибка запроса (${response.status})`)
  return body as T
}

function jsonPost<T = { ok: true }>(path: string, payload: unknown) {
  return request<T>(path, { method: 'POST', body: JSON.stringify(payload) })
}

function syncRoleSelection(preferredId?: string) {
  if (isCreatingRole.value && !preferredId) return
  const targetId = preferredId ?? selectedRoleId.value
  const match = visibleRoles.value.find(role => role.id === targetId)
  if (match) {
    selectedRoleId.value = match.id
    isCreatingRole.value = false
    roleDraft.value = canEditRole(match) ? cloneRole(match) : null
    return
  }
  const fallback = visibleRoles.value.find(canEditRole) ?? visibleRoles.value[0] ?? null
  selectedRoleId.value = fallback?.id ?? ''
  isCreatingRole.value = false
  roleDraft.value = fallback && canEditRole(fallback) ? cloneRole(fallback) : null
}

async function loadAdmin(options: { quiet?: boolean; roleId?: string } = {}) {
  error.value = ''
  if (!options.quiet) loading.value = true
  try {
    me.value = await request<User>('/api/me')
    permissions.value = [...me.value.permissions]
    if (can('roles.view')) {
      const data = await request<AdminPayload>('/api/admin')
      roles.value = data.roles
      users.value = data.users
      allPermissions.value = data.permissions
      minecraftRoleIds.value = new Set(data.minecraftRoleIds)
      quotaDraft.value = Object.fromEntries(data.users.map(user => [user.id, quotaInput(user.quota)]))
      roleDraftIds.value = Object.fromEntries(data.users.map(user => [user.id, user.roleIds.filter(id => id !== 'owner')]))
      if (!selectedUserId.value || !users.value.some(user => user.id === selectedUserId.value)) {
        selectedUserId.value = users.value[0]?.id ?? ''
      }
      syncRoleSelection(options.roleId)
    }
    if (can('reports.view')) {
      const data = await request<{ reports: Report[] }>('/api/admin/reports')
      reports.value = data.reports
    }
    if (can('quota.manage')) {
      await loadUploadLimits()
    }
    if (sections.value.length && !sections.value.some(section => section.id === active.value)) {
      const next = nonFileSections.value[0]?.id ?? sections.value[0].id
      active.value = next
      if (next === 'files' && can('files.manage')) {
        emit('open-drive', '')
      }
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось загрузить данные администрирования'
  } finally {
    loading.value = false
  }
}

function openUserDrive(userId: string) {
  if (!can('files.manage')) return
  emit('open-drive', userId)
}

function newRole() {
  if (!canCreateRole.value) return
  confirmDeleteRoleId.value = ''
  error.value = ''
  isCreatingRole.value = true
  selectedRoleId.value = ''
  roleTab.value = 'basic'
  roleDraft.value = { id: '', name: '', color: DEFAULT_ROLE_COLOR, gradientStops: null, position: 1, allow: [], deny: [], system: false }
}

function selectRole(role: Role) {
  if (selectedRoleId.value === role.id && !isCreatingRole.value) return
  confirmDeleteRoleId.value = ''
  error.value = ''
  isCreatingRole.value = false
  selectedRoleId.value = role.id
  roleDraft.value = canEditRole(role) ? cloneRole(role) : null
}

function showMember(user: User) {
  userSearch.value = ''
  selectedUserId.value = user.id
  selectSection('users')
}

async function setRoleMember(user: User, assigned: boolean) {
  const role = selectedRole.value
  if (!role || busy.value || !canChangeRoleMember(role, user, assigned)) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const data = await jsonPost<{roleIds: string[]}>(`/api/admin/roles/${encodeURIComponent(role.id)}/members`, { userId: user.id, assigned })
    user.roleIds = data.roleIds
    const draft = new Set(roleDraftIds.value[user.id] ?? data.roleIds)
    if (data.roleIds.includes(role.id)) draft.add(role.id)
    else draft.delete(role.id)
    roleDraftIds.value[user.id] = [...draft]
    roleMemberToAdd.value = ''
    confirmRemoveMemberId.value = ''
    notice.value = assigned
      ? site.t(`Игроку ${user.name} назначена роль «${role.name}»`, `${user.name} was assigned ${role.name}`)
      : site.t(`У игрока ${user.name} снята роль «${role.name}»`, `${role.name} was removed from ${user.name}`)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : site.t('Не удалось изменить назначение роли', 'Could not change role membership')
  } finally {
    busy.value = false
  }
}

function roleEventAction(event: RoleEvent): string {
  const name = event.member?.name
  switch (event.operation) {
    case 'role.create': return site.t('Создал роль', 'Created the role')
    case 'role.settings': return site.t('Изменил настройки роли', 'Changed role settings')
    case 'role.permissions': return site.t('Изменил права сайта', 'Changed site permissions')
    case 'role.minecraft': return site.t('Изменил права Minecraft', 'Changed Minecraft permissions')
    case 'role.member.add': return name ? site.t(`Назначил роль игроку ${name}`, `Assigned the role to ${name}`) : site.t('Назначил роль игроку', 'Assigned the role to a player')
    case 'role.member.remove': return name ? site.t(`Снял роль у игрока ${name}`, `Removed the role from ${name}`) : site.t('Снял роль у игрока', 'Removed the role from a player')
    default: return site.t('Сохранил роль', 'Saved the role')
  }
}

function resetRoleDraft() {
  if (!roleDraft.value) return
  confirmDeleteRoleId.value = ''
  error.value = ''
  if (!roleDraft.value.id) {
    roleDraft.value = { id: '', name: '', color: DEFAULT_ROLE_COLOR, gradientStops: null, position: 1, allow: [], deny: [], system: false }
    return
  }
  const saved = roleById.value.get(roleDraft.value.id)
  if (saved && canEditRole(saved)) roleDraft.value = cloneRole(saved)
}

function cancelRoleEdit() {
  confirmDeleteRoleId.value = ''
  error.value = ''
  if (isCreatingRole.value) {
    isCreatingRole.value = false
    const fallback = visibleRoles.value.find(canEditRole) ?? visibleRoles.value[0] ?? null
    selectedRoleId.value = fallback?.id ?? ''
    roleDraft.value = fallback && canEditRole(fallback) ? cloneRole(fallback) : null
  } else {
    resetRoleDraft()
  }
}

function setRolePermissionState(permission: string, state: 'allow' | 'neutral' | 'deny') {
  if (!roleDraft.value || !canTogglePermission(permission)) return
  roleDraft.value.allow = roleDraft.value.allow.filter(value => value !== permission)
  roleDraft.value.deny = roleDraft.value.deny.filter(value => value !== permission)
  if (state === 'allow') roleDraft.value.allow.push(permission)
  if (state === 'deny') roleDraft.value.deny.push(permission)
}

function rolePermissionState(permission: string): 'allow' | 'neutral' | 'deny' {
  if (!roleDraft.value) return 'neutral'
  if (roleDraft.value.allow.includes(permission)) return 'allow'
  if (roleDraft.value.deny.includes(permission)) return 'deny'
  return 'neutral'
}

function permissionTitle(permission: string): string {
  return permissionLabels[permission] ?? permission
}

async function saveRole() {
  if (!roleDraft.value || busy.value) return
  const { id, name, gradientStops, position, allow, deny } = roleDraft.value
  const color = gradientStops?.[0]?.color ?? roleDraft.value.color
  const cleanName = name.trim()
  const numericPosition = Number(position)
  if (!cleanName) {
    error.value = 'Укажите название роли'
    return
  }
  if (!ROLE_COLOR_PATTERN.test(color)) {
    error.value = site.t('Укажите цвет в формате #RRGGBB', 'Enter a color in #RRGGBB format')
    return
  }
  if (gradientStops != null && !validRoleGradient(gradientStops)) {
    error.value = site.t('Проверьте цвета и позиции градиента', 'Check the gradient colors and positions')
    return
  }
  if (!Number.isSafeInteger(numericPosition) || numericPosition < 1) {
    error.value = 'Укажите целый приоритет не меньше 1'
    return
  }
  if (maxRolePosition.value !== undefined && numericPosition > maxRolePosition.value) {
    error.value = `Приоритет должен быть не выше ${maxRolePosition.value}`
    return
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await jsonPost<{ ok: true; id?: string }>('/api/admin/roles', {
      ...(id ? { id } : {}),
      name: cleanName,
      color,
      gradientStops: gradientStops ?? null,
      position: numericPosition,
      allow,
      deny,
    })
    const savedId = result.id || id
    isCreatingRole.value = false
    notice.value = id ? `Роль «${cleanName}» сохранена` : `Роль «${cleanName}» создана`
    await loadAdmin({ quiet: true, roleId: savedId })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось сохранить роль'
  } finally {
    busy.value = false
  }
}

async function deleteRole(role: Role) {
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await jsonPost(`/api/admin/roles/${encodeURIComponent(role.id)}/delete`, {})
    confirmDeleteRoleId.value = ''
    selectedRoleId.value = ''
    isCreatingRole.value = false
    roleDraft.value = null
    notice.value = `Роль «${role.name}» удалена`
    await loadAdmin({ quiet: true })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось удалить роль'
  } finally {
    busy.value = false
  }
}

async function saveUserRoles(user: User) {
  if (!canEditUserRoles(user)) return
  const ids = (roleDraftIds.value[user.id] ?? []).filter(id => id !== 'owner')
  const payload = user.isOwner ? [...new Set(ids)] : [...new Set([...ids, 'everyone'])]
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await jsonPost(`/api/admin/users/${encodeURIComponent(user.id)}`, { roleIds: payload })
    notice.value = `Роли игрока ${user.name} обновлены`
    await loadAdmin({ quiet: true })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось назначить роли'
  } finally {
    busy.value = false
  }
}

function bytesToMiBInput(bytes: number): string {
  const mib = bytes / (1024 ** 2)
  if (Number.isInteger(mib)) return String(mib)
  return mib.toFixed(6).replace(/\.?0+$/, '')
}

function parseMiBToBytes(raw: string, allowZero = false): number | null {
  const normalized = raw.trim().replace(',', '.')
  if (!normalized) return null
  const num = Number(normalized)
  if (!Number.isFinite(num)) return null
  const bytes = Math.round(num * (1024 ** 2))
  if (!Number.isSafeInteger(bytes)) return null
  if (allowZero ? bytes < 0 : bytes <= 0) return null
  return bytes
}

const sharedDrivePercent = computed(() => {
  const sd = sharedDrive.value
  if (!sd || sd.quota <= 0) return sd && sd.used > 0 ? 100 : 0
  return Math.min(100, Math.round((sd.used / sd.quota) * 100))
})

const sharedDriveTone = computed(() => {
  const pct = sharedDrivePercent.value
  if (pct >= 98) return 'is-full'
  if (pct >= 80) return 'is-high'
  return ''
})

const chatMediaLimitDirty = computed(() => {
  if (!uploadLimits.value) return false
  return chatMediaMaxDraft.value.trim() !== bytesToMiBInput(uploadLimits.value.chatMediaMaxBytes)
})

const diskFileLimitDirty = computed(() => {
  if (!uploadLimits.value) return false
  const saved = uploadLimits.value.diskFileMaxBytes === null ? '' : bytesToMiBInput(uploadLimits.value.diskFileMaxBytes)
  return diskFileMaxDraft.value.trim() !== saved
})

const sharedDriveQuotaDirty = computed(() => {
  if (!sharedDrive.value) return false
  return sharedDriveQuotaDraft.value.trim() !== bytesToMiBInput(sharedDrive.value.quota)
})

async function loadUploadLimits() {
  const data = await request<UploadLimitsPayload>('/api/admin/upload-limits')
  uploadLimits.value = data
  chatMediaMaxDraft.value = bytesToMiBInput(data.chatMediaMaxBytes)
  diskFileMaxDraft.value = data.diskFileMaxBytes === null ? '' : bytesToMiBInput(data.diskFileMaxBytes)
  if (data.sharedDrive) {
    sharedDrive.value = { quota: data.sharedDrive.quota, used: data.sharedDrive.used }
    sharedDriveQuotaDraft.value = bytesToMiBInput(data.sharedDrive.quota)
  }
}

async function saveChatMediaLimit() {
  if (!can('quota.manage') || !uploadLimits.value) return
  const parsed = parseMiBToBytes(chatMediaMaxDraft.value, false)
  if (parsed === null || parsed > uploadLimits.value.chatMediaInputMaxBytes) {
    error.value = `Укажите лимит в МиБ больше 0 и не выше ${formatBytes(uploadLimits.value.chatMediaInputMaxBytes)}`
    return
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const updated = await jsonPost<UploadLimitsPayload>('/api/admin/upload-limits', { chatMediaMaxBytes: parsed })
    uploadLimits.value = { ...uploadLimits.value, ...updated }
    chatMediaMaxDraft.value = bytesToMiBInput(updated.chatMediaMaxBytes)
    notice.value = `Лимит вложения чата обновлен: ${formatBytes(updated.chatMediaMaxBytes)}`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось сохранить лимит вложений чата'
  } finally {
    busy.value = false
  }
}

async function saveDiskFileLimit(overrideNull = false) {
  if (!can('quota.manage') || !uploadLimits.value) return
  const raw = overrideNull ? '' : diskFileMaxDraft.value.trim()
  let parsed: number | null = null
  if (raw !== '') {
    parsed = parseMiBToBytes(raw, false)
    if (parsed === null || parsed > uploadLimits.value.maxRequestBodyBytes) {
      error.value = `Укажите лимит файла в МиБ (до ${formatBytes(uploadLimits.value.maxRequestBodyBytes)}) или оставьте поле пустым`
      return
    }
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const updated = await jsonPost<UploadLimitsPayload>('/api/admin/upload-limits', { diskFileMaxBytes: parsed })
    uploadLimits.value = { ...uploadLimits.value, ...updated }
    diskFileMaxDraft.value = updated.diskFileMaxBytes === null ? '' : bytesToMiBInput(updated.diskFileMaxBytes)
    notice.value = updated.diskFileMaxBytes === null
      ? 'Отдельный лимит файла диска снят'
      : `Лимит файла диска обновлен: ${formatBytes(updated.diskFileMaxBytes)}`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось сохранить лимит файла диска'
  } finally {
    busy.value = false
  }
}

async function saveSharedDriveQuota() {
  if (!can('quota.manage') || !sharedDrive.value) return
  const parsed = parseMiBToBytes(sharedDriveQuotaDraft.value, true)
  if (parsed === null) {
    error.value = 'Укажите квоту общего диска в МиБ, не меньше нуля'
    return
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const updated = await jsonPost<{ quota: number; used: number }>('/api/shared-drive/quota', { quota: parsed })
    sharedDrive.value = { quota: updated.quota, used: updated.used }
    sharedDriveQuotaDraft.value = bytesToMiBInput(updated.quota)
    notice.value = `Квота общего диска обновлена: ${formatBytes(updated.quota)}`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось изменить квоту общего диска'
  } finally {
    busy.value = false
  }
}

function quotaInput(bytes: number, unit?: PlayerQuotaUnit) {
  return playerQuotaDraft(bytes, unit, site.locale === 'ru' ? ',' : '.')
}

function setQuotaUnit(user: User, unit: PlayerQuotaUnit) {
  const draft = quotaDraft.value[user.id]
  const bytes = playerQuotaBytes(draft)
  quotaDraft.value[user.id] = bytes === null ? { value: draft.value, unit } : quotaInput(bytes, unit)
}

async function saveQuota(user: User) {
  if (!canEditUserQuota(user)) return
  const quota = playerQuotaBytes(quotaDraft.value[user.id])
  if (quota === null) {
    error.value = site.t('Укажите допустимую квоту, не меньше нуля', 'Enter a valid quota of zero or more')
    return
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await jsonPost(`/api/admin/users/${encodeURIComponent(user.id)}`, { quota })
    notice.value = `Квота игрока ${user.name} обновлена`
    await loadAdmin({ quiet: true })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось изменить квоту'
  } finally {
    busy.value = false
  }
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return `0 ${site.t('Б', 'B')}`
  if (bytes < 1024) return `${bytes} ${site.t('Б', 'B')}`
  const units = site.locale === 'en' ? ['KiB', 'MiB', 'GiB', 'TiB'] : ['КиБ', 'МиБ', 'ГиБ', 'ТиБ']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index++
  }
  return `${value.toLocaleString(intlLocale(site.locale), { maximumFractionDigits: 1 })} ${units[index]}`
}

function formatDate(value: string) {
  return formatLocaleDate(value, site.locale, { dateStyle: 'medium', timeStyle: 'short' })
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && mobileNavOpen.value) {
    mobileNavOpen.value = false
  }
}

watch(active, () => {
  error.value = ''
  notice.value = ''
  confirmDeleteRoleId.value = ''
})

watch([active, roleTab, selectedRoleId], () => {
  roleMemberToAdd.value = ''
  confirmRemoveMemberId.value = ''
})

watch([active, roleTab, selectedRole], async ([section, tab, role], _, onCleanup) => {
  roleHistory.value = []
  historyLoading.value = false
  historyError.value = ''
  if (section !== 'roles' || tab !== 'history' || !role) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  historyLoading.value = true
  try {
    const data = await request<{ events: RoleEvent[] }>(`/api/admin/roles/${encodeURIComponent(role.id)}/history`, { signal: controller.signal })
    if (!controller.signal.aborted) roleHistory.value = data.events
  } catch (cause) {
    if (!controller.signal.aborted) historyError.value = cause instanceof Error ? cause.message : 'Не удалось загрузить историю'
  } finally {
    if (!controller.signal.aborted) historyLoading.value = false
  }
})

onMounted(() => {
  document.addEventListener('keydown', onKeydown)
  void loadAdmin()
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  clearAppearancePreview()
})
</script>

<template>
  <section class="admin" :aria-label="site.t('Панель администрирования', 'Admin panel')">
    <div v-if="loading" class="admin-state" role="status">{{ site.t('Загрузка данных', 'Loading data') }}</div>
    <template v-else-if="me">
      <div v-if="!sections.length" class="admin-empty">{{ site.t('Для учетной записи нет доступных разделов', 'No sections available for this account') }}</div>
      <div v-else class="adm-shell">
        <div class="adm-mobile-bar">
          <div class="adm-mobile-current">
            <component :is="currentSection.icon" v-if="currentSection" :size="16" aria-hidden="true" />
            <span>{{ currentSection?.label }}</span>
          </div>
          <button
            type="button"
            class="admin-icon-button"
            :aria-label="site.t('Открыть меню разделов', 'Open sections menu')"
            @click="mobileNavOpen = true"
          >
            <Menu :size="18" />
          </button>
        </div>

        <div v-if="mobileNavOpen" class="adm-backdrop" @click="mobileNavOpen = false"></div>

        <aside class="adm-rail" :class="{ 'is-open': mobileNavOpen }" :aria-label="site.t('Разделы', 'Sections')">
          <div class="adm-rail-brand">
            <strong>{{ site.t('Разделы', 'Sections') }}</strong>
            <button
              type="button"
              class="admin-icon-button adm-rail-close"
              :aria-label="site.t('Закрыть меню', 'Close menu')"
              @click="mobileNavOpen = false"
            >
              <X :size="16" />
            </button>
          </div>

          <nav class="adm-nav">
            <div v-for="group in navGroups" :key="group.label" class="adm-nav-group">
              <div class="adm-nav-label">{{ group.label }}</div>
              <button
                v-for="item in group.items"
                :key="item.id"
                type="button"
                class="adm-nav-item"
                :class="{ active: active === item.id }"
                :aria-current="active === item.id ? 'page' : undefined"
                @click="selectSection(item.id)"
              >
                <component :is="item.icon" :size="16" aria-hidden="true" />
                <span>{{ item.label }}</span>
                <span v-if="item.count !== undefined" class="adm-nav-count">{{ item.count }}</span>
              </button>
            </div>
          </nav>

          <div class="adm-rail-foot">
            <AdminSkinFace :name="me.name" :avatar-url="me.avatarUrl" :skin-url="skinOf(me)" :size="28" />
            <div>
              <strong>{{ me.name }}</strong>
              <span>{{ meRoleLabel }}</span>
            </div>
          </div>
        </aside>

        <div class="adm-workspace">
          <div v-if="error" class="admin-alert" role="alert">
            <span>{{ error }}</span>
            <button type="button" class="admin-icon-button" :aria-label="site.t('Скрыть ошибку', 'Dismiss error')" @click="error = ''">
              <X :size="14" />
            </button>
          </div>
          <div v-if="notice" class="admin-notice" role="status">
            <span>{{ notice }}</span>
            <button type="button" class="admin-icon-button" :aria-label="site.t('Скрыть уведомление', 'Dismiss notice')" @click="notice = ''">
              <X :size="14" />
            </button>
          </div>

          <Servers v-if="active === 'servers'" />
          <Metrics v-else-if="active === 'metrics'" />
          <OutboundProxyAdmin v-else-if="active === 'proxy' && me.isOwner" />
          <section v-else-if="active === 'users'" class="admin-panel" aria-labelledby="admin-users-title">
            <div class="admin-heading">
              <h2 id="admin-users-title">{{ site.t('Игроки', 'Players') }}</h2>
              <span v-if="currentPlayerTab === 'list'" class="admin-count">{{ site.t(`${visibleUsers.length} из ${users.length}`, `${visibleUsers.length} of ${users.length}`) }}</span>
            </div>
            <div v-if="playerTabs.length > 1" class="adm-role-tabs" role="group" :aria-label="site.t('Разделы игроков', 'Player sections')">
              <button v-for="tab in playerTabs" :key="tab.id" class="admin-button admin-button-quiet" type="button"
                :aria-pressed="currentPlayerTab === tab.id" @click="playerTab = tab.id">
                <component :is="tab.icon" :size="14" aria-hidden="true" />
                {{ tab.label }}
                <span v-if="tab.id === 'reports' && reports.length" class="admin-count">{{ reports.length }}</span>
              </button>
            </div>
            <Moderation v-if="currentPlayerTab === 'moderation'" :owner="me.isOwner" :players="moderationPlayers" />
            <div v-else-if="currentPlayerTab === 'reports' && !reports.length" class="admin-empty">{{ site.t('Обращений нет', 'No reports') }}</div>
            <div v-else-if="currentPlayerTab === 'reports'" class="admin-report-list">
              <article v-for="report in reports" :key="report.id" class="admin-report-card">
                <div class="admin-report-head">
                  <strong>{{ report.ownerName }}</strong>
                  <time :datetime="report.createdAt">{{ formatDate(report.createdAt) }}</time>
                </div>
                <p>{{ report.text }}</p>
              </article>
            </div>

            <div v-else-if="currentPlayerTab === 'list'" class="adm-split">
              <div class="adm-list-pane">
                <label class="adm-search-field">
                  <Search :size="15" aria-hidden="true" />
                  <input v-model="userSearch" type="search" :placeholder="site.t('Имя или почта', 'Name or email')" :aria-label="site.t('Поиск игрока', 'Search player')">
                  <button
                    v-if="userSearch"
                    type="button"
                    class="adm-picker-clear"
                    :aria-label="site.t('Очистить поиск', 'Clear search')"
                    @click="userSearch = ''"
                  >
                    <X :size="14" />
                  </button>
                </label>

                <div v-if="!visibleUsers.length" class="admin-empty">{{ site.t('Не найдено', 'Not found') }}</div>
                <div v-else class="adm-list-scroll" role="listbox" :aria-label="site.t('Список игроков', 'Player list')">
                  <button
                    v-for="user in visibleUsers"
                    :key="user.id"
                    type="button"
                    role="option"
                    class="adm-entity-row"
                    :class="{ active: selectedUser?.id === user.id }"
                    :aria-selected="selectedUser?.id === user.id"
                    @click="selectedUserId = user.id"
                  >
                    <div class="adm-entity-copy">
                      <strong>
                        <PlayerIdentity :name="user.name" :minecraft-name="user.minecraftName" :style="user.chatNameStyle"
                          :name-colors="user.nameColors" :avatar-url="user.avatarUrl" :skin-url="skinOf(user)" compact />
                        <span v-if="user.isOwner" class="adm-chip accent">{{ site.t('Владелец', 'Owner') }}</span>
                        <span v-else-if="user.id === me.id" class="adm-chip">{{ site.t('Вы', 'You') }}</span>
                      </strong>
                      <small>{{ formatBytes(user.used) }}</small>
                    </div>
                    <span v-if="userRoleDots(user).length" class="adm-entity-dots" aria-hidden="true">
                      <span
                        v-for="role in userRoleDots(user)"
                        :key="role.id"
                        class="admin-role-dot"
                        :title="role.name"
                        :style="roleColorStyle(role)"
                      ></span>
                    </span>
                  </button>
                </div>
              </div>

              <article v-if="selectedUser" class="adm-detail-card">
                <div class="adm-detail-head">
                  <div class="adm-detail-title">
                    <AdminSkinFace :name="selectedUser.name" :avatar-url="selectedUser.avatarUrl" :skin-url="skinOf(selectedUser)" :size="44" />
                    <div>
                      <h3>
                        {{ selectedUser.name }}
                        <span class="adm-user-badges">
                          <span v-if="selectedUser.isOwner" class="adm-chip accent">{{ site.t('Владелец', 'Owner') }}</span>
                          <span v-if="selectedUser.id === me.id" class="adm-chip">{{ site.t('Вы', 'You') }}</span>
                          <span v-if="selectedUser.linked" class="adm-chip">Minecraft</span>
                        </span>
                      </h3>
                      <p v-if="selectedUser.email">{{ selectedUser.email }}</p>
                    </div>
                  </div>
                  <button
                    v-if="can('files.manage')"
                    type="button"
                    class="admin-button admin-button-quiet admin-button-small"
                    @click="openUserDrive(selectedUser.id)"
                  >
                    <HardDrive :size="14" aria-hidden="true" />
                    {{ site.t('Диск игрока', 'Player Drive') }}
                  </button>
                </div>

                <div v-if="userLockReason(selectedUser)" class="adm-lock-banner">
                  <Lock :size="14" aria-hidden="true" />
                  <span>{{ userLockReason(selectedUser) }}</span>
                </div>

                <div class="adm-section-block">
                  <div class="adm-section-head">
                    <h4>Внешний вид</h4>
                    <span class="admin-muted">{{ (selectedUser.effectiveLook ?? selectedUser.look)?.thin ? 'Тонкие руки' : 'Обычные руки' }}</span>
                  </div>
                  <div class="adm-look-grid">
                    <div v-for="slot in lookSlots(selectedUser)" :key="slot.key" class="adm-look-card">
                      <div class="adm-look-thumb">
                        <AdminSkinFace
                          v-if="slot.key === 'skin' && slot.url"
                          :name="selectedUser.name"
                          :skin-url="slot.url"
                          :size="34"
                        />
                        <img v-else-if="slot.url" :src="slot.url" :alt="slot.label" loading="lazy">
                        <component :is="slot.icon" v-else :size="16" aria-hidden="true" />
                      </div>
                      <div class="adm-look-copy">
                        <strong>{{ slot.label }}</strong>
                        <button v-if="slot.url" type="button" @click="showAppearance(selectedUser, slot.key, slot.label)">
                          {{ slot.preview }}
                        </button>
                        <span v-else>{{ slot.hint }}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="adm-section-block">
                  <div class="adm-section-head">
                    <h4>Роли</h4>
                    <div v-if="canEditUserRoles(selectedUser)" class="adm-inline-confirm">
                      <button
                        v-if="rolesDirty(selectedUser)"
                        type="button"
                        class="admin-button admin-button-small admin-button-quiet"
                        :disabled="busy"
                        @click="resetUserRoles(selectedUser)"
                      >
                        Сбросить
                      </button>
                      <button
                        type="button"
                        class="admin-button admin-button-small"
                        :disabled="busy || !rolesDirty(selectedUser)"
                        @click="saveUserRoles(selectedUser)"
                      >
                        Сохранить
                      </button>
                    </div>
                  </div>

                  <div v-if="!visibleRoles.length" class="admin-muted">Нет доступных ролей</div>
                  <div v-else class="adm-role-check-grid">
                    <label
                      v-for="role in visibleRoles"
                      :key="role.id"
                      class="adm-role-check-item"
                      :class="{
                        'is-checked': roleOptionState(selectedUser, role).checked,
                        'is-locked': roleOptionState(selectedUser, role).disabled,
                      }"
                    >
                      <input
                        type="checkbox"
                        :checked="roleOptionState(selectedUser, role).checked"
                        :disabled="roleOptionState(selectedUser, role).disabled || busy"
                        @change="toggleUserRole(selectedUser, role, ($event.target as HTMLInputElement).checked)"
                      >
                      <span class="admin-role-dot" :style="roleColorStyle(role)"></span>
                      <span>{{ role.name }}</span>
                      <span v-if="roleOptionState(selectedUser, role).reason" class="adm-role-lock-tag">
                        {{ roleOptionState(selectedUser, role).reason }}
                      </span>
                    </label>
                  </div>
                </div>

                <div class="adm-section-block">
                  <div class="adm-section-head">
                    <h4>Квота хранилища</h4>
                    <span class="adm-mono admin-muted">{{ quotaPercent(selectedUser) }}%</span>
                  </div>
                  <div class="adm-quota-stats">
                    <span>Занято <strong>{{ formatBytes(selectedUser.used) }}</strong></span>
                    <span>Лимит <strong>{{ formatBytes(selectedUser.quota) }}</strong></span>
                  </div>
                  <div class="adm-quota-bar" :class="quotaTone(selectedUser)">
                    <span :style="{ width: quotaPercent(selectedUser) + '%' }"></span>
                  </div>
                  <template v-if="canEditUserQuota(selectedUser)">
                    <div class="adm-quota-controls">
                      <div class="adm-quota-input adm-player-quota-input">
                        <input
                          :id="`quota-${selectedUser.id}`"
                          v-model="quotaDraft[selectedUser.id].value"
                          type="text"
                          inputmode="decimal"
                          maxlength="64"
                          :aria-label="site.t('Размер квоты', 'Quota size')"
                          :aria-invalid="selectedQuota === null"
                          :aria-describedby="selectedQuota === null ? `quota-error-${selectedUser.id}` : undefined"
                        >
                        <select :value="quotaDraft[selectedUser.id].unit"
                          :aria-label="site.t('Единица квоты', 'Quota unit')"
                          @change="setQuotaUnit(selectedUser, ($event.target as HTMLSelectElement).value as PlayerQuotaUnit)">
                          <option v-for="unit in playerQuotaUnits" :key="unit.id" :value="unit.id">
                            {{ site.t(unit.ru, unit.id) }}
                          </option>
                        </select>
                      </div>
                      <button
                        type="button"
                        class="admin-button admin-button-small"
                        :disabled="busy || selectedQuota === null || selectedQuota === selectedUser.quota"
                        @click="saveQuota(selectedUser)"
                      >
                        Обновить
                      </button>
                    </div>
                    <p v-if="selectedQuota === null" :id="`quota-error-${selectedUser.id}`" class="admin-hint">
                      {{ site.t('Укажите допустимое число от нуля.', 'Enter a valid number of zero or more.') }}
                    </p>
                    <div class="adm-preset-row">
                      <button
                        v-for="preset in quotaPresets"
                        :key="preset"
                        type="button"
                        class="adm-preset-btn"
                        @click="quotaDraft[selectedUser.id] = quotaInput(preset)"
                      >
                        {{ formatBytes(preset) }}
                      </button>
                    </div>
                  </template>
                  <p v-else class="admin-hint">
                    {{ selectedUser.isOwner ? 'Квоту владельца нельзя менять здесь' : 'Недостаточно прав для изменения квоты' }}
                  </p>
                </div>
              </article>
              <div v-else class="admin-empty">Выберите игрока</div>
            </div>
          </section>

          <section v-else-if="active === 'roles'" class="admin-panel" aria-labelledby="admin-roles-title">
            <div class="admin-heading">
              <h2 id="admin-roles-title">{{ site.t('Роли и права', 'Roles and permissions') }}</h2>
              <button
                v-if="can('roles.manage')"
                type="button"
                class="admin-button admin-button-small"
                :disabled="!canCreateRole || busy"
                :title="!canCreateRole ? site.t('Нельзя создать роль ниже вашего приоритета', 'Cannot create a role below your priority') : undefined"
                @click="newRole"
              >
                {{ site.t('Создать роль', 'Create role') }}
              </button>
            </div>

            <div class="adm-split">
              <div class="adm-list-pane">
                <label class="adm-search-field">
                  <Search :size="15" aria-hidden="true" />
                  <input v-model="roleSearch" type="search" aria-label="Поиск ролей" placeholder="Поиск ролей">
                </label>
                <div v-if="!filteredRoles.length" class="admin-empty">Роли не найдены</div>
                <div v-else class="adm-list-scroll" role="listbox" aria-label="Список ролей">
                  <button
                    v-for="role in filteredRoles"
                    :key="role.id"
                    type="button"
                    role="option"
                    class="adm-entity-row"
                    :class="{ active: !isCreatingRole && selectedRoleId === role.id }"
                    :aria-selected="!isCreatingRole && selectedRoleId === role.id"
                    @click="selectRole(role)"
                  >
                    <span class="admin-role-dot admin-role-dot-large" :style="roleColorStyle(role)"></span>
                    <div class="adm-entity-copy">
                      <strong>
                        {{ role.name }}
                        <span v-if="role.system" class="adm-chip">Системная</span>
                      </strong>
                      <small>{{ site.t(`Приоритет ${role.position}`, `Priority ${role.position}`) }}</small>
                      <small class="adm-role-list-counts">
                        {{ site.t(`Права сайта: ${role.allow.length} разрешено, ${role.deny.length} запрещено`,
                          `Site permissions: ${role.allow.length} allowed, ${role.deny.length} denied`) }}
                      </small>
                    </div>
                    <Lock v-if="!canEditRole(role)" :size="14" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <form v-if="displayRole" class="admin-role-editor" novalidate @submit.prevent="saveRole">
                <div class="admin-editor-head">
                  <div class="adm-role-head-title">
                    <span class="admin-role-dot admin-role-dot-large" :style="roleColorStyle(displayRole)"></span>
                    <h3>{{ displayRole.id ? displayRole.name || 'Изменить роль' : 'Новая роль' }}</h3>
                  </div>
                  <button
                    v-if="isCreatingRole"
                    type="button"
                    class="admin-icon-button"
                    aria-label="Закрыть форму создания"
                    @click="cancelRoleEdit"
                  >
                    <X :size="16" />
                  </button>
                </div>

                <div class="adm-role-tabs" role="group" aria-label="Разделы роли">
                  <button v-for="tab in roleTabs" :key="tab.id" type="button" class="admin-button admin-button-quiet"
                    :aria-pressed="roleTab === tab.id" :disabled="isCreatingRole && !['basic', 'permissions'].includes(tab.id)"
                    @click="roleTab = tab.id">{{ tab.label }}</button>
                </div>

                <div v-if="selectedRole && !roleDraft && roleTab !== 'minecraft'" class="adm-lock-banner">
                  <Lock :size="14" aria-hidden="true" />
                  <span>{{ roleLockReason(selectedRole) }}</span>
                </div>

                <template v-if="roleTab === 'basic' && roleDraft">
                <label class="admin-field">
                  Название
                  <input v-model="roleDraft.name" required maxlength="48" placeholder="Модератор">
                </label>

                <div class="admin-field-grid">
                  <label class="admin-field">
                    {{ site.t('Оформление ника', 'Name style') }}
                    <select :value="roleDraft.gradientStops ? 'gradient' : 'solid'" :disabled="busy"
                      @change="setRoleGradient(($event.target as HTMLSelectElement).value === 'gradient')">
                      <option value="solid">{{ site.t('Сплошной цвет', 'Solid color') }}</option>
                      <option value="gradient">{{ site.t('Градиент', 'Gradient') }}</option>
                    </select>
                  </label>
                  <label class="admin-field">
                    Приоритет
                    <input
                      v-model.number="roleDraft.position"
                      type="number"
                      min="1"
                      :max="maxRolePosition"
                      step="1"
                      required
                    >
                  </label>
                </div>
                <RoleGradientEditor v-if="roleDraft.gradientStops" :key="roleDraft.id"
                  v-model="roleDraft.gradientStops" :disabled="busy" />
                <label v-else class="admin-field">
                  {{ site.t('Цвет', 'Color') }}
                  <input v-model="roleDraft.color" type="color" :disabled="busy">
                </label>
                </template>
                <dl v-else-if="roleTab === 'basic'" class="adm-role-overview">
                  <div><dt>Тип роли</dt><dd>{{ displayRole.system ? 'Системная' : 'Пользовательская' }}</dd></div>
                  <div><dt>Приоритет</dt><dd>{{ displayRole.position }}</dd></div>
                </dl>

                <template v-else-if="roleTab === 'permissions'">
                <label class="adm-search-field">
                  <Search :size="15" aria-hidden="true" />
                  <input v-model="permissionSearch" type="search" aria-label="Поиск прав" placeholder="Поиск прав">
                </label>
                <p v-if="!filteredPermissions.length" class="admin-empty">Права не найдены</p>
                <div v-for="group in filteredPermissions" :key="group.title" class="admin-permission-group">
                  <h4>{{ group.title }}</h4>
                  <div
                    v-for="permission in group.items"
                    :key="permission"
                    class="admin-permission-row"
                    :class="{ 'is-disabled': !canTogglePermission(permission) }"
                  >
                    <div class="adm-perm-copy">
                      <span>{{ permissionTitle(permission) }}</span>
                      <code>{{ permission }}</code>
                    </div>
                    <div v-if="roleDraft" class="adm-tristate" role="group" :aria-label="permissionTitle(permission)">
                      <button
                        type="button"
                        :disabled="!canTogglePermission(permission) || busy"
                        :aria-pressed="rolePermissionState(permission) === 'allow'"
                        :class="{ 'is-allow': rolePermissionState(permission) === 'allow' }"
                        @click="setRolePermissionState(permission, 'allow')"
                      >
                        Разрешить
                      </button>
                      <button
                        type="button"
                        :disabled="!canTogglePermission(permission) || busy"
                        :aria-pressed="rolePermissionState(permission) === 'neutral'"
                        :class="{ 'is-neutral': rolePermissionState(permission) === 'neutral' }"
                        @click="setRolePermissionState(permission, 'neutral')"
                      >
                        Не задано
                      </button>
                      <button
                        type="button"
                        :disabled="!canTogglePermission(permission) || busy"
                        :aria-pressed="rolePermissionState(permission) === 'deny'"
                        :class="{ 'is-deny': rolePermissionState(permission) === 'deny' }"
                        @click="setRolePermissionState(permission, 'deny')"
                      >
                        Запретить
                      </button>
                    </div>
                    <span v-else class="adm-chip" :class="{ accent: displayRole.allow.includes(permission), danger: displayRole.deny.includes(permission) }">
                      {{ displayRole.allow.includes(permission) ? 'Разрешено' : displayRole.deny.includes(permission) ? 'Запрещено' : 'Не задано' }}
                    </span>
                  </div>
                </div>
                </template>
                <MinecraftRolePermissions v-else-if="roleTab === 'minecraft' && selectedRole" :key="selectedRole.id"
                  :role-id="selectedRole.id" :editable="canEditMinecraft(selectedRole)" @changed="updateMinecraftRole"/>
                <div v-else-if="roleTab === 'members'" class="adm-role-list">
                  <form v-if="roleMemberOptions.length" class="adm-role-member-entry" @submit.prevent="pickedRoleMember && setRoleMember(pickedRoleMember, true)">
                    <label class="admin-field" for="role-member-add">
                      {{ site.t('Добавить участника', 'Add a member') }}
                      <EntityPicker id="role-member-add" :key="selectedRoleId" v-model="roleMemberToAdd"
                        :options="roleMemberOptions" :placeholder="site.t('Найти игрока', 'Find a player')" :disabled="busy" />
                    </label>
                    <button class="admin-button" type="submit" :disabled="busy || !pickedRoleMember">
                      <Plus :size="15" aria-hidden="true" /> {{ site.t('Назначить роль', 'Assign role') }}
                    </button>
                  </form>
                  <p v-else-if="selectedRole && canManageRoleMembers(selectedRole)" class="admin-hint">
                    {{ site.t('Нет игроков, которым можно назначить эту роль.', 'No eligible players left to assign this role to.') }}
                  </p>
                  <p v-if="!roleMembers.length" class="admin-empty">{{ site.t('Роль пока никому не назначена', 'This role has no members') }}</p>
                  <div v-for="user in roleMembers" :key="user.id" class="adm-role-member-entry">
                    <button type="button" class="adm-entity-row" @click="showMember(user)">
                      <AdminSkinFace :name="user.name" :avatar-url="user.avatarUrl" :skin-url="skinOf(user)" :size="28" />
                      <strong>{{ user.name }}</strong>
                    </button>
                    <template v-if="selectedRole && canChangeRoleMember(selectedRole, user, false)">
                      <div v-if="confirmRemoveMemberId === user.id" class="adm-inline-confirm">
                        <button type="button" class="admin-button admin-button-small admin-button-danger" :disabled="busy" @click="setRoleMember(user, false)">
                          {{ site.t('Снять роль', 'Remove role') }}
                        </button>
                        <button type="button" class="admin-button admin-button-small" :disabled="busy" @click="confirmRemoveMemberId = ''">
                          {{ site.t('Отмена', 'Cancel') }}
                        </button>
                      </div>
                      <button v-else type="button" class="admin-icon-button" :disabled="busy"
                        :aria-label="site.t(`Снять роль у игрока ${user.name}`, `Remove role from ${user.name}`)"
                        :title="site.t('Снять роль', 'Remove role')" @click="confirmRemoveMemberId = user.id">
                        <X :size="16" aria-hidden="true" />
                      </button>
                    </template>
                  </div>
                </div>
                <div v-else class="adm-role-list" aria-live="polite">
                  <p v-if="historyLoading" class="admin-empty">Загрузка истории</p>
                  <p v-else-if="historyError" class="admin-alert" role="alert">{{ historyError }}</p>
                  <p v-else-if="!roleHistory.length" class="admin-empty">Изменений роли пока нет</p>
                  <div v-for="event in roleHistory" :key="event.id" class="adm-role-log-row">
                    <span><strong>{{ event.actorName ?? site.t('Удаленный аккаунт', 'Deleted account') }}</strong> · {{ roleEventAction(event) }}</span>
                    <time :datetime="event.createdAt">{{ formatDate(event.createdAt) }}</time>
                  </div>
                </div>

                <div v-if="roleTab === 'basic'" class="adm-role-preview">
                  <span>{{ site.t('В чате', 'In chat') }}</span>
                  <div class="adm-role-preview-sample" role="img" aria-label="PlayerOne @playerone">
                    <strong aria-hidden="true"><span v-for="(glyph, index) in rolePreview.name" :key="index" :style="{ color: glyph.color }">{{ glyph.character }}</span></strong>
                    <span aria-hidden="true"><span v-for="(glyph, index) in rolePreview.handle" :key="index" :style="{ color: glyph.color }">{{ glyph.character }}</span></span>
                  </div>
                </div>

                <div v-if="roleDraft && roleTab !== 'minecraft'" class="admin-editor-actions adm-role-actions">
                  <p class="admin-muted adm-role-summary">
                    {{ roleDraft.allow.length }} разрешено, {{ roleDraft.deny.length }} запрещено
                  </p>
                  <template v-if="roleDraft.id">
                    <div v-if="confirmDeleteRoleId === roleDraft.id" class="adm-inline-confirm">
                      <button
                        type="button"
                        class="admin-button admin-button-small admin-button-danger"
                        :disabled="busy"
                        @click="deleteRole(roleById.get(roleDraft.id) ?? roleDraft)"
                      >
                        Подтвердить
                      </button>
                      <button
                        type="button"
                        class="admin-button admin-button-small admin-button-quiet"
                        :disabled="busy"
                        @click="confirmDeleteRoleId = ''"
                      >
                        Отмена
                      </button>
                    </div>
                    <button
                      v-else
                      type="button"
                      class="admin-button admin-button-small admin-button-danger"
                      :disabled="busy"
                      @click="confirmDeleteRoleId = roleDraft.id"
                    >
                      <Trash2 :size="14" aria-hidden="true" />
                      Удалить
                    </button>
                  </template>
                  <button
                    type="button"
                    class="admin-button admin-button-small admin-button-quiet"
                    :disabled="busy || (!isCreatingRole && !roleDraftDirty)"
                    @click="cancelRoleEdit"
                  >
                    {{ isCreatingRole ? 'Отмена' : 'Сбросить' }}
                  </button>
                  <button
                    type="submit"
                    class="admin-button admin-button-small"
                    :disabled="busy || (!!roleDraft.id && !roleDraftDirty)"
                  >
                    Сохранить
                  </button>
                </div>
              </form>

              <div v-else class="admin-empty">
                {{ canCreateRole ? 'Выберите роль или создайте новую' : 'Роли не найдены' }}
              </div>
            </div>
          </section>

          <section v-else-if="active === 'limits'" class="admin-panel" aria-labelledby="admin-limits-title">
            <div class="admin-heading">
              <h2 id="admin-limits-title">{{ site.t('Лимиты', 'Limits') }}</h2>
            </div>

            <div v-if="!uploadLimits" class="admin-empty">{{ site.t('Загрузка настроек лимитов', 'Loading limit settings') }}</div>
            <article v-else class="adm-detail-card">
              <div class="adm-section-block" style="padding-top: 0; border-top: 0;">
                <div class="adm-section-head">
                  <h4>Вложение медиа в чате</h4>
                  <span class="adm-mono admin-muted">{{ formatBytes(uploadLimits.chatMediaMaxBytes) }}</span>
                </div>
                <div class="adm-quota-controls">
                  <label class="adm-quota-input">
                    <span class="admin-sr-only">Максимум вложения чата в МиБ</span>
                    <input
                      id="limit-chat-media"
                      v-model="chatMediaMaxDraft"
                      type="text"
                      inputmode="decimal"
                      placeholder="20"
                    >
                    <span>МиБ</span>
                  </label>
                  <button
                    type="button"
                    class="admin-button admin-button-small"
                    :disabled="busy || !chatMediaLimitDirty"
                    @click="saveChatMediaLimit"
                  >
                    Сохранить
                  </button>
                </div>
                <div class="adm-preset-row">
                  <button
                    v-for="preset in chatMediaPresets"
                    :key="preset.label"
                    type="button"
                    class="adm-preset-btn"
                    @click="chatMediaMaxDraft = preset.mib"
                  >
                    {{ preset.label }}
                  </button>
                </div>
                <p class="admin-hint">
                  По умолчанию 20 МиБ, максимум {{ formatBytes(uploadLimits.chatMediaInputMaxBytes) }}. Лимит действует в веб-чате и Minecraft. Загруженные изображения сжимаются до {{ formatBytes(uploadLimits.chatMediaOutputMaxBytes) }}.
                </p>
              </div>

              <div class="adm-section-block">
                <div class="adm-section-head">
                  <h4>Один файл на диске</h4>
                  <span class="adm-mono admin-muted">
                    {{ uploadLimits.diskFileMaxBytes === null ? 'Без отдельного лимита' : formatBytes(uploadLimits.diskFileMaxBytes) }}
                  </span>
                </div>
                <div class="adm-quota-controls">
                  <label class="adm-quota-input">
                    <span class="admin-sr-only">Максимум одного файла на диске в МиБ</span>
                    <input
                      id="limit-disk-file"
                      v-model="diskFileMaxDraft"
                      type="text"
                      inputmode="decimal"
                      placeholder="Без лимита"
                    >
                    <span>МиБ</span>
                  </label>
                  <button
                    type="button"
                    class="admin-button admin-button-small"
                    :disabled="busy || !diskFileLimitDirty"
                    @click="saveDiskFileLimit(false)"
                  >
                    Сохранить
                  </button>
                  <button
                    v-if="uploadLimits.diskFileMaxBytes !== null"
                    type="button"
                    class="admin-button admin-button-quiet admin-button-small"
                    :disabled="busy"
                    @click="saveDiskFileLimit(true)"
                  >
                    Снять лимит
                  </button>
                </div>
                <div class="adm-preset-row">
                  <button
                    v-for="preset in diskFilePresets"
                    :key="preset.label"
                    type="button"
                    class="adm-preset-btn"
                    @click="diskFileMaxDraft = preset.mib"
                  >
                    {{ preset.label }}
                  </button>
                </div>
                <p class="admin-hint">
                  Применяется к загрузкам на личный и общий диск. Пустое поле сохраняет поведение по умолчанию: ограничением служит остаток квоты и потолок сервера {{ formatBytes(uploadLimits.maxRequestBodyBytes) }}. Для протокола WaterMedia сохраняется независимый максимум {{ formatBytes(uploadLimits.watermediaMaxBytes) }}; меньший лимит файла также применяется.
                </p>
              </div>

              <div v-if="sharedDrive" class="adm-section-block">
                <div class="adm-section-head">
                  <h4>Квота общего диска</h4>
                  <span class="adm-mono admin-muted">{{ sharedDrivePercent }}%</span>
                </div>
                <div class="adm-quota-stats">
                  <span>Занято <strong>{{ formatBytes(sharedDrive.used) }}</strong></span>
                  <span>Лимит <strong>{{ formatBytes(sharedDrive.quota) }}</strong></span>
                </div>
                <div class="adm-quota-bar" :class="sharedDriveTone">
                  <span :style="{ width: sharedDrivePercent + '%' }"></span>
                </div>
                <div class="adm-quota-controls">
                  <label class="adm-quota-input">
                    <span class="admin-sr-only">Квота общего диска в МиБ</span>
                    <input
                      id="limit-shared-drive-quota"
                      v-model="sharedDriveQuotaDraft"
                      type="text"
                      inputmode="decimal"
                      placeholder="1024"
                    >
                    <span>МиБ</span>
                  </label>
                  <button
                    type="button"
                    class="admin-button admin-button-small"
                    :disabled="busy || !sharedDriveQuotaDirty"
                    @click="saveSharedDriveQuota"
                  >
                    Обновить
                  </button>
                </div>
                <div class="adm-preset-row">
                  <button
                    v-for="preset in sharedDrivePresets"
                    :key="preset.label"
                    type="button"
                    class="adm-preset-btn"
                    @click="sharedDriveQuotaDraft = preset.mib"
                  >
                    {{ preset.label }}
                  </button>
                </div>
                <p class="admin-hint">
                  По умолчанию 1 ГиБ. Нельзя задать значение меньше уже занятого объема на общем диске.
                </p>
              </div>
            </article>
          </section>

          <section v-else-if="active === 'files'" class="admin-panel" aria-labelledby="admin-files-title">
            <div class="admin-heading">
              <h2 id="admin-files-title">{{ site.t('Файлы', 'Files') }}</h2>
            </div>
            <div class="admin-empty">
              <span>{{ site.t('Модерация файлов и просмотр дисков игроков находятся в разделе «Диск»', 'File moderation and player drives are in the Drive section') }}</span>
              <button
                v-if="can('files.manage')"
                type="button"
                class="admin-button admin-button-small"
                @click="emit('open-drive', '')"
              >
                <ExternalLink :size="14" aria-hidden="true" />
                {{ site.t('Открыть модерацию файлов', 'Open file moderation') }}
              </button>
            </div>
          </section>

          <section v-else-if="active === 'pack'" class="admin-panel admin-pack-panel">
            <ModpackAdmin :players="packPlayers" />
          </section>

        </div>
      </div>
    </template>
    <dialog ref="appearanceDialog" class="adm-look-dialog" aria-labelledby="admin-appearance-title" @close="clearAppearancePreview">
      <header class="adm-look-dialog-heading">
        <div>
          <h2 id="admin-appearance-title">{{ appearancePreview?.title }}</h2>
          <span class="admin-muted">{{ appearancePreview?.player }}</span>
        </div>
        <button type="button" class="admin-icon-button" :aria-label="site.t('Закрыть', 'Close')" autofocus
          @click="appearanceDialog?.close()"><X :size="18" aria-hidden="true" /></button>
      </header>
      <Player v-if="appearancePreview && appearanceLook" :look="appearanceLook" :part="appearancePreview.part" :show-theme-toggle="false" />
      <p v-else-if="appearanceError" class="admin-alert" role="alert">{{ appearanceError }}</p>
      <p v-else class="admin-muted" role="status">{{ site.t('Загрузка внешнего вида…', 'Loading appearance…') }}</p>
    </dialog>
  </section>
</template>
