import { readList, writeList } from './storedList'

export type BookmarkItem = {
  name: string
  section: string
  description?: string
  addedAt: number
}

export type BookmarksStore = {
  version: 1
  items: BookmarkItem[]
}

export const BOOKMARKS_STORAGE_KEY = 'bm-bookmarks'
export const BOOKMARKS_EVENT = 'bm:bookmarks-changed'

const MAX_ITEMS = 200

function byDate(items: BookmarkItem[]): BookmarksStore {
  items.sort((a, b) => b.addedAt - a.addedAt)
  return { version: 1, items: items.slice(0, MAX_ITEMS) }
}

export function getBookmarks(): BookmarksStore {
  const items: BookmarkItem[] = []
  for (const item of readList(BOOKMARKS_STORAGE_KEY).items) {
    if (!item || typeof item !== 'object') continue
    const { name, section, addedAt, description } = item as Record<string, unknown>
    if (typeof name !== 'string' || typeof section !== 'string' || typeof addedAt !== 'number') continue
    items.push({ name, section, ...(typeof description === 'string' && description ? { description } : {}), addedAt })
  }
  return byDate(items)
}

type Page = Omit<BookmarkItem, 'addedAt'>

export function isBookmarked(page: Page): boolean {
  return getBookmarks().items.some((it) => it.name === page.name && it.section === page.section)
}

// An omitted target toggles the entry. Return undefined for a no-op.
function setBookmarked(page: Page, target?: boolean) {
  const { name, section, description } = page
  const { items } = getBookmarks()
  const next = items.filter((it) => it.name !== name || it.section !== section)
  const exists = next.length !== items.length
  if (exists === target) return
  if (!exists) next.unshift({ name, section, description, addedAt: Date.now() })
  writeList(BOOKMARKS_STORAGE_KEY, BOOKMARKS_EVENT, byDate(next))
  return !exists
}

export function addBookmark(page: Page): boolean {
  return setBookmarked(page, true) === true
}

export function removeBookmark(page: Page): boolean {
  return setBookmarked(page, false) === false
}

export function toggleBookmark(page: Page): boolean {
  return setBookmarked(page) === true
}
