import { expect, test } from 'bun:test'
import { autoPreviewDuration, canPreview } from '../src/drivePreview'

test('only automatically previews videos with known durations below 30 minutes', () => {
  expect(autoPreviewDuration(1799.99)).toBe(true)
  for (const duration of [1800, 1801, 0, -1, Infinity, NaN]) expect(autoPreviewDuration(duration)).toBe(false)
})

test('previews use the same media detection as the viewer', () => {
  expect(canPreview({ name: 'sticker.avif', mime: 'image/avif' })).toBe(true)
  expect(canPreview({ name: 'movie.mp4', mime: 'application/octet-stream' })).toBe(true)
  expect(canPreview({ name: 'example.svg', mime: 'image/svg+xml' })).toBe(false)
  expect(canPreview({ name: 'notes.txt', mime: 'text/plain' })).toBe(false)
})
