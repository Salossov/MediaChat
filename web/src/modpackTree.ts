export const PACK_ROOT_FOLDERS = [
  'config',
  'defaultconfigs',
  'kubejs',
  'tacz',
  'resourcepacks',
  'shaderpacks',
] as const

export const ALL_PACK_ROOTS = ['mods', ...PACK_ROOT_FOLDERS] as const

export const NEOFORGE_DEFAULT_VERSION = '21.1.268'

export type PackSort = 'default' | 'name' | 'recent' | 'size'

export type TrackingStatus = 'matched' | 'unmatched' | 'ambiguous' | 'pending' | 'unavailable' | 'manual'

export type TrackingStatusInfo = {
  status: TrackingStatus
  label: string
  tone: 'ok' | 'warn' | 'danger' | 'muted'
}

export type PackTreeItem = {
  id: string
  path: string
  filename: string
  size: number
  updatedAt: string
}

export type PackFolderNode<T extends PackTreeItem = PackTreeItem> = {
  path: string
  name: string
  depth: number
  folders: PackFolderNode<T>[]
  files: T[]
  fileCount: number
  totalSize: number
}

export type PackTreeRow<T extends PackTreeItem = PackTreeItem> =
  | { type: 'folder'; key: string; node: PackFolderNode<T>; expanded: boolean; depth: number; isLast: boolean; guides: boolean[] }
  | { type: 'file'; key: string; item: T; depth: number; folderPath: string; isLast: boolean; guides: boolean[] }

const PATH_COMPONENT = /^[\p{L}\p{N}_+.,()\[\]!@ -]+$/u
const CONFIG_EXT = /\.(?:toml|json|json5|snbt|cfg|ini|properties|yml|yaml|txt|md|css)$/i
const KUBEJS_EXT = /\.(?:js|json|json5|snbt|toml|properties|cfg|yml|yaml|txt|md|png|mcmeta|ogg|nbt|lang|zs)$/i
const TACZ_EXT = /\.(?:json|json5|toml|snbt|ogg|png|lua|txt|md|mcmeta|zip|obj|bbmodel|geo)$/i
const PACK_ROOT_SET = new Set<string>(ALL_PACK_ROOTS)

const rootOrder = (name: string) => {
  const index = PACK_ROOT_FOLDERS.indexOf(name.toLowerCase() as (typeof PACK_ROOT_FOLDERS)[number])
  return index === -1 ? PACK_ROOT_FOLDERS.length : index
}

export function normalizePackPath(raw: string): string {
  return raw
    .replaceAll('\\', '/')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
}

export function parentFolderOf(path: string): string {
  const clean = normalizePackPath(path)
  const index = clean.lastIndexOf('/')
  return index === -1 ? '' : clean.slice(0, index)
}

export function validatePackPath(raw: string): { valid: boolean; path: string; reason?: string } {
  const path = normalizePackPath(raw)
  if (!path || path.length > 240) {
    return { valid: false, path, reason: 'Укажите путь до 240 символов' }
  }
  if (/^[a-z]:/i.test(path)) {
    return { valid: false, path, reason: 'Абсолютные пути запрещены' }
  }
  const parts = path.split('/')
  if (parts.length < 2) {
    return { valid: false, path, reason: 'Укажите папку сборки, например config/ или resourcepacks/' }
  }
  const safe = parts.every(
    part =>
      part.length > 0 &&
      part !== '.' &&
      part !== '..' &&
      !/[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part) &&
      PATH_COMPONENT.test(part),
  )
  if (!safe) {
    return { valid: false, path, reason: 'Путь содержит недопустимые символы или сегменты' }
  }
  const root = parts[0]!.toLowerCase()
  if (root === 'mods') {
    if (parts.length !== 2 || !/\.jar$/i.test(path)) {
      return { valid: false, path, reason: 'Моды размещаются в mods/*.jar' }
    }
    return { valid: true, path }
  }
  if (root === 'config' || root === 'defaultconfigs') {
    if (!CONFIG_EXT.test(path)) {
      return { valid: false, path, reason: 'Неподдерживаемое расширение файла настроек' }
    }
    return { valid: true, path }
  }
  if (root === 'resourcepacks' || root === 'shaderpacks') {
    if (parts.length !== 2 || !/\.zip$/i.test(path)) {
      return { valid: false, path, reason: 'Путь должен указывать на ' + root + '/*.zip' }
    }
    return { valid: true, path }
  }
  if (root === 'kubejs') {
    if (!KUBEJS_EXT.test(path)) {
      return { valid: false, path, reason: 'Неподдерживаемое расширение для kubejs/' }
    }
    return { valid: true, path }
  }
  if (root === 'tacz') {
    if (!TACZ_EXT.test(path)) {
      return { valid: false, path, reason: 'Неподдерживаемое расширение для tacz/' }
    }
    return { valid: true, path }
  }
  return {
    valid: false,
    path,
    reason: 'Путь должен начинаться с mods/, config/, defaultconfigs/, kubejs/, tacz/, resourcepacks/ или shaderpacks/',
  }
}

