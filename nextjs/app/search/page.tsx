import type { Metadata } from 'next'

import { search, withDistroFallback } from '../../lib/api'
import { matchConcepts } from '../../lib/concepts'
import { sectionLabel } from '../../components/man/RunningHead'
import { getI18n } from '../../lib/i18n/server'
import { explicitDistro, explicitLang, getFirst, resolveRequestDistro, resolveRequestLang, type SearchParams } from '../../lib/requestContext'
import { SearchPageInput } from './SearchPageInput'
import { SearchResultsClient } from './SearchResultsClient'

const SECTIONS = ['1', '2', '3', '4', '5', '6', '7', '8', '9']

export async function generateMetadata({ searchParams }: { searchParams: Promise<SearchParams> }): Promise<Metadata> {
  const sp = await searchParams
  const q = getFirst(sp.q)?.trim().slice(0, 120) ?? ''
  const { t } = await getI18n(resolveRequestLang(sp))
  const title = t('{title} — BetterMan', { title: q ? t('Search “{q}”', { q }) : t('meta.searchTitleEmpty\u0004Search') })
  const description = q ? t('Search results for “{q}”.', { q }) : t('Search the BetterMan dataset.')
  return {
    title,
    description,
    robots: { index: false },
    openGraph: { title, description, type: 'website' },
  }
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams
  const [requestedDistro, { t }] = await Promise.all([resolveRequestDistro(sp), getI18n(resolveRequestLang(sp))])
  const urlLang = explicitLang(sp)

  const q = getFirst(sp.q)?.trim().slice(0, 120) ?? ''
  const section = getFirst(sp.section)?.trim() || ''
  const lang = urlLang === 'en' ? null : urlLang

  const { distro, data: initial } = await withDistroFallback(requestedDistro, async (activeDistro) =>
    q ? search({ distro: activeDistro, q, section: section || undefined, limit: 20, brief: true, ...(lang ? { lang } : {}) }) : null,
  )
  const urlDistro = explicitDistro(sp)
  // The nine manual sections, without a per-view listing read; an empty one simply finds nothing.
  const sections = SECTIONS.map((section) => {
    const label = sectionLabel(section, t, distro)
    return { section, label, name: t('Section {section}: {label}', { section, label }) }
  })

  return (
    <div className="mx-auto max-w-[46rem] pt-10">
      <h1 className="sr-only">{t('Search the manual')}</h1>

      <form action="/search" method="get" role="search" aria-label={t('Search man pages')}>
        <SearchPageInput
          initialQ={q}
          section={section}
          filters={{ label: t('Section filter'), options: [{ section: '', label: t('All sections') }, ...sections] }}
        />
        {section ? <input type="hidden" name="section" value={section} /> : null}
        {urlDistro ? <input type="hidden" name="distro" value={urlDistro} /> : null}
        {urlLang ? <input type="hidden" name="lang" value={urlLang} /> : null}
      </form>

      <SearchResultsClient
        key={JSON.stringify([distro, q, section, lang])}
        distro={distro}
        q={q}
        section={section}
        initial={initial}
        concepts={q ? matchConcepts(q) : []}
        lang={lang}
      />
    </div>
  )
}
