export interface MediaViewerItem {
  id: string
  name: string
  url: string
  mime: string
  size?: number
  detail?: string
  downloadUrl?: string
  downloadName?: string
}

export type ViewerKind = 'image' | 'video' | 'audio' | 'text' | 'file'
export const MAX_TEXT_PREVIEW = 256 * 1024
export const MAX_ANIMATION_PREVIEW = 16 * 1024 * 1024

const textNames = /(?:\.(?:txt|md|markdown|log|csv|tsv|json|jsonl|ndjson|yaml|yml|toml|ini|cfg|conf|properties|xml|html?|css|scss|js|ts|jsx|tsx|py|java|rs|sh|ps1|bat|cmd|sql|srt|vtt|svg)|(?:^|\/)(?:readme|license|dockerfile|makefile|\.env(?:\.\w+)?))$/i
const imageNames = /\.(?:png|apng|jpe?g|gif|webp|avif|bmp|ico)$/i
const videoNames = /\.(?:mp4|m4v|webm|mov|avi|mkv|ogv)$/i
const audioNames = /\.(?:mp3|wav|flac|ogg|oga|opus|m4a|m4b|aac|aif|aiff)$/i

export function viewerKind(item: Pick<MediaViewerItem, 'name' | 'mime'>): ViewerKind {
  const mime = item.mime.toLowerCase().split(';')[0]
  if (mime === 'image/svg+xml') return 'text'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/') || mime === 'video/mp4' && /\.m4[ab]$/i.test(item.name)) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('text/') || /^application\/(?:[\w.+-]+\+)?(?:json|xml|yaml|toml|javascript)$/.test(mime)) return 'text'
  if (mime && mime !== 'application/octet-stream') return 'file'
  if (imageNames.test(item.name)) return 'image'
  if (videoNames.test(item.name)) return 'video'
  if (audioNames.test(item.name)) return 'audio'
  if (textNames.test(item.name)) return 'text'
  return 'file'
}

export function imageDecoderMime(item: Pick<MediaViewerItem, 'name' | 'mime'>) {
  const mime = item.mime.toLowerCase().split(';')[0]
  if (mime === 'image/apng' || mime === 'image/png' || /\.apng$/i.test(item.name)) return 'image/png'
  if (mime === 'image/gif' || /\.gif$/i.test(item.name)) return 'image/gif'
  if (mime === 'image/webp' || /\.webp$/i.test(item.name)) return 'image/webp'
  if (mime === 'image/avif' || /\.avif$/i.test(item.name)) return 'image/avif'
}

export function playbackTime(value: number) {
  const seconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
  const units = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  return (units[0] ? units : units.slice(1)).map((unit, index) => index ? String(unit).padStart(2, '0') : String(unit)).join(':')
}

export async function readPreviewBytes(response: Response, limit: number) {
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let truncated = false
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const available = limit - length
        if (available > 0) {
          const chunk = value.subarray(0, available)
          chunks.push(chunk)
          length += chunk.length
        }
        if (value.length > available) {
          truncated = true
          await reader.cancel()
          break
        }
      }
    } finally {
      reader.releaseLock()
    }
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  const total = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
  return { bytes, truncated: truncated || (total !== undefined && Number(total) > length) }
}

export function decodePreviewText(bytes: Uint8Array, truncated: boolean) {
  const utf16 = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : null
  const decoder = new TextDecoder(utf16 ?? 'utf-8', { fatal: true })
  const text = decoder.decode(bytes, { stream: truncated })
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error('Invalid text')
  return text
}
