import Link from 'next/link'
import type { Metadata } from 'next'

import { HomeDashboardClient } from './HomeDashboardClient'
import { SearchPageInput } from '../search/SearchPageInput'
import { fetchInfo, listSections, search, withDistroFallback } from '../../lib/api'
import { matchConcepts } from '../../lib/concepts'
import { withDistro } from '../../lib/distro'
import { tRich } from '../../lib/i18n/rich'
import { localizedSeo } from '../../lib/i18n/seo'
import { getI18n } from '../../lib/i18n/server'
import { explicitDistro, explicitLang, getFirst, resolveRequestDistro, resolveRequestLang, type SearchParams } from '../../lib/requestContext'
import { sectionsLabel } from '../../lib/sectionsLabel'
import { bsdSectionLabel, ManSectionLabel, sectionLabel } from '../../components/man/RunningHead'
import { searchHref, searchSuggestions } from '../../lib/search'
import { SearchResultsBody } from '../../components/search/SearchResultsBody'
import { Kbd } from '../../components/ui/Kbd'
import { LinkPendingHint } from '../../components/ui/LinkPendingHint'

/** Results shown under the home box; the search page has the rest. */
const HOME_RESULTS = 8

/** The living placeholder: one of each thing the box takes, typed as written. Static under reduced motion. */
const EXAMPLE_QUERIES = ['tar -xzvf', 'ssh_config ForwardAgent', 'extract a tarball', '--recursive', 'find . -name "*.log"'] as const

export async function generateMetadata({ searchParams }: { searchParams: Promise<SearchParams> }): Promise<Metadata> {
  const sp = await searchParams
  const q = getFirst(sp.q)?.trim()
  // Typing on home keeps `?q=` in the URL; those views are search results, not the home page.
  if (q) return { robots: { index: false, follow: true } }
  return localizedSeo(resolveRequestLang(sp), withDistro('/', explicitDistro(sp)))
}

export default async function HomePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams
  const [requestedDistro, { t, lang }] = await Promise.all([resolveRequestDistro(sp), getI18n(resolveRequestLang(sp))])
  const urlLang = explicitLang(sp)
  const q = getFirst(sp.q)?.trim().slice(0, 120) ?? ''

  const { distro, data } = await withDistroFallback(requestedDistro, async (distro) => {
    if (q) {
      const results = await search({ distro, q, limit: HOME_RESULTS, brief: true, ...(lang === 'en' ? {} : { lang }) })
      return { results }
    }
    const [info, sections] = await Promise.all([fetchInfo(distro), listSections(distro)])
    return { info, sections, results: null }
  })
  const urlDistro = explicitDistro(sp)
  const { info, sections, results } = data
  // English keeps the dataset's own section names; another language names the sections as man does in that language. BSD systems name 4 and 7 their own way.
  const nameOf = (s: { section: string; label: string }) => bsdSectionLabel(s.section, distro, t) ?? (lang === 'en' ? s.label : sectionLabel(s.section, t))
  const visible = results ? [] : sections.filter((s) => /^\d+$/.test(s.section)).slice(0, 9)
  const placeholders = EXAMPLE_QUERIES.map((example) => t('Try {example}', { example }))

  return (
    <div className="mx-auto max-w-[40rem] pt-8 md:pt-[8svh]">
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="font-serif text-3xl font-semibold tracking-[-0.015em] md:text-[3rem]">
          betterman<span className="font-normal text-ink-3 oldstyle-nums">(1)</span>
        </h1>
        <p className="bm-js hidden text-sm text-ink-3 sm:block">
          <Kbd>/</Kbd> {t('search')} · <Kbd>⌘K</Kbd> {t('palette')}
        </p>
      </div>
      <p className="mt-2 font-serif text-lg italic text-ink-2 md:text-[1.3125rem]">
        {t('The Unix manual, typeset for the screen.')}
      </p>

      {/* Without JavaScript the form opens /search; with it, typing keeps the results here. */}
      <form action="/search" method="get" role="search" aria-label={t('Search man pages')} className="mt-6">
        <SearchPageInput
          initialQ={q}
          home
          placeholders={placeholders}
          className="bm-field border-b-[1.5px] border-ink pt-2 focus-visible:border-accent pb-2.5 text-lg placeholder:font-serif placeholder:italic md:text-xl"
        />
        {urlDistro ? <input type="hidden" name="distro" value={urlDistro} /> : null}
        {urlLang ? <input type="hidden" name="lang" value={urlLang} /> : null}
        {results ? null : (
          <p className="mt-2.5 text-sm text-pretty text-ink-2">
            {tRich(t, 'A command, a flag, a config directive, a task in plain words, or a {explain}, across {pages}.', {
              explain: (
                <a href={withDistro('/explain', urlDistro, urlLang)} className="underline decoration-rule-2 underline-offset-[3px] hover:text-accent">
                  {t('whole command line to explain')}
                </a>
              ),
              pages: t('{count, plural, one {# page} other {# pages}}', { count: info.pageCount }),
            })}
          </p>
        )}
      </form>

      {results ? (
        <SearchResultsBody
          q={q}
          section=""
          results={results.results}
          suggestions={searchSuggestions(results, q)}
          top={results.top}
          urlDistro={urlDistro}
          concepts={matchConcepts(q)}
          urlLang={urlLang}
          t={t}
          footer={
            results.hasMore ? (
              <p className="mt-4 text-sm">
                <Link href={searchHref({ q, urlDistro, urlLang })} prefetch={false} className="underline decoration-rule-2 underline-offset-[3px] hover:text-accent">
                  {t('All results for “{q}”', { q })}
                </Link>
              </p>
            ) : null
          }
        />
      ) : (
        <>
          <HomeDashboardClient />

          <section aria-label={t('Browse sections')} className="mt-10">
            <div className="flex items-baseline justify-between gap-3">
              <ManSectionLabel as="h2">{t('Browse')}</ManSectionLabel>
              {visible.length ? <p className="text-xs text-ink-3">{sectionsLabel(visible.map((s) => s.section), t)}</p> : null}
            </div>
            <ul className="mt-1.5 grid gap-x-8 font-serif text-md sm:grid-cols-2">
              {/* No prefetch: /section has no loading boundary, so a prefetch holds no list or skeleton to show sooner. */}
              {visible.map((s) => (
                <li key={s.section}>
                  <Link
                    prefetch={false}
                    href={withDistro(`/section/${encodeURIComponent(s.section)}`, urlDistro, urlLang)}
                    className="group block py-2 no-underline sm:py-1"
                    title={nameOf(s)}
                  >
                    <span className="inline-block min-w-5 text-ink-3 oldstyle-nums">{s.section}</span>{' '}
                    <span className="group-hover:text-accent">{nameOf(s)}</span>
                    <LinkPendingHint />
                  </Link>
                </li>
              ))}
            </ul>
            {!visible.length ? <p className="mt-1.5 text-sm text-ink-3">{t('Sections unavailable.')}</p> : null}
          </section>
        </>
      )}
    </div>
  )
}
