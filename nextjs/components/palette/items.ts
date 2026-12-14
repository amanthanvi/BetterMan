import { BOOKMARKS_EVENT, BOOKMARKS_STORAGE_KEY, getBookmarks } from '../../lib/bookmarks'
import { manPageHref, withDistro } from '../../lib/distro'
import type { CommonKey } from '../../lib/i18n/catalog/en/common'
import type { PlainKey, PluralKey } from '../../lib/i18n/lite'
import type { T } from '../../lib/i18n/translate'
import { parseSearchText } from '../../lib/paletteInput'
import { paletteMessage, type paletteContext, type PaletteReply } from '../../lib/paletteSearch'
import { clearRecent, getRecent, RECENT_STORAGE_KEY, recordRecentSearch } from '../../lib/recent'
import { symbolKindKey } from '../search/resultKind'

export type PaletteItem = {
  id: string
  label: string
  prefix?: '>' | '#'
  page?: boolean
  badge?: string
  detail?: string
  bookmarked?: boolean
  run: () => void
}

function readHistory() {
  const bookmarks = getBookmarks().items
  const saved = new Set(bookmarks.map((b) => `${b.name}:${b.section}`))
  return { saved, bookmarks: bookmarks.slice(0, 10), recent: getRecent().slice(0, 12) }
}
export type PaletteHistory = ReturnType<typeof readHistory>

/** Read local storage on open and on changes, never on hover or arrow keys. */
export function watchPaletteHistory(receive: (history: PaletteHistory) => void) {
  const sync = () => receive(readHistory())
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key === BOOKMARKS_STORAGE_KEY || e.key === RECENT_STORAGE_KEY) sync()
  }
  sync()
  window.addEventListener(BOOKMARKS_EVENT, sync)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(BOOKMARKS_EVENT, sync)
    window.removeEventListener('storage', onStorage)
  }
}

type Commands = {
  t: T<PlainKey<CommonKey>>
  navigate: (href: string) => void
  cycleTheme: () => void
  reset: () => void
  headings?: { id: string; title: string }[]
}

/** The visible message and the screen reader announcement describe the same list. */
export function paletteStatus(
  { url, query }: ReturnType<typeof paletteContext>,
  reply: PaletteReply | undefined,
  count: number,
  t: Commands['t'],
  tn: (key: PluralKey<CommonKey>, n: number, english: string) => string,
) {
  const key = paletteMessage(url, reply, query, count)
  const message = key ? t(key) : ''
  const announcement = query && !message
    ? tn('{count, plural, one {# result} other {# results}}', count, count === 1 ? '1 result' : `${count} results`)
    : message
  return { message, announcement }
}

/** Both page renderers offer the same actions, history, and deep links. */
export function paletteItems(
  { mode, query, text, url, linkDistro, urlLang }: ReturnType<typeof paletteContext>,
  reply: PaletteReply | undefined,
  history: PaletteHistory,
  { t, navigate, cycleTheme, reset, headings = [] }: Commands,
): PaletteItem[] {
  const needle = query.toLowerCase()
  const matches = (label: string) => label.toLowerCase().includes(needle)
  if (mode === 'headings') {
    const found = needle ? headings.filter((h) => matches(h.title)) : headings
    return found.slice(0, 30).map(({ id, title }) => ({
      id, label: title, prefix: '#', run: () => navigate(`#${id}`),
    }))
  }

  if (mode === 'actions') {
    const action = (id: string, label: string, run: () => void, detail?: string): PaletteItem => ({ id, prefix: '>', label, detail, run })
    const go = (path: string) => () => navigate(withDistro(path, linkDistro, urlLang))
    return [
      action('theme', t('Toggle theme'), cycleTheme, t('Cycle: system → light → dark')),
      action('home', t('Go home'), go('/')),
      ...['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((section) =>
        action(section, t('Go to section {section}', { section }), go(`/section/${section}`)),
      ),
      action('clear', t('Clear recent history'), () => {
        clearRecent()
        reset()
      }),
    ].filter((item) => matches(item.label))
  }

  function page({ name, section, description, anchorId }: { name: string; section: string; description?: string; anchorId?: string }): PaletteItem {
    const id = `${name}:${section}`
    return {
      id, page: true, label: `${name}(${section})`, detail: description, bookmarked: history.saved.has(id),
      run: () => {
        if (query) recordRecentSearch(text)
        navigate(manPageHref(name, section, linkDistro, anchorId, urlLang))
      },
    }
  }

  if (query) {
    if (reply?.url !== url || !reply.results) return []
    return reply.results.map((hit) => {
      const item = page(hit)
      if (hit.match === 'option') item.badge = t('flag')
      else if (hit.match === 'task') item.badge = t('task')
      else if (hit.symbolKind) item.badge = t(symbolKindKey(hit.symbolKind))
      else if (hit.anchorId) item.badge = t('definition')
      return item
    })
  }

  // A bookmarked recent page appears once, in its recent position with a star.
  const items = new Map<string, PaletteItem>()
  for (const entry of [...history.recent, ...history.bookmarks]) {
    if ('query' in entry) {
      const id = `search:${entry.query}`
      items.set(id, {
        id, label: t('Search: {query}', { query: entry.query }),
        run: () => {
          const { text, distro } = parseSearchText(entry.query)
          if (!text) return
          recordRecentSearch(entry.query)
          navigate(withDistro(`/search?q=${encodeURIComponent(text)}`, distro ?? linkDistro, urlLang))
        },
      })
    } else {
      const item = page(entry)
      if (!items.has(item.id)) items.set(item.id, item)
    }
  }
  return [...items.values()]
}
