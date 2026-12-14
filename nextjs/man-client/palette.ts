import { paletteItems, paletteStatus, watchPaletteHistory, type PaletteHistory, type PaletteItem } from '../components/palette/items'
import { CLOSE, DETAIL, LABEL, ROW } from '../components/palette/rowClasses'
import { trackEvent } from '../lib/analytics'
import { paletteContext, requestPalette, type PaletteReply } from '../lib/paletteSearch'
import { h, kbd } from './dom'
import { t, tn, urlLang } from './i18n'
import { createOverlay, type Overlay } from './overlay'
import { cycleTheme, preferredDistro, showNavigating, urlDistro } from './state'
import { tocItems } from './toc'

let overlay: Overlay | null = null
let input: HTMLInputElement
let modeHint: HTMLElement
let live: HTMLElement
let status: HTMLElement
let list: HTMLElement
let items: PaletteItem[] = []
let history: PaletteHistory
let stopWatching: () => void
let activeIndex = 0
let reply: PaletteReply | undefined
let cancelSearch: (() => void) | undefined

function context() {
  const distro = urlDistro()
  return paletteContext(input.value, distro ?? 'debian', distro, urlLang())
}

function navigate(href: string) {
  overlay?.close()
  const target = new URL(href, window.location.href)
  const edition = target.searchParams.get('distro') ?? preferredDistro()
  // The fragment handler scrolls to headings and selects option rows, even
  // when the reader reopens the same result.
  const samePage = edition === (urlDistro() ?? 'debian') &&
    target.pathname.toLowerCase() === window.location.pathname.toLowerCase()
  if (target.hash && (href.startsWith('#') || samePage)) {
    if (window.location.hash === target.hash) window.dispatchEvent(new HashChangeEvent('hashchange'))
    else window.location.hash = target.hash
    return
  }
  showNavigating()
  window.location.assign(href)
}

function reset() {
  history = { ...history, recent: [] }
  input.value = ''
  activeIndex = 0
  update()
}

/** Arrow keys and hover only change selection. Replacing the list loses the pointer target. */
function select(index: number, scroll: boolean) {
  const old = list.children[activeIndex]
  old?.setAttribute('aria-selected', 'false')
  activeIndex = index
  const row = list.children[index]
  if (!row) {
    input.removeAttribute('aria-activedescendant')
    return
  }
  row.setAttribute('aria-selected', 'true')
  input.setAttribute('aria-activedescendant', row.id)
  if (scroll) row.scrollIntoView({ block: 'nearest' })
}

function update(ctx = context()) {
  items = paletteItems(ctx, reply, history, { t, navigate, cycleTheme, reset, headings: tocItems })
  const { mode } = ctx
  const { message, announcement } = paletteStatus(ctx, reply, items.length, t, tn)
  modeHint.textContent = mode === 'actions' ? t('Actions') : mode === 'headings' ? t('Headings') : ''
  modeHint.hidden = mode === 'search'
  status.textContent = message
  status.hidden = !message
  live.textContent = announcement
  input.setAttribute('aria-expanded', String(items.length > 0))

  list.replaceChildren(
    ...items.map((item, index) => {
      const row = h(
        'div',
        {
          id: `bm-palette-option-${index}`,
          role: 'option',
          'aria-selected': 'false',
          tabindex: -1,
          class: ROW,
        },
        h('div', { class: `${LABEL} ${item.page ? 'font-serif text-base' : 'text-sm'}` },
          item.prefix ? h('span', { 'aria-hidden': 'true' }, `${item.prefix} `) : null, item.label),
        item.badge ? h('span', { class: 'shrink-0 small-caps text-sm text-ink-3' }, item.badge) : null,
        item.detail ? h('div', { class: DETAIL }, item.detail) : null,
        item.bookmarked ? h('div', { class: 'shrink-0 text-xs text-ink-3' }, h('span', { 'aria-hidden': 'true' }, '★'), h('span', { class: 'sr-only' }, t('Bookmarked'))) : null,
      )
      row.addEventListener('mouseenter', () => {
        if (activeIndex === index) return
        select(index, false)
      })
      row.addEventListener('click', () => item.run())
      return row
    }),
  )
  select(Math.max(0, Math.min(activeIndex, items.length - 1)), true)
}

