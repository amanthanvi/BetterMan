import type { SearchResponse, SearchResult } from './api'
import type { Distro } from './distro'
import type { Lang } from './i18n/locales'
import { parsePaletteInput, parseSearchText } from './paletteInput'

/** The same input must search and navigate in the same edition in both page renderers. */
export function paletteContext(input: string, distro: Distro, urlDistro: Distro | null, urlLang: Lang | null) {
  const { mode, text } = parsePaletteInput(input)
  const search = mode === 'search' ? parseSearchText(text) : null
  const linkDistro = search?.distro ?? urlDistro
  const query = search?.text ?? text.trim()
  let url = ''
  if (mode === 'search' && query) {
    const params = new URLSearchParams({ q: query, limit: '10', offset: '0' })
    const edition = search?.distro ?? distro
    if (edition !== 'debian') params.set('distro', edition)
    if (urlLang && urlLang !== 'en') params.set('lang', urlLang)
    url = `/api/v1/search?${params}`
  }
  return { mode, query, text: text.trim(), linkDistro, urlLang, url }
}

/** A missing reply is pending. A failed request is distinct from an empty list. */
export type PaletteReply = { url: string; results: SearchResult[] | null }

export function paletteMessage(url: string, reply: PaletteReply | undefined, query: string, count: number) {
  if (url && reply?.url !== url) return 'Searching…'
  if (url && reply?.results === null) return 'Search failed.'
  return query && !count ? 'No matches.' : null
}

/** Cancel both the debounce and any in-flight response when the input changes or the palette closes. */
export function requestPalette(url: string, receive: (reply: PaletteReply) => void) {
  const controller = new AbortController()
  const { signal } = controller
  const timer = setTimeout(async () => {
    let results: SearchResult[] | null = null
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal })
      if (res.ok) results = ((await res.json()) as SearchResponse).results
    } catch {
      // An offline request and an invalid response both leave the search unavailable.
    }
    if (!signal.aborted) receive({ url, results })
  }, 120)
  return () => {
    clearTimeout(timer)
    controller.abort()
  }
}
