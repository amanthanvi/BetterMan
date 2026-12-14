import Link from 'next/link'
import type { ReactNode } from 'react'

import type { SearchResult, TopHit as TopHitData } from '../../lib/api'
import { manPageHref, type Distro } from '../../lib/distro'
import type { Lang } from '../../lib/i18n/locales'
import type { ClientT } from '../../lib/i18n/server'
import { getRanges } from '../../lib/textRanges'
import { LinkPendingHint } from '../ui/LinkPendingHint'
import { resultKind } from './resultKind'
import { TopHit } from './TopHit'

const BACKEND_HIGHLIGHT_MARKER_RE = /[⟪⟫]/g

function clean(text: string): string {
  return text.replace(BACKEND_HIGHLIGHT_MARKER_RE, '').replace(/\s+/g, ' ').trim()
}

function highlight(text: string, pattern: RegExp | undefined): ReactNode {
  if (!pattern) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const { start, end } of getRanges(text, pattern)) {
    if (start > cursor) parts.push(text.slice(cursor, start))
    parts.push(<mark key={start} className="bm-mark bm-find">{text.slice(start, end)}</mark>)
    cursor = end
  }
  if (!cursor) return text
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

/** One line of evidence for why this hit matched: the task phrase, the flags, or the defined term. */
function Evidence({ r, pattern, t }: { r: SearchResult; pattern: RegExp | undefined; t: ClientT }) {
  if (r.match === 'task' && r.taskPhrase) {
    return (
      <p className="mt-0.5 truncate text-sm text-ink-2">
        {t('Task match: “{phrase}”', { phrase: r.taskPhrase })} <span className="text-xs text-ink-3">· {t('generated')}</span>
      </p>
    )
  }
  if (r.match !== 'option' && !r.symbolKind) return null
  const lines = r.highlights.map(clean).filter(Boolean)
  if (!lines.length) return null
  if (r.match === 'option') {
    return (
      <p className="mt-0.5 truncate font-mono text-sm text-ink-2">
        {lines.map((line, index) => (
          <span key={index}>
            {index ? <span className="font-sans text-ink-3"> · </span> : null}
            {highlight(line, pattern)}
          </span>
        ))}
      </p>
    )
  }
  const [term, ...rest] = lines
  return (
    <p className="mt-0.5 truncate text-sm text-ink-2">
      <code className="font-mono font-semibold text-ink">{term}</code>
      {rest.length ? <> {rest.join(' ')}</> : null}
    </p>
  )
}

export function ResultRow({ r, pattern, urlDistro, urlLang, top, t }: { r: SearchResult; pattern: RegExp | undefined; urlDistro: Distro | null; urlLang: Lang | null; top?: TopHitData | null; t: ClientT }) {
  // A translated hit (#395) opens its language's page, even before that language's UI is public.
  const href = manPageHref(r.name, r.section, urlDistro, r.anchorId, (r.locale as Lang | undefined) ?? urlLang)
  return (
    <li className="grid gap-x-4 gap-y-0.5 border-t border-rule py-3.5 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
      <span className="small-caps text-[0.9375rem] leading-[1.6] text-ink-3">{resultKind(r, t)}</span>
      <div className="min-w-0">
        <p className="font-serif text-[1.125rem] leading-[1.45]">
          <Link href={href} className="no-underline hover:text-accent" aria-label={`${r.name}(${r.section})`} title={`${r.name}(${r.section})`}>
            <b className="font-semibold">{r.name}</b>({r.section})
            <LinkPendingHint />
          </Link>{' '}
          <span className="text-ink-2">{highlight(clean(r.description), pattern)}</span>
        </p>
        <Evidence r={r} pattern={pattern} t={t} />
        {top ? <TopHit top={top} urlDistro={urlDistro} urlLang={urlLang} t={t} /> : null}
      </div>
    </li>
  )
}
