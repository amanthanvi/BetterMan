import { parseStoredJson, readStorage, writeCookie, writeStorage } from './browserStorage'

export type ReadingPreferences = {
  version: 1
  fontSize: 'small' | 'medium' | 'large' | 'xlarge'
}

export const READING_PREFS_STORAGE_KEY = 'bm-reading-prefs'
export const READING_PREFS_COOKIE = 'bm-reading-prefs'

// Matches the unset fallback in globals.css, so a visitor without saved
// preferences renders the same before and after hydration.
const DEFAULT_PREFS: ReadingPreferences = {
  version: 1,
  fontSize: 'medium',
}

// Version 1 blobs saved before #409 also carry fontFamily, lineHeight,
// columnWidth and codeTheme. Those axes are gone, so their keys are ignored
// whatever they hold, and the saved font size still applies.
function parsePrefs(r: Record<string, unknown> | null): ReadingPreferences | null {
  if (!r || r.version !== 1) return null
  const fontSize = r.fontSize
  if (fontSize !== 'small' && fontSize !== 'medium' && fontSize !== 'large' && fontSize !== 'xlarge') return null
  return { version: 1, fontSize }
}

// `raw` is the cookie value as Next.js returns it, already URI-decoded.
export function prefsFromCookie(raw: string | undefined): ReadingPreferences {
  return parsePrefs(parseStoredJson(raw)) ?? DEFAULT_PREFS
}

// Saved preferences from localStorage, or null when there are none.
export function getStoredReadingPrefs(): ReadingPreferences | null {
  return parsePrefs(parseStoredJson(readStorage(READING_PREFS_STORAGE_KEY)))
}

// Before the cookie existed, Reset stored these old defaults in localStorage.
const LEGACY_DEFAULTS: Record<string, unknown> = {
  version: 1,
  fontSize: 'medium',
  fontFamily: 'serif',
  lineHeight: 'relaxed',
  columnWidth: 'normal',
  codeTheme: 'auto',
}

function hasCookie(): boolean {
  try {
    return document.cookie.split(';').some((entry) => entry.trim().startsWith(`${READING_PREFS_COOKIE}=`))
  } catch {
    return false
  }
}

// localStorage wins after hydration. Refreshing the cookie from it corrects a
// missing or stale cookie, including one saved before the cookie existed.
export function restoreReadingPrefs(): ReadingPreferences | null {
  const raw = parseStoredJson(readStorage(READING_PREFS_STORAGE_KEY))
  const stored = parsePrefs(raw)
  if (!raw || !stored) return null
  // The old defaults without a cookie are a legacy reset, not a choice. Every
  // save since then also writes the cookie, so a deliberate choice keeps it.
  if (Object.entries(LEGACY_DEFAULTS).every(([key, value]) => raw[key] === value) && !hasCookie()) {
    writeStorage(READING_PREFS_STORAGE_KEY, null)
    return null
  }
  writeCookie(READING_PREFS_COOKIE, JSON.stringify(stored))
  return stored
}

export function setReadingPrefs(prefs: ReadingPreferences) {
  const json = JSON.stringify(prefs)
  writeStorage(READING_PREFS_STORAGE_KEY, json)
  writeCookie(READING_PREFS_COOKIE, json)
}

// Clears saved preferences rather than saving the defaults, so future
// default changes reach this visitor too.
export function resetReadingPrefs() {
  writeStorage(READING_PREFS_STORAGE_KEY, null)
  writeCookie(READING_PREFS_COOKIE, '', 0)
}

export { DEFAULT_PREFS }
