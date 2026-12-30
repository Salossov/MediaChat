export type VideoContainer = 'mp4' | 'mkv' | 'webm'
export type VideoCodec = 'h264' | 'hevc' | 'av1' | 'vp9'
export type AudioCodec = 'aac' | 'opus'
export type VideoEngine = 'ffmpeg' | 'webcodecs'

export type ContainerMeta = {
  id: VideoContainer
  label: string
  ext: string
  mime: string
  ffmpegFormat: 'mp4' | 'matroska' | 'webm'
  codecs: readonly VideoCodec[]
}

export type CodecMeta = {
  id: VideoCodec
  label: string
  shortLabel: string
  engine: VideoEngine
  hint: string
}

export type ExportSpec = {
  container: VideoContainer
  codec: VideoCodec
  audioCodec: AudioCodec
  ext: string
  mime: string
  ffmpegFormat: 'mp4' | 'matroska' | 'webm'
  engine: VideoEngine
  label: string
  codecLabel: string
  audioLabel: string
}

export type CodecCapability = {
  supported: boolean
  codecString?: string
  reason?: string
}

export const VIDEO_CONTAINERS: Record<VideoContainer, ContainerMeta> = {
  mp4: {
    id: 'mp4',
    label: 'MP4',
    ext: 'mp4',
    mime: 'video/mp4',
    ffmpegFormat: 'mp4',
    codecs: ['h264', 'hevc', 'av1'],
  },
  mkv: {
    id: 'mkv',
    label: 'MKV',
    ext: 'mkv',
    mime: 'video/x-matroska',
    ffmpegFormat: 'matroska',
    codecs: ['h264', 'hevc', 'av1', 'vp9'],
  },
  webm: {
    id: 'webm',
    label: 'WebM',
    ext: 'webm',
    mime: 'video/webm',
    ffmpegFormat: 'webm',
    codecs: ['vp9', 'av1'],
  },
}

export const CONTAINER_ORDER: readonly VideoContainer[] = ['mp4', 'mkv', 'webm']

export const VIDEO_CODECS: Record<VideoCodec, CodecMeta> = {
  h264: {
    id: 'h264',
    label: 'H.264 (AVC)',
    shortLabel: 'H.264',
    engine: 'ffmpeg',
    hint: 'Встроенный FFmpeg (libx264), максимальная совместимость',
  },
  hevc: {
    id: 'hevc',
    label: 'HEVC (H.265)',
    shortLabel: 'HEVC',
    engine: 'webcodecs',
    hint: 'Через WebCodecs браузера и муксер FFmpeg',
  },
  av1: {
    id: 'av1',
    label: 'AV1',
    shortLabel: 'AV1',
    engine: 'webcodecs',
    hint: 'Через WebCodecs браузера и муксер FFmpeg',
  },
  vp9: {
    id: 'vp9',
    label: 'VP9',
    shortLabel: 'VP9',
    engine: 'ffmpeg',
    hint: 'Встроенный FFmpeg (libvpx-vp9)',
  },
}

export const HEVC_CODEC_CANDIDATES = [
  'hvc1.1.6.L93.B0',
  'hvc1.1.6.L120.B0',
  'hvc1.1.6.L123.B0',
  'hvc1.1.6.L150.B0',
  'hev1.1.6.L93.B0',
  'hev1.1.6.L120.B0',
  'hev1.1.6.L123.B0',
] as const

export const AV1_CODEC_CANDIDATES = [
  'av01.0.04M.08',
  'av01.0.05M.08',
  'av01.0.08M.08',
  'av01.0.09M.08',
  'av01.0.12M.08',
] as const

export function compatibleCodecs(container: VideoContainer): readonly VideoCodec[] {
  return VIDEO_CONTAINERS[container].codecs
}

export function isComboCompatible(container: VideoContainer, codec: VideoCodec): boolean {
  return VIDEO_CONTAINERS[container].codecs.includes(codec)
}

export function pickCompatibleCodec(container: VideoContainer, current: VideoCodec): VideoCodec {
  return isComboCompatible(container, current) ? current : VIDEO_CONTAINERS[container].codecs[0]
}