export function detectTargetPath(
  file: { name: string; webkitRelativePath?: string; relativePath?: string },
  options: { currentFolder?: string; filter?: string } = {},
): string {
  const rel = normalizePackPath(file.relativePath || file.webkitRelativePath || '')
  if (rel.includes('/')) {
    const first = rel.split('/')[0]!.toLowerCase()
    if (PACK_ROOT_SET.has(first)) return rel
    const folder = normalizePackPath(options.currentFolder || '')
    if (folder) {
      const stripped = rel.slice(rel.indexOf('/') + 1)
      return normalizePackPath(`${folder}/${stripped}`)
    }
    return `config/${rel}`
  }

  const name = file.name.replaceAll('\\', '/').split('/').pop() || file.name
  if (/\.jar$/i.test(name)) return `mods/${name}`

  const folder = normalizePackPath(options.currentFolder || '')
  if (folder) {
    const folderRoot = folder.split('/')[0]!.toLowerCase()
    if (PACK_ROOT_SET.has(folderRoot) && folderRoot !== 'mods') {
      return `${folder}/${name}`
    }
  }

  if (/\.zip$/i.test(name)) {
    const zipRoot = options.filter === 'shader' ? 'shaderpacks' : 'resourcepacks'
    return `${zipRoot}/${name}`
  }
  return `config/${name}`
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, 'ru', { numeric: true })
}

function sortFiles<T extends PackTreeItem>(files: T[], sort: PackSort): T[] {
  const next = [...files]
  if (sort === 'name') next.sort((a, b) => compareNames(a.filename, b.filename))
  else if (sort === 'recent') next.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  else if (sort === 'size') next.sort((a, b) => b.size - a.size)
  else next.sort((a, b) => compareNames(a.filename, b.filename))
  return next
}

export function buildFolderTree<T extends PackTreeItem>(
  items: T[],
  options: { sort?: PackSort } = {},
): PackFolderNode<T>[] {
  const sort = options.sort ?? 'default'
  const rootMap = new Map<string, PackFolderNode<T>>()
  const folderMap = new Map<string, PackFolderNode<T>>()

  const ensureFolder = (folderPath: string): PackFolderNode<T> => {
    const existing = folderMap.get(folderPath)
    if (existing) return existing
    const parts = folderPath.split('/')
    const name = parts[parts.length - 1]!
    const node: PackFolderNode<T> = {
      path: folderPath,
      name,
      depth: parts.length - 1,
      folders: [],
      files: [],
      fileCount: 0,
      totalSize: 0,
    }
    folderMap.set(folderPath, node)
    if (parts.length === 1) {
      rootMap.set(folderPath, node)
    } else {
      const parent = ensureFolder(parts.slice(0, -1).join('/'))
      parent.folders.push(node)
    }
    return node
  }

  for (const item of items) {
    const clean = normalizePackPath(item.path)
    const folderPath = parentFolderOf(clean) || 'other'
    const folder = ensureFolder(folderPath)
    folder.files.push(item)
  }

  const finalize = (node: PackFolderNode<T>): { fileCount: number; totalSize: number } => {
    node.folders.sort((a, b) => compareNames(a.name, b.name))
    node.files = sortFiles(node.files, sort)
    let fileCount = node.files.length
    let totalSize = node.files.reduce((sum, file) => sum + file.size, 0)
    for (const child of node.folders) {
      const counts = finalize(child)
      fileCount += counts.fileCount
      totalSize += counts.totalSize
    }
    node.fileCount = fileCount
    node.totalSize = totalSize
    return { fileCount, totalSize }
  }

  const roots = [...rootMap.values()]
  roots.sort((a, b) => {
    const orderDiff = rootOrder(a.name) - rootOrder(b.name)
    return orderDiff !== 0 ? orderDiff : compareNames(a.name, b.name)
  })
  for (const root of roots) finalize(root)
  return roots
}

export function collectFolderPaths<T extends PackTreeItem>(
  roots: PackFolderNode<T>[],
  maxDepth = Infinity,
): string[] {
  const result: string[] = []
  const visit = (nodes: PackFolderNode<T>[]) => {
    for (const node of nodes) {
      if (node.depth <= maxDepth) result.push(node.path)
      if (node.depth < maxDepth && node.folders.length) visit(node.folders)
    }
  }
  visit(roots)
  return result
}

