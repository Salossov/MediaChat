import { isEditorContentPath, type FileItem } from './api'

export type DrivePickerScope = 'mine' | 'common' | 'shared' | 'stars' | 'links'
export type DrivePickerRole = 'viewer' | 'editor' | 'owner'

export interface DrivePickerItem {
  id: string
  name: string
  parentId: string | null
  ownerId: string
  ownerName: string
  createdAt: string
  starred: boolean
  trashedAt: string | null
  access: DrivePickerRole
  hasGrants: boolean
  source: 'personal' | 'common'
}

export interface DrivePickerFile extends DrivePickerItem, FileItem {
  linkActive?: boolean
}

export type DrivePickerEntry = DrivePickerItem | DrivePickerFile

export interface PersonalDriveResponse {
  folders: Array<{
    id: string
    name: string
    parentId: string | null
    ownerId: string
    ownerName: string
    createdAt: string
    starred?: boolean
    trashedAt?: string | null
    access: DrivePickerRole
    grants?: Array<{ id: string; name: string; role: 'viewer' | 'editor' }>
  }>
  files: Array<FileItem & {
    parentId: string | null
    starred?: boolean
    trashedAt?: string | null
    access: DrivePickerRole
    grants?: Array<{ id: string; name: string; role: 'viewer' | 'editor' }>
    linkActive?: boolean
  }>
}

export interface CommonDriveResponse {
  files: FileItem[]
  quota?: number
  used?: number
}

export interface DrivePickerAccept {
  mimes?: readonly string[]
  mimePrefixes?: readonly string[]
  extensions?: readonly string[]
  maxBytes?: number
  hint?: string
}

export interface FileEligibility {
  ok: boolean
  reason?: string
}

export interface DriveScopeMeta {
  id: DrivePickerScope
  label: string
  hasFolders: boolean
}

export const DRIVE_PICKER_SCOPES: readonly DriveScopeMeta[] = [
  { id: 'mine', label: 'Мой диск', hasFolders: true },
  { id: 'common', label: 'Общий диск', hasFolders: false },
  { id: 'shared', label: 'Доступные мне', hasFolders: true },
  { id: 'stars', label: 'Избранное', hasFolders: true },
  { id: 'links', label: 'По ссылке', hasFolders: false },
] as const

export function isDrivePickerFile(entry: DrivePickerEntry): entry is DrivePickerFile {
  return 'mime' in entry && 'url' in entry && 'size' in entry
}

export function isSharedLinkActive(entry: DrivePickerEntry): boolean {
  return Boolean(isDrivePickerFile(entry) && (entry.shareUrl || entry.waterUri || entry.linkActive))
}

export function formatDriveBytes(n: number): string {
  const safe = Number.isFinite(n) && n > 0 ? n : 0
  const unit = safe >= 1024 ** 3 ? 3 : safe >= 1024 ** 2 ? 2 : safe >= 1024 ? 1 : 0
  return (safe / 1024 ** unit).toLocaleString('ru', { maximumFractionDigits: 1 }) + ' ' + ['Б', 'КиБ', 'МиБ', 'ГиБ'][unit]
}

