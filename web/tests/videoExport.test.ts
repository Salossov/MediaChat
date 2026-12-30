import { describe, expect, it } from 'bun:test'
import {
  compatibleCodecs,
  defaultAudioCodec,
  isComboCompatible,
  pickCompatibleCodec,
  probeVideoEncoderSupport,
  resolveExportSpec,
  videoFilename,
} from '../src/videoExport'

describe('videoExport', () => {
  it('defines container/codec compatibility matrix accurately', () => {
    expect(compatibleCodecs('mp4')).toEqual(['h264', 'hevc', 'av1'])
    expect(compatibleCodecs('mkv')).toEqual(['h264', 'hevc', 'av1', 'vp9'])
    expect(compatibleCodecs('webm')).toEqual(['vp9', 'av1'])
    expect(isComboCompatible('mp4', 'vp9')).toBe(false)
    expect(isComboCompatible('webm', 'h264')).toBe(false)
    expect(isComboCompatible('mkv', 'hevc')).toBe(true)
    expect(isComboCompatible('mp4', 'av1')).toBe(true)
  })

  it('picks compatible fallback codec when switching containers', () => {
    expect(pickCompatibleCodec('mp4', 'vp9')).toBe('h264')
    expect(pickCompatibleCodec('webm', 'h264')).toBe('vp9')
    expect(pickCompatibleCodec('mkv', 'av1')).toBe('av1')
    expect(pickCompatibleCodec('mp4', 'hevc')).toBe('hevc')
  })

  it('resolves MIME, extension, ffmpeg muxer, engine, and audio codec', () => {
    expect(resolveExportSpec('mp4', 'h264')).toMatchObject({
      ext: 'mp4',
      mime: 'video/mp4',
      ffmpegFormat: 'mp4',
      audioCodec: 'aac',
      engine: 'ffmpeg',
    })
    expect(resolveExportSpec('mkv', 'hevc')).toMatchObject({
      ext: 'mkv',
      mime: 'video/x-matroska',
      ffmpegFormat: 'matroska',
      audioCodec: 'aac',
      engine: 'webcodecs',
    })
    expect(resolveExportSpec('mkv', 'av1')).toMatchObject({
      ext: 'mkv',
      mime: 'video/x-matroska',
      ffmpegFormat: 'matroska',
      audioCodec: 'opus',
      engine: 'webcodecs',
    })
    expect(resolveExportSpec('webm', 'vp9')).toMatchObject({
      ext: 'webm',
      mime: 'video/webm',
      ffmpegFormat: 'webm',
      audioCodec: 'opus',
      engine: 'ffmpeg',
    })
    expect(defaultAudioCodec('webm', 'av1')).toBe('opus')
  })

  it('sanitizes exported video filenames with exact extension', () => {
    expect(videoFilename('Закат у озера', 'mkv')).toBe('Закат у озера.mkv')
    expect(videoFilename('bad/name:*?', 'mp4')).toBe('bad_name___.mp4')
    expect(videoFilename('   ', '.webm')).toBe('Монтаж.webm')
  })

  it('reports FFmpeg-bundled codecs supported and gracefully reports missing WebCodecs in non-browser runtimes', async () => {
    expect((await probeVideoEncoderSupport('h264', 1280, 720, 30)).supported).toBe(true)
    expect((await probeVideoEncoderSupport('vp9', 1280, 720, 30)).supported).toBe(true)
    const hevc = await probeVideoEncoderSupport('hevc', 1280, 720, 30)
    expect(typeof hevc.supported).toBe('boolean')
    if (!hevc.supported) expect(hevc.reason).toBeTruthy()
  })
})