export function findFolderNode<T extends PackTreeItem>(
  roots: PackFolderNode<T>[],
  targetPath: string,
): PackFolderNode<T> | null {
  const clean = normalizePackPath(targetPath)
  if (!clean) return null
  const visit = (nodes: PackFolderNode<T>[]): PackFolderNode<T> | null => {
    for (const node of nodes) {
      if (node.path === clean) return node
      const nested = visit(node.folders)
      if (nested) return nested
    }
    return null
  }
  return visit(roots)
}

export function flattenVisibleTree<T extends PackTreeItem>(
  roots: PackFolderNode<T>[],
  expanded: Set<string>,
  options: { forceExpandAll?: boolean; baseDepth?: number } = {},
): PackTreeRow<T>[] {
  const rows: PackTreeRow<T>[] = []
  const baseDepth = options.baseDepth ?? 0
  const visit = (nodes: PackFolderNode<T>[], ancestorGuides: boolean[], parentHasFiles = false) => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!
      const depth = Math.max(0, node.depth - baseDepth)
      const isLast = i === nodes.length - 1 && !parentHasFiles
      const isExpanded = Boolean(options.forceExpandAll) || expanded.has(node.path)
      const guides = depth > 0 ? ancestorGuides.slice(0, depth - 1) : []
      rows.push({
        type: 'folder',
        key: `folder:${node.path}`,
        node,
        expanded: isExpanded,
        depth,
        isLast,
        guides,
      })
      if (isExpanded) {
        const childAncestorGuides = depth > 0 ? [...guides, !isLast] : []
        visit(node.folders, childAncestorGuides, node.files.length > 0)
        for (let j = 0; j < node.files.length; j++) {
          const file = node.files[j]!
          rows.push({
            type: 'file',
            key: `file:${file.id}`,
            item: file,
            depth: depth + 1,
            folderPath: node.path,
            isLast: j === node.files.length - 1,
            guides: childAncestorGuides,
          })
        }
      }
    }
  }
  visit(roots, [])
  return rows
}

export type PlatformProvider = 'modrinth' | 'curseforge'

export type PlatformMatchSummary = {
  provider: PlatformProvider
  projectId: string
  versionId?: string
  version?: string
  url?: string
  method?: string
  verified?: boolean
  matchedAt?: string
  note?: string
}

export type CurseForgeMetaSummary = {
  projectId: string
  fileId?: string
  version?: string
  downloadUrl?: string
  sha1?: string
  matchedAt?: string
  method?: string
  verified?: boolean
}

export function providerLabel(provider?: PlatformProvider | null): string {
  if (provider === 'modrinth') return 'Modrinth'
  if (provider === 'curseforge') return 'CurseForge'
  return ''
}

export function resolveTrackingStatus(item: {
  source: string
  projectId?: string
  versionId?: string
  modrinthUrl?: string
  trackingStatus?: TrackingStatus
  platform?: PlatformProvider
  platformMatch?: PlatformMatchSummary
  curseforge?: CurseForgeMetaSummary
}): TrackingStatusInfo {
  const status = item.trackingStatus
  if (status === 'matched') return { status, label: 'Распознан', tone: 'ok' }
  if (status === 'ambiguous') return { status, label: 'Нужен выбор', tone: 'warn' }
  if (status === 'unmatched') return { status, label: 'Не найден', tone: 'warn' }
  if (status === 'pending') return { status, label: 'Проверка', tone: 'muted' }
  if (status === 'unavailable') return { status, label: 'Нет ответа', tone: 'danger' }
  if (status === 'manual') return { status, label: 'Вручную', tone: 'muted' }

  if (item.platformMatch) {
    const prov = providerLabel(item.platformMatch.provider)
    return item.platformMatch.verified
      ? { status: 'matched', label: prov ? `Распознан · ${prov}` : 'Распознан', tone: 'ok' }
      : { status: 'ambiguous', label: prov ? `Проверить · ${prov}` : 'Нужна проверка', tone: 'warn' }
  }
  if (item.curseforge?.projectId) {
    return item.curseforge.verified
      ? { status: 'matched', label: 'Распознан · CurseForge', tone: 'ok' }
      : { status: 'ambiguous', label: 'Проверить · CurseForge', tone: 'warn' }
  }
  if (item.source === 'modrinth' && (item.projectId || item.modrinthUrl)) {
    return item.versionId
      ? { status: 'matched', label: 'Распознан · Modrinth', tone: 'ok' }
      : { status: 'ambiguous', label: 'Нужен выбор', tone: 'warn' }
  }
  if (item.projectId && item.versionId) {
    return { status: 'matched', label: 'Распознан', tone: 'ok' }
  }
  return { status: 'manual', label: 'Не распознан', tone: 'muted' }
}

export function buildNeoForgeVersionOptions(
  current?: string | null,
  available: string[] = [],
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of [NEOFORGE_DEFAULT_VERSION, ...(available ?? []), current ?? '']) {
    const value = raw.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}
