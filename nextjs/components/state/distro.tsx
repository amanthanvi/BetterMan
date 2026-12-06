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
  const [isNavigating, startNavigation] = useTransition()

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
    () => ({ distro, urlDistro, preferred, isNavigating, startNavigation }),
    [distro, urlDistro, preferred, isNavigating, startNavigation],
  )
  return <DistroContext.Provider value={value}>{children}</DistroContext.Provider>
}

export function useDistro(): DistroContextValue {
  const ctx = useContext(DistroContext)
  if (!ctx) throw new Error('useDistro must be used within <DistroProvider>')
  return ctx
}
