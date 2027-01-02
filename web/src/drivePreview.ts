import { viewerKind, type MediaViewerItem } from './mediaViewer'

export function canPreview(item: Pick<MediaViewerItem, 'name' | 'mime'>) {
  const kind = viewerKind(item)
  return kind === 'image' || kind === 'video'
}

export function autoPreviewDuration(seconds: number) {
  return Number.isFinite(seconds) && seconds > 0 && seconds < 30 * 60
}

function waitFor(element: HTMLElement, event: string, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      element.removeEventListener(event, ready)
      element.removeEventListener('error', fail)
      signal.removeEventListener('abort', fail)
    }
    const ready = () => { cleanup(); resolve() }
    const fail = () => { cleanup(); reject(signal.reason ?? new Error('Браузер не смог открыть файл.')) }
    element.addEventListener(event, ready)
    element.addEventListener('error', fail)
    signal.addEventListener('abort', fail, { once: true })
  })
}

function draw(source: HTMLVideoElement | HTMLImageElement, width: number, height: number) {
  if (!width || !height) throw new Error('Нет изображения для превью.')
  const scale = Math.min(1, 320 / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d')!
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  return context
}

function dark(context: CanvasRenderingContext2D) {
  const { width, height } = context.canvas
  const data = context.getImageData(0, 0, width, height).data
  let lit = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] + data[i + 1] + data[i + 2] > 72) lit++
  }
  return lit < width * height * .04
}

function encode(context: CanvasRenderingContext2D) {
  return new Promise<Blob>((resolve, reject) => {
    context.canvas.toBlob(blob => {
      if (blob && blob.size <= 512 * 1024) resolve(blob)
      else reject(new Error('Не удалось сжать превью.'))
    }, 'image/webp', .82)
  })
}

export async function renderDrivePreview(item: MediaViewerItem, url: string, automatic: boolean, signal: AbortSignal) {
  if (viewerKind(item) === 'image') {
    const image = new Image()
    try {
      const loaded = waitFor(image, 'load', signal)
      image.src = url
      await loaded
      return await encode(draw(image, image.naturalWidth, image.naturalHeight))
    } finally { image.removeAttribute('src') }
  }
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'metadata'
  try {
    const loaded = waitFor(video, 'loadedmetadata', signal)
    video.src = url
    await loaded
    if (automatic && !autoPreviewDuration(video.duration)) return
    const duration = Number.isFinite(video.duration) ? video.duration : 0
    const times = duration > 0 ? [Math.min(5, duration * .1), duration * .4, duration * .75] : [0]
    for (const time of times) {
      if (time > 0) {
        const seeked = waitFor(video, 'seeked', signal)
        video.currentTime = time
        await seeked
      }
      if (video.readyState < 2) {
        video.preload = 'auto'
        await waitFor(video, 'loadeddata', signal)
      }
      const frame = draw(video, video.videoWidth, video.videoHeight)
      if (time === times.at(-1) || !dark(frame)) return await encode(frame)
    }
  } finally {
    video.removeAttribute('src')
    video.load()
  }
}
