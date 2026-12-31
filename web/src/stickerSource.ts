const STICKER_IMAGE_MIMES = new Set([
  'image/png',
  'image/apng',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'image/gif',
])

const STICKER_IMAGE_EXTENSIONS = /\.(png|apng|jpe?g|webp|avif|gif)$/i

export function isStickerImageSource(mime: string | null | undefined, name: string | null | undefined): boolean {
  const normalized = (mime || '').toLowerCase()
  if (normalized && normalized !== 'application/octet-stream') return STICKER_IMAGE_MIMES.has(normalized)
  return STICKER_IMAGE_EXTENSIONS.test(name || '')
}

async function gifFirstFrameToPng(file: File): Promise<File> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('Не удалось прочитать GIF для стикера.')
  }
  try {
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, bitmap.width)
    canvas.height = Math.max(1, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Не удалось подготовить изображение для стикера.')
    context.drawImage(bitmap, 0, 0)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => result ? resolve(result) : reject(new Error('Не удалось подготовить изображение для стикера.')), 'image/png')
    })
    const base = file.name.replace(/\.[^.]+$/, '') || 'sticker'
    return new File([blob], base + '.png', { type: 'image/png' })
  } finally {
    bitmap.close?.()
  }
}

function inferStickerMime(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'png' || ext === 'apng') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'avif') return 'image/avif'
  if (ext === 'gif') return 'image/gif'
  return 'image/png'
}

export async function prepareStickerSource(file: File): Promise<File> {
  const mime = (file.type || '').toLowerCase()
  if (mime === 'image/gif' || /\.gif$/i.test(file.name)) {
    return gifFirstFrameToPng(file)
  }
  let name = file.name || 'sticker.png'
  if (/\.apng$/i.test(name)) name = name.replace(/\.apng$/i, '.png')
  const nextMime = mime.startsWith('image/') ? mime : inferStickerMime(name)
  if (name !== file.name || nextMime !== file.type) {
    return new File([file], name, { type: nextMime })
  }
  return file
}

export async function fetchImageFile(url: string, fallbackName: string, fallbackMime?: string): Promise<File> {
  let response: Response
  try {
    response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      mode: 'same-origin',
    })
  } catch {
    throw new Error('Не удалось загрузить изображение.')
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.error === 'string' ? body.error : `Не удалось загрузить изображение (${response.status}).`)
  }
  const blob = await response.blob()
  const mime = blob.type || fallbackMime || 'image/png'
  const name = fallbackName || 'sticker.png'
  return new File([blob], name, { type: mime })
}
