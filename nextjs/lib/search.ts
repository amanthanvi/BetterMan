import type { SearchResponse } from './api'
import type { Distro } from './distro'
import type { Lang } from './i18n/locales'

export function searchHref({ q, section, urlDistro, urlLang, path = '/search' }: {
  q: string
  section?: string
  urlDistro: Distro | null
  urlLang: Lang | null
  path?: '/' | '/search'
}) {
  const params = new URLSearchParams()
  if (q) params.set('q', q)
  if (section) params.set('section', section)
  if (urlDistro) params.set('distro', urlDistro)
  if (urlLang) params.set('lang', urlLang)
  const qs = params.toString()
  return qs ? `${path}?${qs}` : path
}

// Offer spelling corrections on a miss or an explicit correction, never on a normal hit.
export function searchSuggestions({ results, suggestions, correctedQuery }: SearchResponse, q: string) {
  if (results.length && !correctedQuery) return []
  const seen = new Set(['', q.trim().toLowerCase()])
  const unique: string[] = []
  for (const suggestion of suggestions) {
    const name = suggestion.trim()
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(name)
  }
  return unique
}
