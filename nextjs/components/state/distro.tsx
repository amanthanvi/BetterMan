'use client'

import { createContext, useContext, useEffect, useMemo, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'

import type { Distro } from '../../lib/distro'
import { DISTRO_COOKIE, DISTRO_STORAGE_KEY, normalizeDistro } from '../../lib/distro'

type DistroContextValue = {
  /** What the current URL shows: `?distro=`, else the stored default. */
  distro: Distro
  /** The URL's own `?distro=`, which in-app links carry; null for a bare URL. */
  urlDistro: Distro | null
  /** The stored default distro. */
  preferred: Distro
  isNavigating: boolean
  startNavigation: (action: () => void) => void
  startManualNavigation: (source: HTMLAnchorElement | 'palette') => void
}

function writeCookie(distro: Distro) {
  try {
    document.cookie = `${DISTRO_COOKIE}=${encodeURIComponent(distro)}; Path=/; Max-Age=31536000; SameSite=Lax`
  } catch {
    // ignore
  }
}

function readStoredDistro(): Distro | null {
  try {
    return normalizeDistro(localStorage.getItem(DISTRO_STORAGE_KEY))
  } catch {
    // ignore
  }
  return null
}

const DistroContext = createContext<DistroContextValue | null>(null)

export function DistroProvider({
  children,
  initialCookieDistro,
}: {
  children: React.ReactNode
  initialCookieDistro?: Distro
}) {
  // Nullable only because a pages/ route exists; App Router pages always have it.
  const searchParams = useSearchParams()
  const [transitioning, startNavigation] = useTransition()
  const [manual, startManualNavigation] = useState<HTMLAnchorElement | 'palette' | null>(null)
  const isNavigating = transitioning || manual !== null

  // Manuals are full documents. Next's router would request the same HTML
  // twice, so keep the pending feedback until we leave, cancel or come back.
  useEffect(() => {
    if (!manual) return
    const link = manual === 'palette' ? null : manual
    link?.setAttribute('data-bm-link-pending', '')
    const reset = () => startManualNavigation(null)
    const controller = new AbortController()
    const { signal } = controller
    window.addEventListener('pageshow', reset, { signal })
    // Stop has no cross-browser event. Clear stale feedback when the reader
    // resumes editing or clicks again, before a new action starts.
    window.addEventListener('click', reset, { signal, capture: true })
    window.addEventListener('input', reset, { signal, capture: true })
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') reset()
    }, { signal })
    return () => {
      controller.abort()
      link?.removeAttribute('data-bm-link-pending')
    }
  }, [manual])

  const urlDistro = normalizeDistro(searchParams?.get('distro'))

  // `?distro=` overrides what this URL shows.
  const [preferred, setPreferred] = useState<Distro>(() => initialCookieDistro ?? 'debian')
  const distro = urlDistro ?? preferred

  useEffect(() => {
    const stored = readStoredDistro()
    if (!stored) return
    setPreferred(stored)
    writeCookie(stored)
  }, [])

  const value = useMemo(
    () => ({ distro, urlDistro, preferred, isNavigating, startNavigation, startManualNavigation }),
    [distro, urlDistro, preferred, isNavigating, startNavigation],
  )
  return <DistroContext.Provider value={value}>{children}</DistroContext.Provider>
}

export function useDistro(): DistroContextValue {
  const ctx = useContext(DistroContext)
  if (!ctx) throw new Error('useDistro must be used within <DistroProvider>')
  return ctx
}
