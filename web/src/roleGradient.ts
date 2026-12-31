export type RoleGradientStop = { color: string; position: number }

export const MAX_ROLE_GRADIENT_STOPS = 7
export const ROLE_COLOR_PATTERN = /^#[0-9a-f]{6}$/i

export function validRoleGradient(stops: unknown): stops is RoleGradientStop[] {
  return Array.isArray(stops) && stops.length >= 2 && stops.length <= MAX_ROLE_GRADIENT_STOPS
    && stops.every((stop, index) => stop != null && typeof stop.color === 'string'
      && ROLE_COLOR_PATTERN.test(stop.color) && Number.isInteger(stop.position)
      && stop.position >= 0 && stop.position <= 100
      && (index === 0 ? stop.position === 0 : stop.position > stops[index - 1].position)
      && (index !== stops.length - 1 || stop.position === 100))
}

export function sampleRoleColor(stops: readonly RoleGradientStop[], percent: number, brightness = 1): string {
  if (!stops.length) stops = [{ color: '#ffffff', position: 0 }]
  const first = stops[0]!
  const last = stops[stops.length - 1]!
  const at = Math.max(first.position, Math.min(last.position, percent))
  const rightIndex = stops.findIndex(stop => stop.position >= at)
  const right = stops[rightIndex] ?? last
  const left = stops[rightIndex - 1] ?? first
  const progress = left.position === right.position ? 0 : (at - left.position) / (right.position - left.position)
  const leftRgb = Number.parseInt(left.color.slice(1), 16)
  const rightRgb = Number.parseInt(right.color.slice(1), 16)
  const channels = [16, 8, 0].map(shift => {
    const from = (leftRgb >> shift) & 255
    const to = (rightRgb >> shift) & 255
    return Math.max(0, Math.min(255, Math.round((from + (to - from) * progress) * brightness)))
  })
  return `#${channels.map(channel => channel.toString(16).padStart(2, '0')).join('')}`
}
