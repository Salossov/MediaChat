export type SavedLook = Record<'skin' | 'cape' | 'wings', string | null> & { thin: boolean }

export interface SkinHistoryItem {
  id: string
  url: string
  thin: boolean
  createdAt: string
  lastUsedAt: string
  active: boolean
}

export interface SkinHistoryPage {
  items: SkinHistoryItem[]
  nextCursor: string | null
}

export interface User {
  id: string
  name: string
  handle?: string
  minecraftName?: string | null
  minecraftNameLocked?: boolean
  displayNameNextAt?: string | null
  minecraftNameNextAt?: string | null
  avatarUrl?: string | null
  email: string
  linked: boolean
  permissions: string[]
  roleIds: string[]
  isOwner: boolean
  used: number
  quota: number
  look: SavedLook
  officialLook?: SavedLook
  effectiveLook?: SavedLook
}

export interface SiteConfig { microsoft: boolean; desktop: boolean }
export interface DeviceRequest { kind: 'desktop' | 'game'; code: string }

export interface FileItem {
  id: string
  name: string
  size: number
  mime: string
  createdAt: string
  url: string
  shareUrl: string | null
  waterUri?: string | null
  ownerId: string
  ownerName: string
}

export interface FileList { files: FileItem[]; used: number; quota: number }
export type PackKind = 'sticker' | 'emoji'
export type PackItemAction = 'move' | 'copy' | 'delete' | 'hide' | 'show' | 'up' | 'down'

export interface PackItem {
  id: string
  name: string
  url: string
  mime?: string
  fileName?: string
  hidden?: boolean
}

export interface Pack {
  id: string
  name: string
  kind: PackKind
  official: boolean
  ownerId: string
  ownerName: string
  added: boolean
  canEdit?: boolean
  used?: number
  limit?: number
  items: PackItem[]
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Не удалось выполнить запрос.'
}

async function request(path: string, init?: RequestInit) {
  let response: Response
  try {
    response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store', mode: 'same-origin' })
  } catch {
    throw new Error('Сервер MediaChat недоступен. Повторите попытку.')
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : `Ошибка сервера (${response.status}).`)
  }
  return response
}

export async function get<T>(path: string): Promise<T> {
  return (await request(path)).json()
}

export async function publishWaterMedia(id:string, enabled:boolean) {
  await request('/api/files/'+encodeURIComponent(id)+'/watermedia', {method:enabled?'POST':'DELETE'})
}

export async function post<T = { ok: true }>(path: string, data: object = {}): Promise<T> {
  return (await request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  })).json()
}

export function webUrl(value: string) {
  try {
    const url = new URL(value, location.origin)
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url
  } catch {}
}

export function siteUrl(value: string) {
  const url = webUrl(value)
  if (url?.origin === location.origin) return url.href
}

export async function lookImage(path: string) {
  const url = siteUrl(path)
  if (!url) throw new Error('Недопустимый адрес текстуры.')
  return createImageBitmap(await (await request(url)).blob())
}

export async function editorFile(item: FileItem) {
  const url = siteUrl(item.url)
  if (!url || !new URL(url).pathname.startsWith('/api/content/')) throw new Error('Недопустимый адрес файла.')
  if (item.size > 64 * 1024 ** 2) throw new Error('Для редактора нужен файл до 64 МиБ.')
  return new File([await (await request(url)).blob()], item.name, {type:item.mime})
}

export async function uploadFile(file: File, folderId?: string|null, sharedDrive=false): Promise<FileItem> {
  const extension = file.name.split('.').at(-1)?.toLowerCase()
  const imageTypes: Record<string, string> = { png: 'image/png', apng: 'image/apng', webp: 'image/webp', avif: 'image/avif' }
  return (await request(sharedDrive?'/api/shared-drive/files':'/api/files', {
    method: 'POST', body: file,
    headers: {
      'Content-Type': file.type || (extension && imageTypes[extension]) || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
      ...(folderId ? {'X-Folder-Id':folderId} : {})
    }
  })).json()
}