export function defaultAudioCodec(container: VideoContainer, codec: VideoCodec): AudioCodec {
  if (container === 'webm') return 'opus'
  if (container === 'mkv' && (codec === 'vp9' || codec === 'av1')) return 'opus'
  return 'aac'
}

export function resolveExportSpec(container: VideoContainer = 'mp4', codec: VideoCodec = 'h264'): ExportSpec {
  const safeContainer: VideoContainer = container in VIDEO_CONTAINERS ? container : 'mp4'
  const safeCodec = pickCompatibleCodec(safeContainer, codec in VIDEO_CODECS ? codec : 'h264')
  const meta = VIDEO_CONTAINERS[safeContainer]
  const codecMeta = VIDEO_CODECS[safeCodec]
  const audioCodec = defaultAudioCodec(safeContainer, safeCodec)
  return {
    container: safeContainer,
    codec: safeCodec,
    audioCodec,
    ext: meta.ext,
    mime: meta.mime,
    ffmpegFormat: meta.ffmpegFormat,
    engine: codecMeta.engine,
    label: meta.label,
    codecLabel: codecMeta.shortLabel,
    audioLabel: audioCodec === 'opus' ? 'Opus' : 'AAC',
  }
}

export function videoFilename(projectName: string, ext: string): string {
  const base = projectName.trim().replace(/[^\p{L}\p{N} _.-]/gu, '_') || 'Монтаж'
  const cleanExt = ext.replace(/^\.+/, '').toLowerCase() || 'mp4'
  return base + '.' + cleanExt
}

export function videoBitrate(codec: VideoCodec, width: number, height: number, fps: number): number {
  const pixelsPerSec = Math.max(1, width * height * fps)
  const bpp = codec === 'av1' ? 0.08 : codec === 'hevc' ? 0.1 : 0.14
  return Math.max(250_000, Math.min(24_000_000, Math.round(pixelsPerSec * bpp)))
}

export async function probeVideoEncoderSupport(
  codec: VideoCodec,
  width: number,
  height: number,
  fps: number,
): Promise<CodecCapability> {
  if (codec === 'h264' || codec === 'vp9') {
    return { supported: true, codecString: codec === 'h264' ? 'libx264' : 'libvpx-vp9' }
  }
  const encoder = (globalThis as { VideoEncoder?: typeof VideoEncoder }).VideoEncoder
  if (!encoder || typeof encoder.isConfigSupported !== 'function') {
    return {
      supported: false,
      reason: `Браузер не поддерживает WebCodecs для ${VIDEO_CODECS[codec].shortLabel}.`,
    }
  }
  const candidates = codec === 'hevc' ? HEVC_CODEC_CANDIDATES : AV1_CODEC_CANDIDATES
  const evenW = Math.max(16, Math.round(width / 2) * 2)
  const evenH = Math.max(16, Math.round(height / 2) * 2)
  const bitrate = videoBitrate(codec, evenW, evenH, fps)
  const modes: readonly HardwareAcceleration[] = ['prefer-hardware', 'no-preference', 'prefer-software']
  for (const mode of modes) {
    for (const codecString of candidates) {
      try {
        const config: VideoEncoderConfig = {
          codec: codecString,
          width: evenW,
          height: evenH,
          framerate: fps,
          bitrate,
          hardwareAcceleration: mode,
          ...(codec === 'hevc' ? { hevc: { format: 'annexb' } } : {}),
        } as VideoEncoderConfig
        const support = await encoder.isConfigSupported(config)
        if (support.supported) return { supported: true, codecString }
      } catch {
        // try next profile/level
      }
    }
  }
  return {
    supported: false,
    reason: codec === 'hevc'
      ? 'Кодек HEVC недоступен в этом браузере (нет аппаратного/WebCodecs-энкодера, а в FFmpeg WASM отсутствует libx265).'
      : 'Кодек AV1 недоступен в этом браузере (нет WebCodecs-энкодера AV1, а в FFmpeg WASM отсутствует энкодер AV1).',
  }
}
