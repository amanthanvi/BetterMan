import { getRanges, type TextRange } from '../lib/textRanges'

type MarkSpec = { find?: RegExp; option?: RegExp }
type Segment = { text: string; kind?: 'find' | 'opt' }

/** Merge the two ordered scans in one pass. Find wins over overlapping flags. */
export function markSegments(text: string, spec: MarkSpec): Segment[] {
  const find = spec.find ? getRanges(text, spec.find) : []
  const options = spec.option ? getRanges(text, spec.option) : []
  if (!find.length && !options.length) return [{ text }]
  const out: Segment[] = []
  let cursor = 0
  function append({ start, end }: TextRange, kind: 'find' | 'opt') {
    if (start > cursor) out.push({ text: text.slice(cursor, start) })
    out.push({ text: text.slice(start, end), kind })
    cursor = end
  }

  let i = 0
  for (const hit of find) {
    while (i < options.length && options[i]!.end <= hit.start) append(options[i++]!, 'opt')
    while (i < options.length && options[i]!.start < hit.end) i++
    append(hit, 'find')
  }
  while (i < options.length) append(options[i++]!, 'opt')
  if (cursor < text.length) out.push({ text: text.slice(cursor) })
  return out
}

// A code example is a single run so a query can cross syntax spans.
// Skip BetterMan's controls, including the changing live row count.
function textRuns(root: Element) {
  const runs: (Text | Element)[] = []
  function visit(parent: Element) {
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node instanceof Text) runs.push(node)
      else if (node instanceof Element && !node.matches('.bm-copy, [data-bm-table-tools], script, style')) {
        if (node.matches('.bm-code code')) runs.push(node)
        else visit(node)
      }
    }
  }
  visit(root)
  return runs
}

/** Index the static manual on the first search, and retain the original nodes for clearing. */
export function createHighlighter(root: Element) {
  let runs: ReturnType<typeof textRuns> | undefined
  const restore: (() => void)[] = []

  function apply(spec: MarkSpec): HTMLElement[] {
    for (const undo of restore) undo()
    restore.length = 0
    const matches: HTMLElement[] = []
    if (!spec.find && !spec.option) return matches

    runs ??= textRuns(root)
    for (const node of runs) {
      const segments = markSegments(node.textContent ?? '', spec)
      if (segments.length <= 1 && !segments[0]?.kind) continue

      const marked = document.createElement('span')
      for (const { text, kind } of segments) {
        if (!kind) {
          marked.append(text)
          continue
        }
        const mark = document.createElement('mark')
        mark.setAttribute(`data-bm-${kind}`, '')
        mark.className = `bm-mark bm-${kind}`
        mark.textContent = text
        if (kind === 'find') matches.push(mark)
        marked.append(mark)
      }
      if (node instanceof Text) {
        node.replaceWith(marked)
        restore.push(() => marked.replaceWith(node))
      } else {
        const syntax = [...node.childNodes]
        node.replaceChildren(marked)
        restore.push(() => node.replaceChildren(...syntax))
      }
    }
    return matches
  }

  // Sorting a live table moves entire rows, including their marks. Leave them in place.
  function reorder() {
    runs = undefined
    return [...root.querySelectorAll<HTMLElement>('mark[data-bm-find]')]
  }

  return { apply, reorder }
}
