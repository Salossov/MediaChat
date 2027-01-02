import { expect, test } from 'bun:test'
import { decodePreviewText, imageDecoderMime, playbackTime, readPreviewBytes, viewerKind } from '../src/mediaViewer'

test('recognizes audio, images and text even when the disk stored a generic content type', () => {
  const generic = 'application/octet-stream'
  expect(viewerKind({ name: 'config.toml', mime: generic })).toBe('text')
  expect(viewerKind({ name: 'animation.gif', mime: generic })).toBe('image')
  expect(viewerKind({ name: 'recording.m4a', mime: 'video/mp4' })).toBe('audio')
  expect(viewerKind({ name: 'profile.json', mime: 'application/ld+json; charset=UTF-8' })).toBe('text')
  expect(viewerKind({ name: 'image.svg', mime: 'image/svg+xml' })).toBe('text')
  expect(viewerKind({ name: 'archive.zip', mime: generic })).toBe('file')
  expect(imageDecoderMime({ name: 'animation.apng', mime: 'image/apng' })).toBe('image/png')
  expect(playbackTime(3671)).toBe('1:01:11')
})

test('bounds the text preview even when the server ignores the range', async () => {
  const maxBytes = 4
  const bounded = await readPreviewBytes(new Response('два буквы'), maxBytes)
  expect(bounded.bytes.byteLength).toBe(maxBytes)
  expect(bounded.truncated).toBe(true)
  expect(decodePreviewText(bounded.bytes, true)).toBe('дв')

  const range = await readPreviewBytes(new Response('два', { status: 206, headers: { 'Content-Range': 'bytes 0-5/24' } }), 6)
  expect(range.truncated).toBe(true)
  expect(decodePreviewText(range.bytes, true)).toBe('два')
  expect(decodePreviewText(new Uint8Array([0xd0, 0xb4, 0xd0]), true)).toBe('д')
  expect(() => decodePreviewText(new Uint8Array([0, 1, 2]), false)).toThrow()
})
