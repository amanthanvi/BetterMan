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

function parseJson(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null
  try {
    const raw: unknown = JSON.parse(json)
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// Version 1 blobs saved before #409 also carry fontFamily, lineHeight,
// columnWidth and codeTheme. Those axes are gone, so their keys are ignored
// whatever they hold, and the saved font size still applies.
function parsePrefs(json: string | null | undefined): ReadingPreferences | null {
  const r = parseJson(json)
  if (!r || r.version !== 1) return null
  const fontSize = r.fontSize
  if (fontSize !== 'small' && fontSize !== 'medium' && fontSize !== 'large' && fontSize !== 'xlarge') return null
  return { version: 1, fontSize }
}

function writeCookie(value: string, maxAge: number) {
  try {
    document.cookie = `${READING_PREFS_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
  } catch {
    // ignore
  }
}

// The server renders from this cookie. It is written only for saved
// preferences, so visitors without any keep following DEFAULT_PREFS.
function syncReadingPrefsCookie(prefs: ReadingPreferences) {
  writeCookie(JSON.stringify(prefs), 31536000)
}

// `raw` is the cookie value as Next.js returns it, already URI-decoded.
export function prefsFromCookie(raw: string | undefined): ReadingPreferences {
  return parsePrefs(raw) ?? DEFAULT_PREFS
}

function readStorage(): string | null {
  try {
    return localStorage.getItem(READING_PREFS_STORAGE_KEY)
  } catch {
    return null
  }
}

// Saved preferences from localStorage, or null when there are none.
export function getStoredReadingPrefs(): ReadingPreferences | null {
  return parsePrefs(readStorage())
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

function isLegacyReset(json: string | null): boolean {
  const r = parseJson(json)
  return !!r && Object.entries(LEGACY_DEFAULTS).every(([key, value]) => r[key] === value)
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
  const json = readStorage()
  const stored = parsePrefs(json)
  if (!stored) return null
  // The old defaults without a cookie are a legacy reset, not a choice. Every
  // save since then also writes the cookie, so a deliberate choice keeps it.
  if (isLegacyReset(json) && !hasCookie()) {
    try {
      localStorage.removeItem(READING_PREFS_STORAGE_KEY)
    } catch {
      // ignore
    }
    return null
  }
  syncReadingPrefsCookie(stored)
  return stored
}

export function setReadingPrefs(prefs: ReadingPreferences) {
  try {
    localStorage.setItem(READING_PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // ignore
  }
  syncReadingPrefsCookie(prefs)
}

// Clears saved preferences rather than saving the defaults, so future
// default changes reach this visitor too.
export function resetReadingPrefs() {
  try {
    localStorage.removeItem(READING_PREFS_STORAGE_KEY)
  } catch {
    // ignore
  }
  writeCookie('', 0)
}

export { DEFAULT_PREFS }
