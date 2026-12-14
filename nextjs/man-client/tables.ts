import { BUTTON, h } from './dom'
import { tableReordered } from './find'
import { t, tn } from './i18n'

/**
 * Live reference tables, such as ascii(7): a row lookup that marks and scrolls to
 * matching rows, and sortable columns with a way back to the manual's order. The
 * manual's rows are never hidden (fix 7), only marked or reordered.
 */
const MIN_ROWS = 8
const MATCH = 'bg-wash'

/** Sort decimal and hex values numerically, all other cells as text. */
export function sortKey(text: string): number | string {
  const value = text.trim()
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  if (/^0x[0-9a-f]+$/i.test(value)) return Number.parseInt(value.slice(2), 16)
  return value.toLowerCase()
}

export function compareKeys(a: number | string, b: number | string): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'number') return -1
  if (typeof b === 'number') return 1
  return a.localeCompare(b)
}

function liven(wrapper: HTMLElement, table: HTMLTableElement, index: number) {
  const body = table.tBodies[0]
  if (!body) return
  const original = [...body.rows]
  const label = t('table {n}', { n: index + 1 })
  const input = h('input', { type: 'search', class: 'bm-field max-w-56 py-1 text-sm', placeholder: t('Find a row'), 'aria-label': t('Find a row in {table}', { table: label }), autocomplete: 'off', spellcheck: 'false' })
  const count = h('span', { class: 'text-xs text-ink-3 tabular-nums', 'aria-live': 'polite' })
  const reset = h('button', { type: 'button', class: `${BUTTON.base} ${BUTTON.sm} ${BUTTON.ghost}`, hidden: true }, t('Original order'))
  wrapper.before(h('div', { class: 'bm-js mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 font-sans', 'data-bm-table-tools': true }, input, count, reset))

  let matches: HTMLTableRowElement[] = []
  let at = 0
  const focusMatch = () => matches[at]?.scrollIntoView({ block: 'nearest' })
  input.addEventListener('input', () => {
    const needle = input.value.trim().toLowerCase()
    matches = []
    for (const row of body.rows) {
      const hit = Boolean(needle) && (row.textContent ?? '').toLowerCase().includes(needle)
      row.classList.toggle(MATCH, hit)
      row.toggleAttribute('data-bm-row-match', hit)
      if (hit) matches.push(row)
    }
    at = 0
    count.textContent = needle ? tn('{count, plural, one {# row} other {# rows}}', matches.length, `${matches.length} ${matches.length === 1 ? 'row' : 'rows'}`) : ''
    focusMatch()
  })
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !matches.length) return
    e.preventDefault()
    at = (at + (e.shiftKey ? matches.length - 1 : 1)) % matches.length
    focusMatch()
  })

  const headers = [...(table.tHead?.rows[0]?.cells ?? [])]
  let sorted: { column: number; direction: 1 | -1 } | null = null
  const reorder = (rows: HTMLTableRowElement[]) => {
    const current = matches[at]
    body.append(...rows)
    matches = rows.filter((row) => row.hasAttribute('data-bm-row-match'))
    at = current ? matches.indexOf(current) : 0
    tableReordered()
  }
  const sortBy = (column: number) => {
    const direction: 1 | -1 = sorted?.column === column && sorted.direction === 1 ? -1 : 1
    sorted = { column, direction }
    const keyed = original.map((row) => ({ row, key: sortKey(row.cells[column]?.textContent ?? '') }))
    keyed.sort((a, b) => direction * compareKeys(a.key, b.key))
    reorder(keyed.map(({ row }) => row))
    headers.forEach((th, i) => th.setAttribute('aria-sort', i === column ? (direction === 1 ? 'ascending' : 'descending') : 'none'))
    reset.hidden = false
  }
  headers.forEach((th, column) => {
    const button = h('button', { type: 'button', class: 'font-semibold text-inherit underline decoration-rule-2 underline-offset-2 hover:text-accent', title: t('Sort by this column') })
    button.append(...th.childNodes)
    th.replaceChildren(button)
    th.setAttribute('aria-sort', 'none')
    button.addEventListener('click', () => sortBy(column))
  })
  reset.addEventListener('click', () => {
    reorder(original)
    sorted = null
    headers.forEach((th) => th.setAttribute('aria-sort', 'none'))
    reset.hidden = true
  })
}

export function initTables() {
  document.querySelectorAll<HTMLElement>('article .bm-manual .bm-tbl').forEach((wrapper, index) => {
    const table = wrapper.querySelector('table')
    if (table && (table.tBodies[0]?.rows.length ?? 0) >= MIN_ROWS) liven(wrapper, table, index)
  })
}
