import { readList, writeList } from './storedList'

export type RecentItem =
  | {
      kind: 'page'
      name: string
      section: string
      description?: string
      at: number
    }
  | {
      kind: 'search'
      query: string
      at: number
    }

export type RecentStore = {
  version: 1
  items: RecentItem[]
  lastCleared?: number
}

export const RECENT_STORAGE_KEY = 'bm-recent'
export const RECENT_EVENT = 'bm:recent-changed'

const MAX_ITEMS = 120

function parseItems(raw: unknown[]): RecentItem[] {
  const parsed: RecentItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const { kind, at, name, section, description, query } = item as Record<string, unknown>
    if (typeof at !== 'number') continue
    if (kind === 'page' && typeof name === 'string' && typeof section === 'string') {
      parsed.push({ kind, name, section, description: typeof description === 'string' ? description : undefined, at })
    } else if (kind === 'search' && typeof query === 'string') {
      parsed.push({ kind, query, at })
    }
  }
  return parsed
}

function writeStore(store: RecentStore) {
  writeList(RECENT_STORAGE_KEY, RECENT_EVENT, normalizeStore(store))
}

function normalizeStore(store: RecentStore): RecentStore {
  store.items.sort((a, b) => b.at - a.at)
  return { version: 1, items: store.items.slice(0, MAX_ITEMS), lastCleared: store.lastCleared }
}

export function getRecentStore(): RecentStore {
  const { items, lastCleared } = readList(RECENT_STORAGE_KEY)
  return normalizeStore({ version: 1, items: parseItems(items), lastCleared })
}

export function getRecent(): RecentItem[] {
  return getRecentStore().items
}

export function clearRecent() {
  writeStore({ version: 1, items: [], lastCleared: Date.now() })
}

export function recordRecentPage(opts: { name: string; section: string; description?: string }) {
  const item: RecentItem = {
    kind: 'page',
    name: opts.name,
    section: opts.section,
    description: opts.description,
    at: Date.now(),
  }

  const store = getRecentStore()
  const without = store.items.filter((x) => !(x.kind === 'page' && x.name === item.name && x.section === item.section))
  writeStore({ ...store, items: [item, ...without] })
}

export function recordRecentSearch(query: string) {
  const q = query.trim()
  if (!q) return

  const item: RecentItem = { kind: 'search', query: q, at: Date.now() }
  const store = getRecentStore()
  const without = store.items.filter((x) => !(x.kind === 'search' && x.query === item.query))
  writeStore({ ...store, items: [item, ...without] })
}
