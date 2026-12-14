export type TextRange = { start: number; end: number }

export function getRanges(text: string, regex: RegExp): TextRange[] {
  const ranges: TextRange[] = []
  regex.lastIndex = 0
  while (true) {
    const m = regex.exec(text)
    if (!m || m.index == null) break
    const start = m.index
    const end = start + m[0].length
    if (end > start) ranges.push({ start, end })
    if (!m[0].length) regex.lastIndex += 1
  }
  return ranges
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Search results and Find both mark literal queries of at least two characters. */
export function findPattern(query: string): RegExp | undefined {
  const text = query.trim()
  return text.length >= 2 ? new RegExp(escapeRegExp(text), 'gi') : undefined
}
