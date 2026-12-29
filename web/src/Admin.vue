<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import './admin.css'
import ModpackAdmin from './ModpackAdmin.vue'
import Servers from './Servers.vue'
import Metrics from './Metrics.vue'
import Moderation from './Moderation.vue'

type User = {
  id: string
  name: string
  email: string
  permissions: string[]
  roleIds: string[]
  used: number
  quota: number
}

type Role = {
  id: string
  name: string
  color: string
  position: number
  allow: string[]
  deny: string[]
  system: boolean
}

type FileItem = {
  id: string
  name: string
  size: number
  mime: string
  createdAt: string
  url: string
  shareUrl: string | null
  ownerId: string
  ownerName: string
}

type Report = { id: string; ownerName: string; text: string; createdAt: string }
type AdminPayload = { roles: Role[]; users: User[]; permissions: string[] }
type Section = 'users' | 'roles' | 'files' | 'reports' | 'pack' | 'servers' | 'metrics' | 'moderation'

const me = ref<User | null>(null)
const roles = ref<Role[]>([])
const users = ref<User[]>([])
const permissions = ref<string[]>([])
const allPermissions = ref<string[]>([])
const files = ref<FileItem[]>([])
const reports = ref<Report[]>([])
const active = ref<Section>('users')
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const roleDraft = ref<Role | null>(null)
const search = ref('')
const quotaDraft = ref<Record<string, string>>({})
const roleDraftIds = ref<Record<string, string[]>>({})

const permissionGroups = [
  { title: 'Аккаунты и роли', items: ['roles.view', 'roles.manage', 'roles.assign', 'quota.manage'] },
  { title: 'Файлы и наборы', items: ['files.upload', 'files.share', 'files.manage', 'packs.view', 'packs.create', 'packs.add', 'packs.official', 'packs.manage'] },
  { title: 'Сообщество', items: ['reports.view', 'chat.send', 'chat.moderate', 'groups.create', 'game.join'] },
]

const can = (permission: string) => permissions.value.includes(permission)
function canManageUser(user: User) {
  if (user.id === me.value?.id) return false
  const myPosition = Math.max(...roles.value.filter(role => me.value?.roleIds.includes(role.id)).map(role => role.position), Number.NEGATIVE_INFINITY)
  const targetPosition = Math.max(...roles.value.filter(role => user.roleIds.includes(role.id)).map(role => role.position), Number.NEGATIVE_INFINITY)
  return targetPosition < myPosition
}
const sections = computed(() => ([
  ...(me.value?.roleIds.includes('owner') ? [{ id:'servers' as const,label:'Серверы' },{id:'metrics' as const,label:'Мониторинг'}] : []),
  ...(can('chat.moderate') ? [{id:'moderation' as const,label:'Модерация'}] : []),
  ...(can('roles.view') && (can('roles.assign') || can('quota.manage')) ? [{ id: 'users' as const, label: 'Игроки' }] : []),
  ...(can('roles.view') ? [{ id: 'roles' as const, label: 'Роли и права' }] : []),
  ...(can('files.manage') ? [{ id: 'files' as const, label: 'Файлы' }] : []),
  ...(can('reports.view') ? [{ id: 'reports' as const, label: 'Отчеты' }] : []),
  ...(me.value?.roleIds.includes('owner') ? [{ id: 'pack' as const, label: 'Сборка игры' }] : []),
]))
const visibleUsers = computed(() => {
  const term = search.value.trim().toLocaleLowerCase('ru')
  return users.value.filter(user => !term || `${user.name} ${user.email}`.toLocaleLowerCase('ru').includes(term))
})
const editableRoles = computed(() => roles.value.filter(role => !role.system))
const availablePermissions = computed(() => allPermissions.value)

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: init.body ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `Ошибка запроса (${response.status})`)
  return body as T
}

async function loadAdmin() {
  error.value = ''
  loading.value = true
  try {
    me.value = await request<User>('/api/me')
    permissions.value = [...me.value.permissions]
    if (can('roles.view')) {
      const data = await request<AdminPayload>('/api/admin')
      roles.value = data.roles
      users.value = data.users
      allPermissions.value = data.permissions
      quotaDraft.value = Object.fromEntries(data.users.map(user => [user.id, String(user.quota)]))
      roleDraftIds.value = Object.fromEntries(data.users.map(user => [user.id, [...user.roleIds]]))
    }
    if (can('files.manage')) {
      const data = await request<{ files: FileItem[] }>('/api/admin/files')
      files.value = data.files
    }
    if (can('reports.view')) {
      const data = await request<{ reports: Report[] }>('/api/admin/reports')
      reports.value = data.reports
    }
    if (sections.value.length && !sections.value.some(section => section.id === active.value)) active.value = sections.value[0].id
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Не удалось загрузить данные админки'
  } finally {
    loading.value = false
  }
}

