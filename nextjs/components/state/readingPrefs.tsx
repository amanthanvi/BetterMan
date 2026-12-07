'use client'

import { createContext, useContext, useEffect, useMemo, useState } from 'react'

import type { ReadingPreferences } from '../../lib/readingPrefs'
import {
  DEFAULT_PREFS,
  READING_PREFS_STORAGE_KEY,
  getStoredReadingPrefs,
  restoreReadingPrefs,
} from '../../lib/readingPrefs'

type ReadingPrefsContextValue = {
  prefs: ReadingPreferences
}

const ReadingPrefsContext = createContext<ReadingPrefsContextValue | null>(null)

function applyToBody(prefs: ReadingPreferences) {
  try {
    document.body.dataset.bmFontSize = prefs.fontSize
  } catch {
    // ignore
  }
}

export function ReadingPrefsProvider({
  children,
  initialPrefs,
}: {
  children: React.ReactNode
  initialPrefs: ReadingPreferences
}) {
  // Start from the server's cookie value so hydration matches the body attributes.
  const [prefs, setPrefsState] = useState<ReadingPreferences>(initialPrefs)

  useEffect(() => {
    applyToBody(prefs)
  }, [prefs])

  useEffect(() => {
    const stored = restoreReadingPrefs()
    if (stored) setPrefsState(stored)

    const onStorage = (e: StorageEvent) => {
      if (e.key !== READING_PREFS_STORAGE_KEY) return
      setPrefsState(getStoredReadingPrefs() ?? DEFAULT_PREFS)
    }

    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const value = useMemo(() => ({ prefs }), [prefs])
  return <ReadingPrefsContext.Provider value={value}>{children}</ReadingPrefsContext.Provider>
}

export function useReadingPrefs(): ReadingPrefsContextValue {
  const ctx = useContext(ReadingPrefsContext)
  if (!ctx) throw new Error('useReadingPrefs must be used within <ReadingPrefsProvider>')
  return ctx
}
