export type RenderClip = {
  file: File
  kind: 'video' | 'image'
  at: number
  start: number
  duration: number
  speed: number
  volume: number
  zoom: number
  x: number
  y: number
  rotation: number
  flip: boolean
  fill: boolean
  brightness: number
  contrast: number
  saturation: number
}

import type { AudioCodec, VideoCodec, VideoContainer } from './videoExport'

export type RenderJob = {
  width: number
  height: number
  fps: number
  container?: VideoContainer
  videoCodec?: VideoCodec
  audioCodec?: AudioCodec
  clips: RenderClip[]
  audio: { file: File, at: number, start: number, duration: number, volume: number }[]
  overlays: { file: File, at: number, duration: number }[]
}

export type RenderRequest =
  | { renderProject: RenderJob }
  | { proxyMedia: File }

declare global {
  var mediaWorkerSource: string
}

let codecsLoading: Promise<void> | undefined

async function ensureCodecs() {
  if (globalThis.mediaWorkerSource) return
  if (!codecsLoading) codecsLoading = new Promise((resolve, reject) => {
    const doc = (globalThis as any).document
    if (!doc) return reject(new Error('Экспорт доступен в браузере MediaChat.'))
    const script = doc.createElement('script')
    script.src = new URL('generated/codecs.js', doc.baseURI).href
    script.onload = () => globalThis.mediaWorkerSource ? resolve() : reject(new Error('Не удалось загрузить локальный видеокодек.'))
    script.onerror = () => reject(new Error('Не удалось загрузить локальный видеокодек.'))
    doc.head.append(script)
  })
  try { await codecsLoading } catch (error) {
    codecsLoading = undefined
    throw error
  }
}

function runWorker<T extends Blob>(request: RenderRequest, status: (message: string) => void, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const source = globalThis.mediaWorkerSource
    if (!source) return reject(new Error('Локальный видеокодек не загружен.'))
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const worker = new Worker(url)
    URL.revokeObjectURL(url)
    let settled = false
    const finish = (error?: Error, blob?: Blob) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      worker.terminate()
      if (error) reject(error)
      else if (blob) resolve(blob as T)
      else reject(new Error('Экспорт не вернул файл.'))
    }
    const abort = () => finish(new DOMException('Экспорт отменен.', 'AbortError'))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    worker.onmessage = ({ data }: MessageEvent<{ status?: string, failure?: string, result?: Blob, ext?: string }>) => {
      if (data.status) status(data.status)
      else if (data.failure) finish(new Error(data.failure))
      else if (data.result) finish(undefined, data.result)
    }
    worker.onerror = event => finish(new Error(event.message || 'Ошибка видеокодека.'))
    worker.postMessage(request)
  })
}

export async function renderProject(job: RenderJob, status: (message: string) => void, signal: AbortSignal): Promise<Blob> {
  await ensureCodecs()
  return runWorker<Blob>({ renderProject: job }, status, signal)
}

export async function proxyMedia(file: File, signal: AbortSignal): Promise<Blob> {
  await ensureCodecs()
  return runWorker<Blob>({ proxyMedia: file }, () => {}, signal)
}
