import { singleKeyShortcutsBlocked } from '../lib/dom'
import { getScrollBehavior, scrollElementIntoView } from '../lib/scroll'
import { findPattern } from '../lib/textRanges'
import { h, ICON_BUTTON, icons } from './dom'
import { t } from './i18n'
import { createHighlighter } from './marks'

const FIND_DEBOUNCE_MS = 150
const EXIT_MS = 150
const ACTIVE = 'bm-find-active'

// The results and cursor outlive the bar: n and N resume the last completed search.
let highlighter: ReturnType<typeof createHighlighter> | undefined
let option: RegExp | undefined
let query = ''
let matches: HTMLElement[] = []
let index = 0

let bar: ReturnType<typeof buildBar> | undefined
let previouslyFocused: Element | null = null
let debounce = 0
let unmountTimer = 0

function renderCount() {
  if (!bar) return
  const { count, status, prev, next } = bar
  const total = matches.length
  const ready = !debounce && total > 0
  prev.disabled = next.disabled = !ready
  if (ready) {
    count.textContent = `${index + 1}/${total}`
    status.textContent = t('Match {index} of {count}', { index: index + 1, count: total })
  } else {
    const message = debounce ? t('Searching') : query.length >= 2 ? t('No matches') : ''
    count.textContent = debounce ? '…' : message
    status.textContent = message
  }
}

function highlight() {
  matches = highlighter?.apply({ find: findPattern(query), option }) ?? []
}

/** Flags can change the markup, but never the order or number of Find hits. */
export function highlightOption(pattern: RegExp | undefined) {
  const active = matches[index]?.classList.contains(ACTIVE)
  option = pattern
  highlight()
  if (active) matches[index]?.classList.add(ACTIVE)
}

/** Keep the same occurrence selected when a reference table changes order. */
export function tableReordered() {
  if (!highlighter) return
  const current = matches[index]
  matches = highlighter.reorder()
  index = current ? matches.indexOf(current) : 0
  renderCount()
}

function move(delta: number) {
  if (!matches.length) return
  matches[index]?.classList.remove(ACTIVE)
  index = (index + delta + matches.length) % matches.length
  const mark = matches[index]!
  mark.classList.add(ACTIVE)
  scrollElementIntoView(mark, { behavior: getScrollBehavior(), block: 'center' })
  renderCount()
}

function applyQuery(backwards = false) {
  window.clearTimeout(debounce)
  debounce = 0
  query = bar!.input.value.trim()
  highlight()
  index = 0
  if (matches.length) move(backwards ? -1 : 0)
  else renderCount()
}

function buildBar() {
  const input = h('input', {
    name: 'bm-find',
    placeholder: t('Find in page…'),
    class: 'bm-field h-10 min-w-0 flex-1 text-[1rem] text-ink max-sm:h-8 sm:text-base',
    'aria-label': t('Find in page'),
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
  })
  const count = h('span', { class: 'text-sm leading-tight text-ink-2 tabular-nums max-sm:col-start-1 max-sm:row-start-2 max-sm:mt-1 sm:mx-3', 'aria-hidden': 'true' })
  const status = h('span', { 'aria-live': 'polite', 'aria-atomic': 'true', class: 'sr-only' })
  const button = (label: string, icon: Element) =>
    h('button', { type: 'button', class: `${ICON_BUTTON} max-sm:row-span-2 max-sm:size-11`, 'aria-label': label, title: label }, icon)
  const prev = button(t('Previous match'), icons.chevron('size-4 rotate-180'))
  const next = button(t('Next match'), icons.chevron())
  const close = button(t('Close find'), icons.close())
  const root = h('div', { 'data-bm-findbar': true }, input, count, status, prev, next, close)

  input.addEventListener('input', () => {
    window.clearTimeout(debounce)
    debounce = 0
    const draft = input.value.trim()
    if (draft === query) {
      matches[index]?.classList.add(ACTIVE)
    } else if (draft.length < 2) {
      applyQuery()
      return
    } else {
      matches[index]?.classList.remove(ACTIVE)
      debounce = window.setTimeout(applyQuery, FIND_DEBOUNCE_MS)
    }
    renderCount()
  })
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return
    e.preventDefault()
    if (debounce) applyQuery(e.shiftKey)
    else move(e.shiftKey ? -1 : 1)
  })
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return
    e.preventDefault()
    closeFind()
  })
  prev.addEventListener('click', () => move(-1))
  next.addEventListener('click', () => move(1))
  close.addEventListener('click', closeFind)
  return { root, input, count, status, prev, next }
}

export function openFind() {
  window.clearTimeout(unmountTimer)
  bar ??= buildBar()
  const { root, input } = bar
  if (!root.isConnected || root.inert) {
    previouslyFocused = document.activeElement
    root.inert = false
    root.className = 'fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-30 grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center border border-rule-2 bg-raised py-1.5 pl-3 pr-1.5 shadow-overlay bm-rise-in sm:inset-x-auto sm:bottom-auto sm:right-4 sm:top-[4.25rem] sm:flex sm:w-[25rem]'
    document.body.append(root)
    matches[index]?.classList.add(ACTIVE)
    renderCount()
  }
  input.focus()
  input.select()
}

function closeFind() {
  if (!bar) return
  const { root, input } = bar
  // Escape discards a pending edit. It must not scroll the page after the bar closes.
  window.clearTimeout(debounce)
  debounce = 0
  input.value = query
  matches[index]?.classList.remove(ACTIVE)
  root.inert = true
  root.classList.replace('bm-rise-in', 'bm-rise-out')
  root.classList.add('motion-reduce:invisible')
  if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus({ preventScroll: true })
  unmountTimer = window.setTimeout(() => root.remove(), EXIT_MS)
}

export function initFind() {
  const manual = document.querySelector('article .bm-manual')
  if (manual) highlighter = createHighlighter(manual)
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.key !== 'n' && e.key !== 'N')) return
    if (!matches.length || debounce || singleKeyShortcutsBlocked(document)) return
    e.preventDefault()
    move(e.key === 'n' ? 1 : -1)
  })
}