export function formatDriveLimit(bytes: number): string {
  if (bytes > 0 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} МиБ`
  if (bytes > 0 && bytes % 1024 === 0) return `${bytes / 1024} КиБ`
  return formatDriveBytes(bytes)
}

export function fileExtension(name: string): string {
  const idx = name.lastIndexOf('.')
  if (idx <= 0 || idx === name.length - 1) return ''
  return name.slice(idx + 1).toLowerCase()
}

export function fileFormatLabel(file: Pick<FileItem, 'name' | 'mime'>): string {
  const mime = (file.mime || '').toLowerCase()
  const known: Record<string, string> = {
    'image/png': 'PNG',
    'image/apng': 'APNG',
    'image/jpeg': 'JPEG',
    'image/webp': 'WebP',
    'image/gif': 'GIF',
    'image/avif': 'AVIF',
    'video/mp4': 'MP4',
    'video/webm': 'WebM',
    'video/x-matroska': 'MKV',
    'video/x-msvideo': 'AVI',
    'audio/mpeg': 'MP3',
    'audio/wav': 'WAV',
    'audio/ogg': 'OGG',
    'audio/flac': 'FLAC',
    'audio/aac': 'AAC',
    'application/pdf': 'PDF',
  }
  if (known[mime]) return known[mime]
  const ext = fileExtension(file.name)
  if (ext) return ext.toUpperCase()
  const subtype = mime.split('/')[1]
  if (subtype && subtype !== 'octet-stream') return subtype.replace(/^x-/, '').toUpperCase()
  return 'Файл'
}

export function entryKind(entry: DrivePickerEntry): 'folder' | 'image' | 'video' | 'audio' | 'file' {
  if (!isDrivePickerFile(entry)) return 'folder'
  const mime = (entry.mime || '').toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  const ext = fileExtension(entry.name)
  if (['png', 'apng', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(ext)) return 'image'
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) return 'video'
  if (['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(ext)) return 'audio'
  return 'file'
}

export function isValidDriveContentUrl(rawUrl: string): boolean {
  try {
    const base = typeof location !== 'undefined' ? location.origin : 'https://local.invalid'
    const url = new URL(rawUrl, base)
    if (url.origin !== base || url.username || url.password) return false
    return isEditorContentPath(url.pathname) && !url.search && !url.hash
  } catch {
    return false
  }
}

function storedMime(file: FileItem) {
  // Older disk entries keep GIFs as octet-stream. Chat still validates the bytes on upload.
  return file.mime === 'application/octet-stream' && fileExtension(file.name) === 'gif'
    ? 'image/gif'
    : file.mime
}

export function normalizePersonalDrive(data: PersonalDriveResponse): DrivePickerEntry[] {
  const folders: DrivePickerItem[] = (data.folders ?? [])
    .filter(folder => !folder.trashedAt)
    .map(folder => ({
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId ?? null,
      ownerId: folder.ownerId,
      ownerName: folder.ownerName,
      createdAt: folder.createdAt,
      starred: Boolean(folder.starred),
      trashedAt: null,
      access: folder.access,
      hasGrants: Boolean(folder.grants?.length),
      source: 'personal',
    }))

  const files: DrivePickerFile[] = (data.files ?? [])
    .filter(file => !file.trashedAt)
    .map(file => ({
      id: file.id,
      name: file.name,
      size: file.size,
      mime: storedMime(file),
      createdAt: file.createdAt,
      url: file.url,
      shareUrl: file.shareUrl ?? null,
      waterUri: file.waterUri ?? null,
      ownerId: file.ownerId,
      ownerName: file.ownerName,
      parentId: file.parentId ?? null,
      starred: Boolean(file.starred),
      trashedAt: null,
      access: file.access,
      hasGrants: Boolean(file.grants?.length),
      linkActive: Boolean(file.linkActive),
      source: 'personal',
    }))

  return [...folders, ...files]
}

export function normalizeCommonDrive(data: CommonDriveResponse): DrivePickerFile[] {
  return (data.files ?? []).map(file => ({
    ...file,
    mime: storedMime(file),
    shareUrl: file.shareUrl ?? null,
    waterUri: file.waterUri ?? null,
    parentId: null,
    starred: false,
    trashedAt: null,
    access: 'viewer',
    hasGrants: false,
    source: 'common',
  }))
}

export function buildBreadcrumbs(items: readonly DrivePickerEntry[], folderId: string | null): DrivePickerItem[] {
  if (!folderId) return []
  const byId = new Map<string, DrivePickerEntry>()
  for (const item of items) byId.set(item.id, item)
  const chain: DrivePickerItem[] = []
  const seen = new Set<string>()
  let cursor: string | null = folderId
  while (cursor && !seen.has(cursor)) {
    const entry = byId.get(cursor)
    if (!entry || isDrivePickerFile(entry)) break
    chain.unshift(entry)
    seen.add(cursor)
    cursor = entry.parentId
  }
  return chain
}

export function evaluateFileEligibility(file: Pick<DrivePickerFile, 'name' | 'mime' | 'size' | 'url'>, accept?: DrivePickerAccept): FileEligibility {
  if (!isValidDriveContentUrl(file.url)) {
    return { ok: false, reason: 'Недопустимый адрес файла' }
  }
  if (!accept) return { ok: true }
  const hasTypeFilter = Boolean(accept.mimes?.length || accept.mimePrefixes?.length || accept.extensions?.length)
  if (hasTypeFilter) {
    const mime = (file.mime || '').toLowerCase()
    const ext = fileExtension(file.name)
    const mimeOk = Boolean(accept.mimes?.some(m => m.toLowerCase() === mime))
    const prefixOk = Boolean(accept.mimePrefixes?.some(p => mime.startsWith(p.toLowerCase())))
    const extOk = Boolean(ext && accept.extensions?.some(e => e.toLowerCase().replace(/^\./, '') === ext))
    if (!mimeOk && !prefixOk && !extOk) {
      return { ok: false, reason: 'Неподдерживаемый формат' }
    }
  }
  if (typeof accept.maxBytes === 'number' && accept.maxBytes > 0 && file.size > accept.maxBytes) {
    return { ok: false, reason: `Больше ${formatDriveLimit(accept.maxBytes)}` }
  }
  return { ok: true }
}

export interface FilterPickerParams {
  personalItems: readonly DrivePickerEntry[]
  commonFiles: readonly DrivePickerFile[]
  scope: DrivePickerScope
  folderId: string | null
  query: string
  onlyCompatible: boolean
  accept?: DrivePickerAccept
}

export function filterPickerItems(params: FilterPickerParams): DrivePickerEntry[] {
  const { personalItems, commonFiles, scope, folderId, query, onlyCompatible, accept } = params
  const term = query.trim().toLocaleLowerCase('ru')

  const sourceList: readonly DrivePickerEntry[] = scope === 'common' ? commonFiles : personalItems
  const byId = new Map<string, DrivePickerEntry>()
  for (const item of sourceList) byId.set(item.id, item)

  const inSubtree = (entry: DrivePickerEntry, targetFolderId: string): boolean => {
    const seen = new Set<string>()
    let cursor = entry.parentId
    while (cursor && !seen.has(cursor)) {
      if (cursor === targetFolderId) return true
      seen.add(cursor)
      cursor = byId.get(cursor)?.parentId ?? null
    }
    return false
  }

  const rows = sourceList.filter(entry => {
    if (entry.trashedAt) return false

    const searchable = scope === 'common' || scope === 'shared'
      ? `${entry.name} ${entry.ownerName}`
      : entry.name
    if (term && !searchable.toLocaleLowerCase('ru').includes(term)) return false

    if (onlyCompatible && isDrivePickerFile(entry)) {
      if (!evaluateFileEligibility(entry, accept).ok) return false
    }

    if (scope === 'common') return true

    if (folderId) {
      return term ? inSubtree(entry, folderId) : entry.parentId === folderId
    }

    const parent = entry.parentId ? byId.get(entry.parentId) : null
    switch (scope) {
      case 'mine':
        return entry.access === 'owner' && (term || !parent)
      case 'shared':
        return entry.access !== 'owner' && (term || !parent || parent.access === 'owner')
      case 'stars':
        return entry.starred
      case 'links':
        return isSharedLinkActive(entry)
    }
  })

  return rows.sort((a, b) => {
    const aIsFile = isDrivePickerFile(a)
    const bIsFile = isDrivePickerFile(b)
    if (aIsFile !== bIsFile) return aIsFile ? 1 : -1
    return a.name.localeCompare(b.name, 'ru', { numeric: true })
  })
}
