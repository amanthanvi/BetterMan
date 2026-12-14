import type { TopHit as TopHitData } from '../../lib/api'
import { briefSourceLabel } from '../../lib/briefSource'
import { manPageHref, withDistro, type Distro } from '../../lib/distro'
import type { Lang } from '../../lib/i18n/locales'
import type { ClientT } from '../../lib/i18n/server'

const LINK = 'underline decoration-rule-2 underline-offset-[3px] hover:text-accent'

/**
 * Show one sourced example before the key flags. Every string is rendered
 * as text (docs/generated-layer.md).
 */
export function TopHit({ top, urlDistro, urlLang, t }: { top: TopHitData; urlDistro: Distro | null; urlLang: Lang | null; t: ClientT }) {
  const { example } = top
  return (
    <div className="bm-added mt-2.5 px-4 py-3 text-sm max-sm:-mx-5 max-sm:px-5" data-bm-top-hit>
      {example ? (
        <>
          {example.description ? <p className="text-ink">{example.description}</p> : null}
          <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <code className="min-w-0 font-mono text-[0.9375rem] wrap-anywhere text-ink">
              <span className="text-ink-3 select-none" aria-hidden="true">
                ${' '}
              </span>
              {example.command}
            </code>
            <span className="text-xs text-ink-3">
              ·{' '}
              {example.attribution ? (
                <>
                  <a href={example.attribution.url} className={LINK} rel="noreferrer" target="_blank">
                    tldr-pages
                  </a>
                  ,{' '}
                  <a href={example.attribution.licenseUrl} className={LINK} rel="license noreferrer" target="_blank" title={example.attribution.modified}>
                    CC BY 4.0
                  </a>
                  , {t('adapted')}
                </>
              ) : (
                briefSourceLabel(example.source, t)
              )}
            </span>
          </p>
          <p className="mt-1.5">
            <a href={withDistro(`/explain?cmd=${encodeURIComponent(example.command)}`, urlDistro, urlLang)} className={`text-ink ${LINK}`}>
              {t('Explain this line')}
            </a>
          </p>
        </>
      ) : null}
      {top.flags.length ? (
        <ul
          aria-label={t('Key flags of {citation}', { citation: `${top.name}(${top.section})` })}
          className={`grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 ${example ? 'mt-2.5 border-t border-rule pt-1.5' : ''}`}
        >
          {top.flags.map((flag) => (
            <li key={flag.anchorId} className="col-span-full grid grid-cols-subgrid">
              <a
                href={manPageHref(top.name, top.section, urlDistro, flag.anchorId, urlLang)}
                className="group col-span-full grid grid-cols-subgrid items-baseline py-1.5 no-underline sm:py-1"
              >
                <span className="font-mono font-semibold text-ink group-hover:text-accent">{flag.flag}</span>
                <span className="text-ink-2 group-hover:text-ink">{flag.excerpt}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {top.package ? (
        <p className="mt-2 text-xs text-ink-3">
          {t('Package')}{' '}
          <a href={withDistro(`/pkg/${encodeURIComponent(top.package)}`, urlDistro, urlLang)} aria-label={t('Package {name}', { name: top.package })} className={`font-mono ${LINK}`}>
            {top.package}
          </a>
        </p>
      ) : null}
    </div>
  )
}