function search() {
  cancelSearch?.()
  const ctx = context()
  update(ctx)
  if (!ctx.url) return
  cancelSearch = requestPalette(ctx.url, (result) => {
    reply = result
    update(ctx)
  })
}

function build(): Overlay {
  input = h('input', {
    name: 'bm-palette',
    placeholder: t('Search man pages…'),
    class: 'h-10 w-full min-w-0 flex-1 bg-transparent text-base text-ink placeholder:text-ink-3',
    'aria-label': t('Command palette input'),
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': 'bm-palette-list',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
  })
  modeHint = h('span', { class: 'shrink-0 small-caps text-sm text-ink-3', hidden: true })
  live = h('div', { 'aria-live': 'polite', class: 'sr-only' })
  status = h('div', { class: 'p-3 text-sm text-ink-3', hidden: true })
  list = h('div', { id: 'bm-palette-list', role: 'listbox', class: 'space-y-0.5' })

  const created = createOverlay({
    label: t('Command palette'),
    exitMs: 150,
    hideWhenClosing: true,
    initialFocus: () => input,
    rootClass: (open) => `fixed inset-0 z-50 flex items-end justify-center pb-[env(safe-area-inset-bottom)] sm:items-start sm:pt-[16vh] sm:pb-0 ${open ? '' : 'pointer-events-none'}`,
    scrimClass: (open) => `absolute inset-0 bg-scrim transition-opacity duration-150 motion-reduce:transition-none ${open ? 'opacity-100' : 'opacity-0'}`,
    panelClass: (open) =>
      `relative flex w-full max-h-[70dvh] flex-col overflow-hidden border border-rule-2 bg-raised text-ink shadow-overlay motion-reduce:animate-none sm:max-h-[60vh] sm:w-[min(94vw,40rem)] ${
        open ? 'bm-pop-in' : 'bm-pop-out motion-reduce:invisible'
      }`,
    onOpen: () => {
      trackEvent('palette opened')
      stopWatching = watchPaletteHistory((next) => {
        history = next
        search()
      })
    },
    onClose: () => {
      stopWatching()
      cancelSearch?.()
    },
  })
  const close = h('button', { type: 'button', class: CLOSE }, t('Close'))
  close.addEventListener('click', () => created.close())
  created.panel.append(
    h('div', { class: 'border-b border-rule px-4 py-2' }, live, h('div', { class: 'flex items-center gap-2' }, input, modeHint)),
    h('div', { class: 'min-h-0 flex-1 overflow-y-auto p-2', role: 'region', 'aria-label': t('Command palette results') }, status, list),
    h(
      'div',
      { class: 'flex items-center gap-x-4 border-t border-rule px-4 text-xs text-ink-3 sm:flex-wrap sm:gap-y-1.5 sm:py-2' },
      h('span', { class: 'hidden items-center gap-1.5 sm:flex' }, kbd('↑↓'), ` ${t('navigate')}`),
      h('span', { class: 'hidden items-center gap-1.5 sm:flex' }, kbd('↵'), ` ${t('open')}`),
      h('span', { class: 'hidden items-center gap-1.5 sm:flex' }, kbd('esc'), ` ${t('close')}`),
      h('span', { class: 'font-mono sm:ml-auto' }, t('> actions · # headings · @distro')),
      close,
    ),
  )

  input.addEventListener('input', () => {
    activeIndex = 0
    search()
  })

  list.addEventListener('mousedown', (e) => e.preventDefault())
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (items.length) select((activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length, true)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      items[activeIndex]?.run()
    }
  })

  return created
}

export function openPalette() {
  overlay ??= build()
  overlay.open()
}
