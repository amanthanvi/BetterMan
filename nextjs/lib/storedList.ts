import { parseStoredJson, readStorage } from './browserStorage'

// Bookmarks and recent history predate the versioned localStorage envelope.
export function readList(key: string): { items: unknown[]; lastCleared?: number } {
  const value = parseStoredJson(readStorage(key))
  if (Array.isArray(value)) return { items: value }
  if (value?.version !== 1) return { items: [] }
  return {
    items: Array.isArray(value.items) ? value.items : [],
    lastCleared: typeof value.lastCleared === 'number' ? value.lastCleared : undefined,
  }
}

export function writeList(key: string, event: string, store: { version: 1; items: unknown[] }) {
  try {
    localStorage.setItem(key, JSON.stringify(store))
  } catch {
    // Readers still recheck what was actually saved.
  }
  try {
    window.dispatchEvent(new CustomEvent(event))
  } catch {
    // ignore
  }
}
