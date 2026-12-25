'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

import type { SearchResponse, SearchResult } from '../../lib/api'
import type { ConceptLink } from '../../lib/concepts'
import { withDistro, type Distro } from '../../lib/distro'
import { useDistro } from '../../components/state/distro'
import { useLang } from '../../components/state/lang'
import { searchSuggestions } from '../../lib/search'
import { tRich } from '../../lib/i18n/rich'
import { SearchResultsBody } from '../../components/search/SearchResultsBody'

/** Queries the empty search page suggests: a name, a name, a task. They are typed, so they stay as written. */
const EXAMPLE_QUERIES = ['tar', 'ssh', 'copy files'] as const

async function fetchMore(opts: {
  distro: Distro
  q: string
  section: string
  signal: AbortSignal
  offset: number
  lang: string | null
}): Promise<SearchResponse> {
  const params = new URLSearchParams()
  params.set('q', opts.q)
  params.set('limit', '20')
  params.set('offset', String(opts.offset))
  if (opts.section) params.set('section', opts.section)
  if (opts.distro !== 'debian') params.set('distro', opts.distro)
  if (opts.lang) params.set('lang', opts.lang)

  const res = await fetch(`/api/v1/search?${params.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: opts.signal,
  })

  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as SearchResponse
}

function appendResults(previous: SearchResult[], incoming: SearchResult[]) {
  const seen = new Set(previous.map((r) => `${r.name}:${r.section}`))
  const merged = previous.slice()
  for (const result of incoming) {
    const key = `${result.name}:${result.section}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(result)
  }
  return merged
}

export function SearchResultsClient({
  distro,
  q,
  section,
  initial,
  concepts = [],
  lang = null,
}: {
  /** The distro the results came from, after any Debian fallback. */
  distro: Distro
  q: string
  section: string
  initial: SearchResponse | null
  /** Explainers the query names, matched on the server. */
  concepts?: ConceptLink[]
  /** `?lang=` (#395): translated hits first; the server's nextOffset then pages English. */
  lang?: string | null
}) {
  const { urlDistro } = useDistro()
  const { t, tn, urlLang } = useLang()
  // The server keys this component by query, section, edition and language.
  // A new search drops the accumulated pages and cancels any outstanding request.
  const [loaded, setLoaded] = useState<SearchResponse | null>(null)
  const [status, setStatus] = useState<'idle' | 'loading' | 'failed'>('idle')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  const page = loaded ?? initial
  const results = page?.results ?? []
  const hasMore = page?.hasMore && results.length > 0
  const loading = status === 'loading'

  async function onLoadMore() {
    if (!hasMore || request.current) return
    const controller = new AbortController()
    request.current = controller
    setStatus('loading')
    try {
      const offset = page.nextOffset ?? results.length
      const next = await fetchMore({ distro, q, section, offset, lang, signal: controller.signal })
      if (controller.signal.aborted) return
      setLoaded({ ...next, results: appendResults(results, next.results) })
      setStatus('idle')
    } catch {
      if (!controller.signal.aborted) setStatus('failed')
    } finally {
      request.current = null
    }
  }

  if (!q) {
    return (
      <p className="mt-10 text-sm text-ink-2">
        {tRich(t, 'Search by command name or by what it does. Try {examples}.', {
          examples: EXAMPLE_QUERIES.map((example, index) => (
            <span key={example}>
              {index ? ', ' : null}
              <Link href={withDistro(`/search?q=${encodeURIComponent(example)}`, urlDistro, urlLang)} prefetch={false} className="font-mono underline">
                {example}
              </Link>
            </span>
          )),
        })}
      </p>
    )
  }

  const suggestions = initial ? searchSuggestions(initial, q) : []

  return (
    <SearchResultsBody
      q={q}
      section={section}
      results={results}
      suggestions={suggestions}
      top={initial?.top ?? null}
      urlDistro={urlDistro}
      concepts={concepts}
      urlLang={urlLang}
      t={t}
      footer={
        <>
          <div className="mt-5 flex items-baseline justify-between gap-3">
            <div className="text-xs text-ink-3" aria-live="polite">
              {tn('{count, plural, one {# result loaded} other {# results loaded}}', results.length,
                results.length === 1 ? '1 result loaded' : `${results.length.toLocaleString()} results loaded`)}
            </div>
            <button
              type="button"
              className="text-sm text-ink underline decoration-rule-2 underline-offset-[3px] hover:text-accent hover:decoration-accent disabled:pointer-events-none disabled:text-ink-3 disabled:no-underline"
              onClick={onLoadMore}
              disabled={!hasMore || loading}
              aria-label={
                loading
                  ? t('Load more results, Loading')
                  : hasMore
                    ? t('Load more results')
                    : t('Load more results, All results loaded')
              }
            >
              {loading ? t('Loading…') : hasMore ? t('Load more') : t('All results loaded')}
            </button>
          </div>

          {status === 'failed' ? (
            <div role="alert" className="mt-3 text-xs text-accent">
              {t('Failed to load more')}
            </div>
          ) : null}
        </>
      }
    />
  )
}
