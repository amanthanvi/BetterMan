import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_PREFS,
  READING_PREFS_COOKIE,
  READING_PREFS_STORAGE_KEY,
  getStoredReadingPrefs,
  prefsFromCookie,
  resetReadingPrefs,
  restoreReadingPrefs,
  setReadingPrefs,
} from './readingPrefs'
import type { ReadingPreferences } from './readingPrefs'

const saved: ReadingPreferences = { version: 1, fontSize: 'large' }

// What every visitor who saved preferences before #409 has in localStorage and the cookie.
const savedBeforePruning = {
  version: 1,
  fontSize: 'large',
  fontFamily: 'mono',
  lineHeight: 'compact',
  columnWidth: 'wide',
  codeTheme: 'dark',
}

const legacyDefaults = {
  version: 1,
  fontSize: 'medium',
  fontFamily: 'serif',
  lineHeight: 'relaxed',
  columnWidth: 'normal',
  codeTheme: 'auto',
}

function stubBrowser(stored: string | null, cookie = '') {
  const store = new Map<string, string>()
  if (stored !== null) store.set(READING_PREFS_STORAGE_KEY, stored)
  const cookieWrites: string[] = []
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  })
  vi.stubGlobal('document', {
    get cookie() {
      return cookie
    },
    set cookie(value: string) {
      cookieWrites.push(value)
    },
  })
  return { store, cookieWrites }
}

const cookieWrite = (value: string) => `${READING_PREFS_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax`

afterEach(() => vi.unstubAllGlobals())

it('defaults to the CSS fallback size and keeps no other axis', () => {
  expect(DEFAULT_PREFS).toEqual({ version: 1, fontSize: 'medium' })
})

describe('prefsFromCookie', () => {
  it('parses a saved cookie value', () => {
    expect(prefsFromCookie(JSON.stringify(saved))).toEqual(saved)
  })

  it('keeps the font size from a cookie saved with the removed axes', () => {
    expect(prefsFromCookie(JSON.stringify(savedBeforePruning))).toEqual(saved)
  })

  it.each([
    { fontFamily: 'comic' },
    { lineHeight: 3 },
    { columnWidth: null },
    { codeTheme: ['dark'] },
    { fontFamily: undefined, lineHeight: undefined, columnWidth: undefined, codeTheme: undefined },
  ])('ignores removed axes whatever they hold: %o', (removed) => {
    expect(prefsFromCookie(JSON.stringify({ ...savedBeforePruning, ...removed }))).toEqual(saved)
  })

  it.each([
    undefined,
    '',
    'garbage',
    'null',
    '"large"',
    JSON.stringify({ ...saved, version: 2 }),
    JSON.stringify({ version: 1 }),
    JSON.stringify({ ...savedBeforePruning, fontSize: 'huge' }),
  ])('falls back to defaults for %s', (raw) => {
    expect(prefsFromCookie(raw)).toEqual(DEFAULT_PREFS)
  })
})

describe('reading preference persistence', () => {
  it('does not write a cookie for visitors without saved preferences', () => {
    const { cookieWrites } = stubBrowser(null)
    expect(restoreReadingPrefs()).toBeNull()
    expect(cookieWrites).toEqual([])
  })

  it('does not write a cookie when stored preferences are invalid', () => {
    const { cookieWrites } = stubBrowser('garbage')
    expect(restoreReadingPrefs()).toBeNull()
    expect(cookieWrites).toEqual([])
  })

  it('prefers localStorage and refreshes the cookie from it', () => {
    const { cookieWrites } = stubBrowser(JSON.stringify(saved))
    expect(restoreReadingPrefs()).toEqual(saved)
    expect(cookieWrites).toEqual([cookieWrite(JSON.stringify(saved))])
  })

  it('restores the font size from a blob saved with the removed axes and rewrites the cookie without them', () => {
    const old = JSON.stringify({ ...savedBeforePruning, fontFamily: 'comic' })
    const { cookieWrites } = stubBrowser(old, `${READING_PREFS_COOKIE}=${encodeURIComponent(old)}`)
    expect(getStoredReadingPrefs()).toEqual(saved)
    expect(restoreReadingPrefs()).toEqual(saved)
    expect(cookieWrites).toEqual([cookieWrite(JSON.stringify(saved))])
  })

  it('treats the old defaults stored by a legacy reset as unsaved', () => {
    const { store, cookieWrites } = stubBrowser(JSON.stringify(legacyDefaults))
    expect(restoreReadingPrefs()).toBeNull()
    expect(store.has(READING_PREFS_STORAGE_KEY)).toBe(false)
    expect(cookieWrites).toEqual([])
  })

  it('keeps the old defaults when they were saved with the cookie', () => {
    const value = JSON.stringify(legacyDefaults)
    const { cookieWrites } = stubBrowser(value, `${READING_PREFS_COOKIE}=${encodeURIComponent(value)}`)
    expect(restoreReadingPrefs()).toEqual({ version: 1, fontSize: 'medium' })
    expect(cookieWrites).toHaveLength(1)
  })

  it('saves to both stores, and reset clears both instead of saving the defaults', () => {
    const { store, cookieWrites } = stubBrowser(JSON.stringify(savedBeforePruning))
    setReadingPrefs(saved)
    expect(store.get(READING_PREFS_STORAGE_KEY)).toBe(JSON.stringify(saved))
    expect(prefsFromCookie(decodeURIComponent(cookieWrites[0].split(';')[0].split('=')[1]))).toEqual(saved)

    resetReadingPrefs()
    expect(store.has(READING_PREFS_STORAGE_KEY)).toBe(false)
    expect(cookieWrites[1]).toBe(`${READING_PREFS_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`)
  })
})
