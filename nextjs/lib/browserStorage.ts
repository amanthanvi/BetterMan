// Pages and the standalone manual reader share these preferences. A browser
// can deny either storage mechanism independently.
export function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function parseStoredJson(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null
  try {
    const raw: unknown = JSON.parse(json)
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // ignore
  }
}

export function writeCookie(name: string, value: string, maxAge = 31536000) {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
  } catch {
    // ignore
  }
}
