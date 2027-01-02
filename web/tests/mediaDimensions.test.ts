import { describe, expect, it } from 'bun:test'
import {
  EMOTE_LIMITS,
  adjustLinkedDimension,
  clampDimensions,
  fitAspectWithin,
  fitWithin,
  previewBoxSize,
  resolveKindSwitch,
  validateDimensions,
} from '../src/mediaDimensions'

describe('mediaDimensions', () => {
  it('enforces MediaChat backend kind-specific max bounds', () => {
    expect(EMOTE_LIMITS.emoji.max).toBe(128)
    expect(EMOTE_LIMITS.sticker.max).toBe(512)
    expect(validateDimensions(128, 96, 'emoji', 1).valid).toBe(true)
    expect(validateDimensions(129, 96, 'emoji', 1).valid).toBe(false)
    expect(validateDimensions(512, 256, 'sticker', 1).valid).toBe(true)
    expect(validateDimensions(513, 256, 'sticker', 1).valid).toBe(false)
  })

  it('limits frame counts by kind independently of uncompressed pixel count', () => {
    expect(validateDimensions(100, 100, 'sticker', 120).valid).toBe(true)
    expect(validateDimensions(128, 128, 'emoji', 121).valid).toBe(false)
    expect(validateDimensions(512, 512, 'sticker', 1800).valid).toBe(true)
    expect(validateDimensions(512, 512, 'sticker', 1801).valid).toBe(false)
    expect(validateDimensions(512, 512, 'sticker', 0).valid).toBe(false)
    expect(validateDimensions(0, 64, 'emoji', 1).valid).toBe(false)
    expect(validateDimensions(64.5, 64, 'emoji', 1).valid).toBe(false)
  })

  it('switches to default preset when not customized, preserves valid custom dimensions, and clamps proportionally when exceeding limit', () => {
    expect(resolveKindSwitch(256, 256, 'emoji', false)).toEqual({
      width: 96,
      height: 96,
      clamped: false,
      preserved: false,
    })
    expect(resolveKindSwitch(100, 80, 'emoji', true)).toEqual({
      width: 100,
      height: 80,
      clamped: false,
      preserved: true,
    })
    expect(resolveKindSwitch(400, 200, 'emoji', true)).toEqual({
      width: 128,
      height: 64,
      clamped: true,
      preserved: false,
    })
    expect(resolveKindSwitch(96, 64, 'sticker', true)).toEqual({
      width: 96,
      height: 64,
      clamped: false,
      preserved: true,
    })
  })

  it('adjusts linked and unlinked custom dimensions within kind limits', () => {
    expect(adjustLinkedDimension('width', 256, 200, 100, 'sticker', true)).toEqual({
      width: 256,
      height: 128,
      clamped: false,
    })
    expect(adjustLinkedDimension('width', 200, 100, 100, 'emoji', true)).toEqual({
      width: 128,
      height: 128,
      clamped: true,
    })
    expect(adjustLinkedDimension('height', 100, 128, 64, 'emoji', false)).toEqual({
      width: 128,
      height: 100,
      clamped: false,
    })
  })

  it('computes fitWithin, aspect presets, clampDimensions, and preview box accurately', () => {
    expect(fitWithin(1920, 1080, 512)).toEqual({ width: 512, height: 288 })
    expect(fitWithin(100, 50, 512)).toEqual({ width: 100, height: 50 })
    expect(fitAspectWithin(16 / 9, 256, 512)).toEqual({ width: 256, height: 144 })
    expect(fitAspectWithin(16 / 9, 256, 128)).toEqual({ width: 128, height: 72 })
    expect(clampDimensions(640, 320, 'sticker')).toEqual({ width: 512, height: 256, clamped: true })
    expect(previewBoxSize(256, 128, 384)).toEqual({ width: 384, height: 192 })
    expect(previewBoxSize(64, 128, 384)).toEqual({ width: 192, height: 384 })
  })
})
