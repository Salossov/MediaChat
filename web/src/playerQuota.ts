export const playerQuotaUnits = [
  { id: 'B', ru: 'Б', power: 0 },
  { id: 'KiB', ru: 'КиБ', power: 10 },
  { id: 'MiB', ru: 'МиБ', power: 20 },
  { id: 'GiB', ru: 'ГиБ', power: 30 },
  { id: 'TiB', ru: 'ТиБ', power: 40 },
] as const

export type PlayerQuotaUnit = (typeof playerQuotaUnits)[number]['id']
export type PlayerQuotaDraft = { value: string; unit: PlayerQuotaUnit }

const maxBytes = BigInt(Number.MAX_SAFE_INTEGER)

export function playerQuotaBytes(draft: PlayerQuotaDraft): number | null {
  const input = draft.value.trim()
  if (input.length > 64 || !/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(input)) return null
  const [whole, fraction = ''] = input.replace(',', '.').split('.')
  const precision = 10n ** BigInt(fraction.length)
  const power = playerQuotaUnits.find(unit => unit.id === draft.unit)!.power
  const scaledBytes = BigInt(whole + fraction) << BigInt(power)
  if (scaledBytes > maxBytes * precision) return null
  return Number((scaledBytes + precision / 2n) / precision)
}

export function playerQuotaDraft(bytes: number, unit?: PlayerQuotaUnit, decimal = '.'): PlayerQuotaDraft {
  const value = BigInt(bytes)
  if (unit === undefined) {
    unit = 'B'
    for (const candidate of playerQuotaUnits) {
      const factor = 1n << BigInt(candidate.power)
      if (value >= factor && (value * 1000n) % factor === 0n) unit = candidate.id
    }
  }
  const power = playerQuotaUnits.find(candidate => candidate.id === unit)!.power
  const factor = 1n << BigInt(power)
  const whole = String(value / factor)
  const fraction = String((value % factor) * 5n ** BigInt(power)).padStart(power, '0').replace(/0+$/, '')
  return { value: fraction ? `${whole}${decimal}${fraction}` : whole, unit }
}
