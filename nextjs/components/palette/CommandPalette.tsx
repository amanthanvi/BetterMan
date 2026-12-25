'use client'

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'

import { trackEvent } from '../../lib/analytics'
import { paletteContext, requestPalette, type PaletteReply } from '../../lib/paletteSearch'
import { useFocusTrap } from '../../lib/useFocusTrap'
import { useBodyScrollLock } from '../../lib/useBodyScrollLock'
import { useDistro } from '../state/distro'
import { useLang } from '../state/lang'
import { useTheme } from '../state/theme'
import { Kbd } from '../ui/Kbd'
import { CLOSE, DETAIL, LABEL, ROW } from './rowClasses'
import { paletteItems, paletteStatus, watchPaletteHistory, type PaletteHistory } from './items'

export { parsePaletteInput, parseSearchText } from '../../lib/paletteInput'

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const router = useRouter()
  const distro = useDistro()
  const { t, tn, urlLang } = useLang()
  const theme = useTheme()

  const dialogRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const wasOpen = useRef(false)

  useEffect(() => {
    if (open && !wasOpen.current) trackEvent('palette opened')
    wasOpen.current = open
  }, [open])

  const [input, setInput] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const context = useMemo(
    () => paletteContext(input, distro.distro, distro.urlDistro, urlLang),
    [input, distro.distro, distro.urlDistro, urlLang],
  )
  const { mode, url } = context
  const [history, setHistory] = useState<PaletteHistory>()
  const [reply, setReply] = useState<PaletteReply>()

  const close = () => onOpenChange(false)

  // Keep the panel mounted for one exit animation after `open` flips false.
  const [rendered, setRendered] = useState(open)
  useEffect(() => {
    if (open) {
      setRendered(true)
      return
    }
    const t = window.setTimeout(() => setRendered(false), 150)
    return () => window.clearTimeout(t)
  }, [open])

  useEffect(() => {
    if (open) return watchPaletteHistory(setHistory)
  }, [open])

  // After an exit animation the panel is unmounted when `open` flips true and mounts
  // one render later, so both wait for `rendered`. The trap goes first to record the
  // previously focused element before the input takes focus.
  useFocusTrap(open && rendered, dialogRef)
  useBodyScrollLock(open)

  useEffect(() => {
    if (!open || !rendered) return
    inputRef.current?.focus()
  }, [open, rendered])

  useEffect(() => {
    if (!open || !url) return
    return requestPalette(url, setReply)
  }, [open, url])

  const items = rendered && history ? paletteItems(context, reply, history, {
    t,
    cycleTheme: theme.cycle,
    navigate: (href) => {
      if (href.startsWith('/man/')) {
        distro.startManualNavigation('palette')
        window.location.assign(href)
      } else {
        distro.startNavigation(() => router.push(href))
      }
      close()
    },
    reset: () => {
      setHistory({ ...history, recent: [] })
      setInput('')
      setActiveIndex(0)
    },
  }) : []

  const safeActiveIndex = items.length ? Math.min(activeIndex, items.length - 1) : 0
  const active = items[safeActiveIndex]

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || !open) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      if (items.length) setActiveIndex((safeActiveIndex + step + items.length) % items.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      active?.run()
    }
  }

  useEffect(() => {
    if (!open) return
    if (!items.length) return
    const el = document.getElementById(`bm-palette-option-${safeActiveIndex}`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [items.length, open, safeActiveIndex])

  if (!rendered) return null

  const { message, announcement } = paletteStatus(context, reply, items.length, t, tn)
  const modeHint = mode === 'actions' ? t('Actions') : mode === 'headings' ? t('Headings') : null

  return createPortal(
    <div
      role={open ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-label={open ? t('Command palette') : undefined}
      aria-hidden={open ? undefined : true}
      className={`fixed inset-0 z-50 flex items-end justify-center pb-[env(safe-area-inset-bottom)] sm:items-start sm:pt-[16vh] sm:pb-0 ${
        open ? '' : 'pointer-events-none'
      }`}
    >
      <div
        className={`absolute inset-0 bg-scrim transition-opacity duration-150 motion-reduce:transition-none ${open ? 'opacity-100' : 'opacity-0'}`}
        onClick={() => close()}
      />
      <div
        ref={dialogRef}
        className={`relative flex w-full max-h-[70dvh] flex-col overflow-hidden border border-rule-2 bg-raised text-ink shadow-overlay motion-reduce:animate-none sm:max-h-[60vh] sm:w-[min(94vw,40rem)] ${
          open ? 'bm-pop-in' : 'bm-pop-out motion-reduce:invisible'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b border-rule px-4 py-2">
          <div aria-live="polite" className="sr-only">{announcement}</div>
          <div className="flex items-center gap-2">
            <input
              ref={inputRef}
              name="bm-palette"
              value={input}
              onKeyDown={onKeyDown}
              onChange={(e) => {
                setInput(e.target.value)
                setActiveIndex(0)
              }}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={t('Search man pages…')}
              className="h-10 w-full min-w-0 flex-1 bg-transparent text-base text-ink placeholder:text-ink-3"
              aria-label={t('Command palette input')}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={items.length > 0}
              aria-controls="bm-palette-list"
              aria-activedescendant={items.length ? `bm-palette-option-${safeActiveIndex}` : undefined}
            />
            {modeHint ? (
              <span className="shrink-0 small-caps text-sm text-ink-3">
                {modeHint}
              </span>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2" role="region" aria-label={t('Command palette results')}>
          {message ? <div className="p-3 text-sm text-ink-3">{message}</div> : null}

          <div id="bm-palette-list" role="listbox" className="space-y-0.5" onMouseDown={(e) => e.preventDefault()}>
            {items.map((item, idx) => (
              <div
                key={item.id}
                id={`bm-palette-option-${idx}`}
                role="option"
                aria-selected={idx === safeActiveIndex}
                tabIndex={-1}
                className={ROW}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={item.run}
              >
                <div className={`${LABEL} ${item.page ? 'font-serif text-base' : 'text-sm'}`}>
                  {item.prefix ? <span aria-hidden="true">{item.prefix} </span> : null}
                  {item.label}
                </div>
                {item.badge ? <span className="shrink-0 small-caps text-sm text-ink-3">{item.badge}</span> : null}
                {item.detail ? <div className={DETAIL}>{item.detail}</div> : null}
                {item.bookmarked ? (
                  <div className="shrink-0 text-xs text-ink-3">
                    <span aria-hidden="true">★</span>
                    <span className="sr-only">{t('Bookmarked')}</span>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-x-4 border-t border-rule px-4 text-xs text-ink-3 sm:flex-wrap sm:gap-y-1.5 sm:py-2">
          <span className="hidden items-center gap-1.5 sm:flex">
            <Kbd>↑↓</Kbd> {t('navigate')}
          </span>
          <span className="hidden items-center gap-1.5 sm:flex">
            <Kbd>↵</Kbd> {t('open')}
          </span>
          <span className="hidden items-center gap-1.5 sm:flex">
            <Kbd>esc</Kbd> {t('close')}
          </span>
          <span className="font-mono sm:ml-auto">{t('> actions · # headings · @distro')}</span>
          <button type="button" className={CLOSE} onClick={close}>{t('Close')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
