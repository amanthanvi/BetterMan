'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'

import { readStorage, writeCookie, writeStorage } from '../../lib/browserStorage'

export type ThemeMode = 'system' | 'light' | 'dark'

type ThemeContextValue = {
  mode: ThemeMode
  setMode: (mode: ThemeMode) => void
  cycle: () => void
  resolved: 'light' | 'dark'
}

const THEME_KEY = 'bm-theme'
const COOKIE_MODE = 'bm-theme'
const COOKIE_RESOLVED = 'bm-theme-resolved'

function readStoredTheme(): ThemeMode {
  const raw = readStorage(THEME_KEY)
  return raw === 'light' || raw === 'dark' ? raw : 'system'
}

function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode
  if (typeof window === 'undefined') return 'light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(() => readStoredTheme())
  const [resolved, setResolved] = useState<'light' | 'dark'>(() => resolveTheme(mode))

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next)
    writeStorage(THEME_KEY, next)
    writeCookie(COOKIE_MODE, next)
  }, [])

  const cycle = useCallback(() => {
    setMode(mode === 'system' ? 'light' : mode === 'light' ? 'dark' : 'system')
  }, [mode, setMode])

  useEffect(() => {
    const apply = () => setResolved(resolveTheme(mode))
    apply()
    if (mode !== 'system') return

    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => apply()
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [mode])

  useEffect(() => {
    document.documentElement.dataset.theme = resolved
    writeCookie(COOKIE_RESOLVED, resolved)
  }, [resolved])

  useEffect(() => {
    writeCookie(COOKIE_MODE, mode)
  }, [mode])

  const value = useMemo(() => ({ mode, setMode, cycle, resolved }), [cycle, mode, resolved, setMode])

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within <ThemeProvider>')
  return ctx
}
