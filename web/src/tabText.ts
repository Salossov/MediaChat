export type TabTextStyle = { color?: string; fontWeight?: number; fontStyle?: string; textDecoration?: string }

export function tabTextRuns(value: string) {
  const runs: Array<{ text: string; style: TabTextStyle }> = []
  const layers: Array<{ tag: string; color?: string }> = []
  let offset = 0
  function append(end: number) {
    if (end === offset) return
    const active = new Set(layers.map(layer => layer.tag))
    runs.push({ text: value.slice(offset, end), style: {
      color: layers[layers.map(layer => layer.tag).lastIndexOf('color')]?.color,
      fontWeight: active.has('b') ? 700 : undefined,
      fontStyle: active.has('i') ? 'italic' : undefined,
      textDecoration: [active.has('u') && 'underline', active.has('s') && 'line-through'].filter(Boolean).join(' ') || undefined,
    } })
  }
  for (const match of value.matchAll(/\[(?:([bius])|color=(#[a-f\d]{6})|\/(b|i|u|s|color))\]/gi)) {
    const [, format, color, closing] = match
    const closeIndex = closing ? layers.map(layer => layer.tag).lastIndexOf(closing.toLowerCase()) : -1
    if (closing && closeIndex < 0) continue
    append(match.index)
    if (closing) layers.splice(closeIndex, 1)
    else layers.push({ tag: format?.toLowerCase() ?? 'color', color })
    offset = match.index + match[0].length
  }
  append(value.length)
  return runs
}
