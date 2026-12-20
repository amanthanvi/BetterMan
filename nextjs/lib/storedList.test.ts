import { afterEach, expect, it, vi } from 'vitest'

import { BOOKMARKS_EVENT, addBookmark, getBookmarks, removeBookmark, toggleBookmark } from './bookmarks'
import { RECENT_EVENT, getRecentStore, recordRecentSearch } from './recent'

afterEach(() => vi.unstubAllGlobals())

function browser(initial: unknown) {
  let raw = JSON.stringify(initial)
  const getItem = vi.fn(() => raw)
  const events: string[] = []
  vi.stubGlobal('localStorage', { getItem, setItem: (_: string, value: string) => { raw = value } })
  vi.stubGlobal('window', { dispatchEvent: (event: Event) => events.push(event.type) })
  return { getItem, events }
}

it.each(['legacy', 'v1'])('validates and caps %s entries after sorting', (format) => {
  const items: unknown[] = Array.from({ length: 202 }, (_, i) => ({
    name: String(i), section: '1', addedAt: i, kind: 'page', at: i, description: 3,
  }))
  items.push(null, { name: 'broken', addedAt: 999, at: 999 })
  browser(format === 'legacy' ? items : { version: 1, items, lastCleared: 42 })
  const bookmarks = getBookmarks()
  expect(bookmarks.items).toHaveLength(200)
  expect(bookmarks.items[0]).toEqual({ name: '201', section: '1', addedAt: 201 })
  const recent = getRecentStore()
  expect(recent.items).toHaveLength(120)
  expect(recent.items.at(-1)).toMatchObject({ name: '82' })
  expect(recent.lastCleared).toBe(format === 'legacy' ? undefined : 42)
})

it('toggles from one snapshot, removes duplicates and emits once per change', () => {
  const page = { name: 'tar', section: '1', addedAt: 1 }
  const { getItem, events } = browser([page, page, { ...page, section: '3' }])
  expect(toggleBookmark(page)).toBe(false)
  expect(getItem).toHaveBeenCalledTimes(1)
  expect(getBookmarks().items).toEqual([{ ...page, section: '3' }])
  expect(removeBookmark(page)).toBe(false)
  expect(addBookmark(page)).toBe(true)
  expect(addBookmark(page)).toBe(false)
  expect(events).toEqual([BOOKMARKS_EVENT, BOOKMARKS_EVENT])
})

it('ignores unknown versions and corrupt JSON and signals even a refused write', () => {
  const { getItem, events } = browser({ version: 2, items: [{ kind: 'search', query: 'tar', at: 1 }] })
  expect(getRecentStore().items).toEqual([])
  getItem.mockReturnValueOnce('{')
  expect(getBookmarks().items).toEqual([])
  vi.stubGlobal('localStorage', { getItem, setItem: () => { throw new Error('storage unavailable') } })
  recordRecentSearch('tar')
  expect(events).toEqual([RECENT_EVENT])
  expect(getRecentStore().items).toEqual([])
})
