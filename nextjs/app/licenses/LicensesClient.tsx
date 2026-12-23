'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'

import styles from './licenses.module.css'
import { RunningHead } from '../../components/man/RunningHead'
import { useT } from '../../components/state/lang'
import { tRich } from '../../lib/i18n/rich'
import type { LicenseTextResponse, LicensesResponse } from '../../lib/api'

function buildLicenseTextUrl(opts: { distro: string; pkg: string }) {
  const url = new URL(`/api/v1/licenses/${encodeURIComponent(opts.pkg)}`, window.location.origin)
  if (opts.distro !== 'debian') url.searchParams.set('distro', opts.distro)
  return url.toString()
}

export function LicensesClient({ distro, data }: { distro: string; data: LicensesResponse }) {
  const t = useT()
  const [filter, setFilter] = useState('')
  // The server-rendered field can already contain text when React takes over.
  const readInitialFilter = useCallback((field: HTMLInputElement | null) => {
    if (field?.value) setFilter(field.value)
  }, [])
  const [visibleLimit, setVisibleLimit] = useState(data.packages.length <= 5000 ? 5000 : 200)
  const [selected, setSelected] = useState<string | null>(null)
  const [license, setLicense] = useState<LicenseTextResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const packages = useMemo(() => {
    const list = data.packages ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.filter((p) => p.name.toLowerCase().includes(q))
  }, [data.packages, filter])
  // Browsers can skip layout for the middle groups without dropping rows
  // from the initial HTML, browser Find or keyboard navigation.
  const groups = []
  const visibleCount = Math.min(visibleLimit, packages.length)
  for (let start = 0; start < visibleCount; start += 100) {
    groups.push(packages.slice(start, Math.min(start + 100, visibleCount)))
  }

  useEffect(() => {
    setLicense(null)
    setError(null)
    if (!selected) return

    const controller = new AbortController()
    setLoading(true)

    void fetch(buildLicenseTextUrl({ distro, pkg: selected }), {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return (await res.json()) as LicenseTextResponse
      })
      .then((payload) => setLicense(payload))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return
        setError(t('Failed to load license text.'))
      })
      .finally(() => setLoading(false))

    return () => controller.abort()
  }, [distro, selected, t])

  return (
    <div className="mx-auto max-w-[64rem]">
      <RunningHead title={t('Licenses').toUpperCase()} label={t('Attribution')} end={data.datasetReleaseId} />
      <header className="border-b border-rule pt-9 pb-6">
        <h1 className="font-serif text-3xl font-semibold tracking-[-0.015em]">{t('Licenses')}</h1>
        <p className="mt-2.5 font-serif text-lg italic text-ink-2">
          {t('Attribution and license notices for the current dataset release.')}
        </p>
        <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-sm text-ink-3">
          <div>
            <dt className="inline">{t('Dataset')}</dt> <dd className="inline font-mono text-xs text-ink">{data.datasetReleaseId}</dd>
          </div>
          <div>
            <dt className="inline">{t('Ingested')}</dt> <dd className="inline font-mono text-xs text-ink">{data.ingestedAt}</dd>
          </div>
        </dl>
        <p className="mt-3 text-sm text-ink-3">
          {tRich(t, 'The manual is set in BM Text, a subset of Adobe’s Source Serif 4 under the {license}.', {
            license: (
              <a href="/fonts/bm-text/OFL.txt" className="underline">
                {t('SIL Open Font License')}
              </a>
            ),
          })}
        </p>
        <p className="mt-2 text-sm text-ink-3">
          {tRich(t, 'Examples marked tldr-pages come from {source}, © the tldr-pages team and contributors, under {license}. BetterMan converts their placeholders, showing the first of alternative values, and keeps only examples whose flags it verifies against the manual shown; each example links to its source file.', {
            source: (
              <a href="https://github.com/tldr-pages/tldr" className="underline">
                tldr-pages
              </a>
            ),
            license: (
              <a href="https://creativecommons.org/licenses/by/4.0/" className="underline">
                CC BY 4.0
              </a>
            ),
          })}
        </p>

        <details className="mt-4">
          <summary className="w-fit cursor-pointer text-sm text-ink-2 underline decoration-rule-2 underline-offset-[3px] hover:text-accent">
            {t('Package manifest')}
          </summary>
          {data.packageManifest === null && data.packageManifestUrl ? (
            <a href={data.packageManifestUrl} className="mt-3 inline-block font-mono text-xs text-ink-2 underline decoration-rule-2 underline-offset-[3px] hover:text-accent">
              {t('View full package manifest (JSON)')}
            </a>
          ) : (
            <pre tabIndex={0} role="group" aria-label={t('Package manifest')} className="mt-3 overflow-x-auto pl-[1.75em] text-xs leading-relaxed text-ink-2">
              {JSON.stringify(data.packageManifest, null, 2)}
            </pre>
          )}
        </details>
      </header>

      <div className="mt-6 grid gap-8 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <aside className="space-y-3">
          <input
            name="bm-licenses-filter"
            ref={readInitialFilter}
            value={filter}
            onChange={(e) => { setFilter(e.target.value); setVisibleLimit(data.packages.length <= 5000 ? 5000 : 200) }}
            placeholder={t('Filter packages…')}
            className="bm-js bm-field py-1.5 text-sm"
            aria-label={t('Filter packages')}
          />

          <div className="border-t border-rule">
            <div role="list" className={`${styles.packages} divide-y divide-rule font-mono text-xs text-ink-3`}>
              {groups.map((group, i) => (
                <ul key={i} role="none" className="divide-y divide-rule">
                  {group.map((p) => {
                    const isSelected = p.name === selected
                    const warning = !p.hasLicenseText || p.licenseWarning ? t('No license text.') : null
                    return (
                      <li key={p.name} role="listitem">
                        <button
                          type="button"
                          data-warning={p.licenseWarning ? '' : undefined}
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => setSelected(p.hasLicenseText ? p.name : null)}
                          disabled={!p.hasLicenseText}
                        >
                          <span>
                            {p.name}
                            {warning ? (
                              <span className="block whitespace-normal font-sans text-xs font-normal text-ink-3">{warning}</span>
                            ) : null}
                          </span>
                          {` ${p.version}`}
                        </button>
                        {/* With scripting enabled, noscript contains raw HTML entities during hydration. */}
                        <noscript suppressHydrationWarning>{`${p.name} ${p.version}${warning ? ` ${warning}` : ''}`}</noscript>
                      </li>
                    )
                  })}
                </ul>
              ))}
            </div>
            {packages.length > visibleLimit ? (
              <button type="button" onClick={() => setVisibleLimit((count) => count + 200)}
                className="bm-js mt-3 font-mono text-xs text-ink-2 underline decoration-rule-2 underline-offset-[3px] hover:text-accent">
                {t('Load more packages ({shown} of {total})', { shown: visibleLimit, total: packages.length })}
              </button>
            ) : null}
          </div>
        </aside>

        <section className="bm-js min-h-[18rem]">
          {!selected ? (
            <p className="py-2 font-serif text-lg italic text-ink-2">
              {t('Select a package to view its license text.')}
            </p>
          ) : loading ? (
            <p className="text-sm text-ink-3">{t('Loading license text…')}</p>
          ) : error ? (
            <div role="alert" className="py-2 text-sm text-accent">
              {error}
            </div>
          ) : license ? (
            <LicenseEntry license={license} />
          ) : (
            <p className="py-2 text-sm text-ink-3">{t('No license text.')}</p>
          )}
        </section>
      </div>
    </div>
  )
}

export function LicenseEntry({ license }: { license: LicenseTextResponse }) {
  const t = useT()
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="font-mono text-sm font-bold">{license.package}</h2>
        <div className="font-mono text-xs text-ink-3">{license.licenseId}</div>
      </div>
      <pre tabIndex={0} role="group" aria-label={t('License text for {name}', { name: license.package })} className="mt-3 max-h-[70vh] overflow-auto whitespace-pre-wrap text-xs leading-relaxed text-ink-2">
        {license.text}
      </pre>
    </div>
  )
}
