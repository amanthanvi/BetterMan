'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'

import { useDistro } from '../../components/state/distro'
import { useLang } from '../../components/state/lang'
import { searchHref } from '../../lib/search'

/**
 * Progressive enhancement over the GET form: typing debounces into
 * router.replace, so results re-render live while the URL stays shareable
 * and the plain form submit keeps working without JS.
 */
export function SearchPageInput({
  initialQ,
  section = '',
  filters,
  home = false,
  placeholders,
  className = 'bm-field pt-1.5 pb-2 text-lg placeholder:font-serif placeholder:italic',
}: {
  initialQ: string
  section?: string
  filters?: { label: string; options: { section: string; label: string; name?: string }[] }
  /** Marks the home field (`data-bm-home-search`) instead of the page field. */
  home?: boolean
  /** Cycled while the field is empty; the first stays put under reduced motion. */
  placeholders?: readonly string[]
  className?: string
}) {
  const router = useRouter()
  const [{ value, selected }, setDraft] = useState({ value: initialQ, selected: section })
  const timer = useRef<number | undefined>(undefined)
  const { urlDistro, isNavigating } = useDistro()
  const { t, urlLang } = useLang()
  const lastSent = useRef({ q: initialQ, section, urlDistro, urlLang })
  const placeholder = useLivingPlaceholder(placeholders, value === '')

  useEffect(() => () => window.clearTimeout(timer.current), [])

  // A palette choice supersedes queued typing as soon as navigation starts.
  // A reply to our own search must leave a newer draft and its timer alone.
  useEffect(() => {
    const sent = lastSent.current
    const ownReply = initialQ === sent.q && section === sent.section && urlDistro === sent.urlDistro && urlLang === sent.urlLang
    if (ownReply && !isNavigating) return
    window.clearTimeout(timer.current)
    lastSent.current = { q: initialQ, section, urlDistro, urlLang }
    setDraft({ value: initialQ, selected: section })
  }, [initialQ, section, urlDistro, urlLang, isNavigating])

  function edit(text: string, composing: boolean) {
    setDraft({ value: text, selected })
    window.clearTimeout(timer.current)
    const q = text.trim()
    if (composing || q === lastSent.current.q) return
    timer.current = window.setTimeout(() => {
      lastSent.current = { q, section: selected, urlDistro, urlLang }
      router.replace(searchHref({ ...lastSent.current, path: home ? '/' : '/search' }), { scroll: false })
    }, 250)
  }

  const input = (
    <input
      name="q"
      type="search"
      value={value}
      maxLength={120}
      onChange={(e) => edit(e.target.value, e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing)}
      onCompositionEnd={(e) => edit(e.currentTarget.value, false)}
      placeholder={placeholder ?? t('search man pages…')}
      {...(home ? { 'data-bm-home-search': '' } : { 'data-bm-page-search': '' })}
      autoComplete="off"
      spellCheck={false}
      autoFocus={!initialQ}
      className={className}
      aria-label={t('Search man pages')}
    />
  )
  if (!filters) return input

  // A section link commits the draft immediately. Any further edits belong
  // to the chosen section, even while its first response is in flight.
  const q = value.trim()
  return (
    <>
      {input}
      {selected ? <input type="hidden" name="section" value={selected} /> : null}
      <nav aria-label={filters.label} className="mt-4 text-sm leading-[1.9] text-ink-3">
        {filters.options.map(({ section: number, label, name }) => (
          <span key={number}>
            {number && ' · '}
            <Link
              href={searchHref({ q, section: number, urlDistro, urlLang })}
              prefetch={false}
              onNavigate={() => {
                window.clearTimeout(timer.current)
                lastSent.current = { q, section: number, urlDistro, urlLang }
                setDraft({ value, selected: number })
              }}
              aria-current={selected === number ? 'page' : undefined}
              className="whitespace-nowrap text-ink-2 no-underline hover:text-accent aria-[current=page]:font-semibold aria-[current=page]:text-ink"
              aria-label={name}
            >
              {number && <span className="font-serif text-ink-3 oldstyle-nums">{number} </span>}{label}
            </Link>
          </span>
        ))}
      </nav>
    </>
  )
}

const PLACEHOLDER_MS = 3200

/** Rotates through example queries while the field is empty and motion is welcome. */
function useLivingPlaceholder(placeholders: readonly string[] | undefined, empty: boolean) {
  const [index, setIndex] = useState(0)
  useEffect(() => {
    if (!placeholders || placeholders.length < 2 || !empty) return
    const motion = window.matchMedia('(prefers-reduced-motion: no-preference)')
    if (!motion.matches) return
    const timer = window.setInterval(() => setIndex((i) => (i + 1) % placeholders.length), PLACEHOLDER_MS)
    return () => window.clearInterval(timer)
  }, [empty, placeholders])
  return placeholders?.[index]
}