function jsonPost(path: string, payload: unknown) {
  return request<{ ok: true }>(path, { method: 'POST', body: JSON.stringify(payload) })
}

function newRole() {
  roleDraft.value = { id: '', name: '', color: '#aa8aff', position: 1, allow: [], deny: [], system: false }
}

function editRole(role: Role) {
  roleDraft.value = { ...role, allow: [...role.allow], deny: [...role.deny] }
}

function setRolePermission(permission: string, mode: 'allow' | 'deny', enabled: boolean) {
  if (!roleDraft.value) return
  const other = mode === 'allow' ? 'deny' : 'allow'
  roleDraft.value[other] = roleDraft.value[other].filter(value => value !== permission)
  roleDraft.value[mode] = enabled
    ? [...new Set([...roleDraft.value[mode], permission])]
    : roleDraft.value[mode].filter(value => value !== permission)
}

async function saveRole() {
  if (!roleDraft.value) return
  busy.value = true
  error.value = ''
  try {
    const { id, name, color, position, allow, deny } = roleDraft.value
    await jsonPost('/api/admin/roles', { ...(id ? { id } : {}), name: name.trim(), color, position: Number(position), allow, deny })
    roleDraft.value = null
    notice.value = 'Роль сохранена'
    await loadAdmin()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Не удалось сохранить роль' }
  finally { busy.value = false }
}

async function deleteRole(role: Role) {
  if (!confirm(`Удалить роль «${role.name}»?`)) return
  busy.value = true
  error.value = ''
  try {
    await jsonPost(`/api/admin/roles/${encodeURIComponent(role.id)}/delete`, {})
    notice.value = 'Роль удалена'
    await loadAdmin()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Не удалось удалить роль' }
  finally { busy.value = false }
}

async function saveUserRoles(user: User) {
  if (!canManageUser(user) || !can('roles.assign')) return
  busy.value = true
  error.value = ''
  try {
    await jsonPost(`/api/admin/users/${encodeURIComponent(user.id)}`, { roleIds: roleDraftIds.value[user.id] ?? [] })
    notice.value = `Роли игрока ${user.name} обновлены`
    await loadAdmin()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Не удалось назначить роли' }
  finally { busy.value = false }
}

async function saveQuota(user: User) {
  if (!can('quota.manage')) return
  const quota = Number(quotaDraft.value[user.id])
  if (!Number.isSafeInteger(quota) || quota < 0) {
    error.value = 'Укажите целую квоту в байтах, не меньше нуля'
    return
  }
  busy.value = true
  error.value = ''
  try {
    await jsonPost(`/api/admin/users/${encodeURIComponent(user.id)}`, { quota })
    notice.value = `Квота игрока ${user.name} обновлена`
    await loadAdmin()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Не удалось изменить квоту' }
  finally { busy.value = false }
}

async function revokeShare(file: FileItem) {
  busy.value = true
  error.value = ''
  try {
    const updated = await request<FileItem>(`/api/files/${encodeURIComponent(file.id)}/share`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    })
    files.value = files.value.map(item => item.id === updated.id ? updated : item)
    notice.value = 'Публичная ссылка отозвана'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Не удалось отозвать ссылку' }
  finally { busy.value = false }
}

async function deleteFile(file: FileItem) {
  if (!confirm(`Удалить файл «${file.name}»? Это действие нельзя отменить.`)) return
  busy.value = true
  error.value = ''
  try {
    await jsonPost(`/api/files/${encodeURIComponent(file.id)}/delete`, {})
    files.value = files.value.filter(item => item.id !== file.id)
    notice.value = 'Файл удален'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Не удалось удалить файл' }
  finally { busy.value = false }
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} Б`
  const units = ['КиБ', 'МиБ', 'ГиБ', 'ТиБ']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++ }
  return `${value.toLocaleString('ru', { maximumFractionDigits: 1 })} ${units[index]}`
}

function formatDate(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ru', { dateStyle: 'medium', timeStyle: 'short' })
}

onMounted(loadAdmin)
</script>

<template>
  <section class="admin" aria-label="Панель администрирования">
    <div v-if="loading" class="admin-state" role="status">Загружаем данные…</div>
    <template v-else-if="me">
      <div v-if="error" class="admin-alert" role="alert">{{ error }}</div>
      <div v-if="notice" class="admin-notice" role="status">
        <span>{{ notice }}</span><button class="admin-text-button" @click="notice = ''">Скрыть</button>
      </div>
      <p v-if="!sections.length" class="admin-empty">Для вашей учетной записи нет доступных разделов администрирования.</p>
      <template v-else>
        <div class="admin-toolbar">
          <div class="admin-tabs" role="tablist" aria-label="Раздел админки">
            <button v-for="section in sections" :key="section.id" type="button" role="tab" :aria-selected="active === section.id" :class="{ active: active === section.id }" @click="active = section.id">{{ section.label }}</button>
          </div>
          <span class="admin-account">Вошли как <strong>{{ me.name }}</strong></span>
        </div>

        <Servers v-if="active==='servers'"/>
        <Metrics v-else-if="active==='metrics'"/>
        <Moderation v-else-if="active==='moderation'" :owner="!!me.roleIds.includes('owner')"/>
        <section v-else-if="active === 'users'" class="admin-panel" aria-labelledby="admin-users-title">
          <div class="admin-heading">
            <div><h2 id="admin-users-title">Игроки</h2><p>Назначайте доступные роли и задавайте квоты хранилища.</p></div>
            <label class="admin-search"><span class="admin-sr-only">Поиск игрока</span><input v-model="search" type="search" placeholder="Имя или почта"></label>
          </div>
          <div v-if="!visibleUsers.length" class="admin-empty">Игроки не найдены.</div>
          <div v-else class="admin-user-list">
            <article v-for="user in visibleUsers" :key="user.id" class="admin-user-card">
              <div class="admin-user-head"><div><h3>{{ user.name }}<span v-if="user.id === me.id" class="admin-you">Вы</span></h3><p>{{ user.email }}</p></div><span class="admin-storage">{{ formatBytes(user.used) }} использовано</span></div>
              <div v-if="can('roles.assign') && canManageUser(user)" class="admin-user-control">
                <fieldset class="admin-role-picker"><legend>Роли</legend>
                  <label v-for="role in editableRoles" :key="role.id" class="admin-check"><input v-model="roleDraftIds[user.id]" type="checkbox" :value="role.id"><span class="admin-role-dot" :style="{ backgroundColor: role.color }"></span>{{ role.name }}</label>
                  <span v-if="!editableRoles.length" class="admin-muted">Нет назначаемых ролей</span>
                </fieldset>
                <button v-if="editableRoles.length" class="admin-button admin-button-small" type="button" :disabled="busy" @click="saveUserRoles(user)">Сохранить роли</button>
              </div>
              <div v-if="can('quota.manage') && canManageUser(user)" class="admin-quota-row">
                <label :for="`quota-${user.id}`">Квота хранилища</label>
                <div class="admin-quota-input"><input :id="`quota-${user.id}`" v-model="quotaDraft[user.id]" type="number" min="0" step="1" inputmode="numeric"><span>байт</span></div>
                <span class="admin-muted">Занято {{ formatBytes(user.used) }}</span>
                <button class="admin-button admin-button-small" type="button" :disabled="busy || Number(quotaDraft[user.id]) === user.quota" @click="saveQuota(user)">Обновить</button>
              </div>
            </article>
          </div>
        </section>

        <section v-else-if="active === 'roles'" class="admin-panel" aria-labelledby="admin-roles-title">
          <div class="admin-heading">
            <div><h2 id="admin-roles-title">Роли и права</h2><p>Системные роли защищены. Для остальных задайте цвет, приоритет и явные разрешения.</p></div>
            <button v-if="can('roles.manage')" class="admin-button" type="button" @click="newRole">Создать роль</button>
          </div>
          <div class="admin-role-layout">
            <div class="admin-role-list">
              <article v-for="role in [...roles].sort((a, b) => b.position - a.position)" :key="role.id" class="admin-role-card">
                <span class="admin-role-dot admin-role-dot-large" :style="{ backgroundColor: role.color }"></span>
                <div class="admin-role-meta"><h3>{{ role.name }}<span v-if="role.system" class="admin-system">Системная</span></h3><p>Приоритет {{ role.position }} · {{ role.allow.length }} разрешено · {{ role.deny.length }} запрещено</p></div>
                <div v-if="can('roles.manage') && !role.system" class="admin-role-actions"><button class="admin-text-button" type="button" @click="editRole(role)">Изменить</button><button class="admin-text-button danger" type="button" :disabled="busy" @click="deleteRole(role)">Удалить</button></div>
              </article>
              <div v-if="!roles.length" class="admin-empty">Роли пока не настроены.</div>
            </div>
            <form v-if="roleDraft && can('roles.manage')" class="admin-role-editor" @submit.prevent="saveRole">
              <div class="admin-editor-head"><h3>{{ roleDraft.id ? 'Изменить роль' : 'Новая роль' }}</h3><button class="admin-text-button" type="button" @click="roleDraft = null">Закрыть</button></div>
              <label class="admin-field">Название<input v-model.trim="roleDraft.name" required maxlength="80" placeholder="Например, модератор"></label>
              <div class="admin-field-grid"><label class="admin-field">Цвет<input v-model="roleDraft.color" type="color"></label><label class="admin-field">Приоритет<input v-model.number="roleDraft.position" type="number" step="1" required></label></div>
              <p class="admin-hint">Для каждого права выберите разрешить, запретить или оставить без решения.</p>
              <div v-for="group in permissionGroups" :key="group.title" class="admin-permission-group">
                <h4>{{ group.title }}</h4>
                <div v-for="permission in group.items.filter(item => availablePermissions.includes(item))" :key="permission" class="admin-permission-row">
                  <code>{{ permission }}</code>
                  <label><input type="checkbox" :checked="roleDraft.allow.includes(permission)" @change="setRolePermission(permission, 'allow', ($event.target as HTMLInputElement).checked)"> Разрешить</label>
                  <label><input type="checkbox" :checked="roleDraft.deny.includes(permission)" @change="setRolePermission(permission, 'deny', ($event.target as HTMLInputElement).checked)"> Запретить</label>
                </div>
              </div>
              <div class="admin-editor-actions"><button class="admin-button admin-button-quiet" type="button" @click="roleDraft = null">Отмена</button><button class="admin-button" type="submit" :disabled="busy">Сохранить роль</button></div>
            </form>
          </div>
        </section>

        <section v-else-if="active === 'files'" class="admin-panel" aria-labelledby="admin-files-title">
          <div class="admin-heading"><div><h2 id="admin-files-title">Файлы</h2><p>Общий список загрузок с управлением публичными ссылками.</p></div><span class="admin-count">{{ files.length }} файлов</span></div>
          <div v-if="!files.length" class="admin-empty">Загруженных файлов нет.</div>
          <div v-else class="admin-file-list">
            <article v-for="file in files" :key="file.id" class="admin-file-card">
              <div class="admin-file-symbol" aria-hidden="true">↗</div><div class="admin-file-meta"><h3>{{ file.name }}</h3><p>{{ file.ownerName }} · {{ formatBytes(file.size) }} · {{ formatDate(file.createdAt) }}</p><a class="admin-file-link" :href="file.url" target="_blank" rel="noopener noreferrer">Открыть файл</a></div>
              <div class="admin-file-actions"><a v-if="file.shareUrl" class="admin-share-link" :href="file.shareUrl" target="_blank" rel="noopener noreferrer">Публичная ссылка</a><span v-else class="admin-muted">Нет публичной ссылки</span><button v-if="file.shareUrl" class="admin-button admin-button-small admin-button-quiet" type="button" :disabled="busy" @click="revokeShare(file)">Отозвать ссылку</button><button class="admin-button admin-button-small admin-button-danger" type="button" :disabled="busy" @click="deleteFile(file)">Удалить</button></div>
            </article>
          </div>
        </section>

        <section v-else-if="active === 'pack'" class="admin-panel admin-pack-panel">
          <ModpackAdmin />
        </section>

        <section v-else-if="active === 'reports'" class="admin-panel" aria-labelledby="admin-reports-title">
          <div class="admin-heading"><div><h2 id="admin-reports-title">Отчеты</h2><p>Сообщения, отправленные пользователями.</p></div><span class="admin-count">{{ reports.length }} отчетов</span></div>
          <div v-if="!reports.length" class="admin-empty">Новых отчетов нет.</div>
          <div v-else class="admin-report-list"><article v-for="report in reports" :key="report.id" class="admin-report-card"><div class="admin-report-head"><strong>{{ report.ownerName }}</strong><time :datetime="report.createdAt">{{ formatDate(report.createdAt) }}</time></div><p>{{ report.text }}</p></article></div>
        </section>
      </template>
    </template>
  </section>
</template>
