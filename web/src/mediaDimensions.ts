export type EmoteKind = 'sticker' | 'emoji'
export type AspectPreset = 'source' | '16:9' | '1:1' | '4:3' | '16:10'

export const ASPECT_PRESETS: readonly AspectPreset[] = ['source', '16:9', '1:1', '4:3', '16:10']
export const MAX_ANIM_FRAMES = 120
export const MAX_PIXELS = 16_777_216

export const EMOTE_LIMITS: Record<EmoteKind, { min: number, max: number, defaultSize: number, presets: readonly number[] }> = {
  sticker: { min: 1, max: 512, defaultSize: 256, presets: [128, 256, 512] },
  emoji: { min: 1, max: 128, defaultSize: 96, presets: [64, 96, 128] },
}

export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function fitWithin(width: number, height: number, max: number): { width: number, height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || max <= 0) {
    return { width: 1, height: 1 }
  }
  const scale = Math.min(1, max / Math.max(width, height))
  return {
    width: Math.max(1, Math.min(max, Math.round(width * scale))),
    height: Math.max(1, Math.min(max, Math.round(height * scale))),
  }
}

export function presetAspectRatio(preset: AspectPreset, sourceWidth?: number, sourceHeight?: number): number | null {
  if (preset === 'source') {
    if (sourceWidth && sourceHeight && sourceWidth > 0 && sourceHeight > 0) {
      return sourceWidth / sourceHeight
    }
    return null
  }
  const [w, h] = preset.split(':').map(Number)
  return w > 0 && h > 0 ? w / h : null
}

export function fitAspectWithin(ratio: number, targetMax: number, kindMax: number): { width: number, height: number } {
  const max = Math.max(1, Math.min(targetMax, kindMax))
  if (!Number.isFinite(ratio) || ratio <= 0) return { width: max, height: max }
  if (ratio >= 1) {
    const width = max
    const height = Math.max(1, Math.min(kindMax, Math.round(width / ratio)))
    return { width, height }
  }
  const height = max
  const width = Math.max(1, Math.min(kindMax, Math.round(height * ratio)))
  return { width, height }
}

export function clampDimensions(
  width: number,
  height: number,
  kind: EmoteKind,
): { width: number, height: number, clamped: boolean } {
  const { min, max } = EMOTE_LIMITS[kind]
  const rw = Number.isFinite(width) && width > 0 ? Math.round(width) : min
  const rh = Number.isFinite(height) && height > 0 ? Math.round(height) : min
  if (rw >= min && rw <= max && rh >= min && rh <= max) {
    return { width: rw, height: rh, clamped: false }
  }
  const scale = Math.min(1, max / Math.max(rw, rh))
  return {
    width: clampInt(rw * scale, min, max),
    height: clampInt(rh * scale, min, max),
    clamped: true,
  }
}

export function adjustLinkedDimension(
  axis: 'width' | 'height',
  raw: number,
  currentWidth: number,
  currentHeight: number,
  kind: EmoteKind,
  lockAspect: boolean,
  ratioOverride?: number | null,
): { width: number, height: number, clamped: boolean } {
  const { min, max } = EMOTE_LIMITS[kind]
  const validRaw = Number.isFinite(raw) ? Math.round(raw) : (axis === 'width' ? currentWidth : currentHeight)
  const clampedAxis = Math.min(max, Math.max(min, validRaw))
  let axisClamped = validRaw !== clampedAxis

  if (!lockAspect) {
    return {
      width: axis === 'width' ? clampedAxis : clampInt(currentWidth, min, max),
      height: axis === 'height' ? clampedAxis : clampInt(currentHeight, min, max),
      clamped: axisClamped,
    }
  }

  const ratio = ratioOverride && Number.isFinite(ratioOverride) && ratioOverride > 0
    ? ratioOverride
    : (currentWidth > 0 && currentHeight > 0 ? currentWidth / currentHeight : 1)

  if (axis === 'width') {
    let w = clampedAxis
    let h = Math.round(w / ratio)
    if (h > max) {
      h = max
      w = Math.round(h * ratio)
      axisClamped = true
    } else if (h < min) {
      h = min
    }
    return { width: clampInt(w, min, max), height: clampInt(h, min, max), clamped: axisClamped }
  }

  let h = clampedAxis
  let w = Math.round(h * ratio)
  if (w > max) {
    w = max
    h = Math.round(w / ratio)
    axisClamped = true
  } else if (w < min) {
    w = min
  }
  return { width: clampInt(w, min, max), height: clampInt(h, min, max), clamped: axisClamped }
}

export function resolveKindSwitch(
  currentWidth: number,
  currentHeight: number,
  nextKind: EmoteKind,
  customized: boolean,
): { width: number, height: number, clamped: boolean, preserved: boolean } {
  const next = EMOTE_LIMITS[nextKind]
  if (!customized) {
    return { width: next.defaultSize, height: next.defaultSize, clamped: false, preserved: false }
  }
  const fitted = clampDimensions(currentWidth, currentHeight, nextKind)
  return { ...fitted, preserved: !fitted.clamped }
}

export function validateDimensions(
  width: number,
  height: number,
  kind: EmoteKind,
  frameCount: number,
): { valid: boolean, error?: string } {
  const { min, max } = EMOTE_LIMITS[kind]
  const label = kind === 'emoji' ? 'эмодзи' : 'стикера'
  if (!Number.isInteger(width) || !Number.isInteger(height)) {
    return { valid: false, error: 'Укажите целые значения ширины и высоты.' }
  }
  if (width < min || height < min) {
    return { valid: false, error: 'Ширина и высота должны быть не меньше 1 px.' }
  }
  if (width > max || height > max) {
    return { valid: false, error: `Для ${label} допустим размер до ${max} × ${max} px.` }
  }
  if (frameCount > MAX_ANIM_FRAMES) {
    return { valid: false, error: `Слишком много кадров (${frameCount}). Максимум для наборов — ${MAX_ANIM_FRAMES}.` }
  }
  if (frameCount * width * height > MAX_PIXELS) {
    return { valid: false, error: 'Уменьшите размер, частоту или длительность. Превышен лимит 16 Мп на все кадры.' }
  }
  return { valid: true }
}

export function previewBoxSize(width: number, height: number, max = 384): { width: number, height: number } {
  const w = Number.isFinite(width) && width > 0 ? width : max
  const h = Number.isFinite(height) && height > 0 ? height : max
  const scale = max / Math.max(w, h)
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  }
}
