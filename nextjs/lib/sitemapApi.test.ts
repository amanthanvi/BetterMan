import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const HOUR = 3_600_000
const DAY = 24 * HOUR

// Like Next's data cache: entries are found by key and arguments, expire, and are never errors.
const mocks = vi.hoisted(() => ({ query: vi.fn(), cache: new Map<string, { value: unknown; at: number }>() }))
vi.mock('next/cache', () => ({
  unstable_cache: <A extends unknown[], R>(fn: (...args: A) => Promise<R>, keyParts: string[], options: { revalidate: number | false }) =>
    async (...args: A) => {
      const key = JSON.stringify([keyParts, args])
      const hit = mocks.cache.get(key)
      if (hit && (options.revalidate === false || Date.now() - hit.at <= options.revalidate * 1000)) return hit.value
      const value = await fn(...args)
      mocks.cache.set(key, { value, at: Date.now() })
      return value
    },
}))
vi.mock('./convexClient', () => ({ getConvexClient: () => mocks }))

import { fetchSeoSitemapPage } from './api'

/** Convex: `active` is in prod, `names` are its URLs under today's indexing rules, two to a chunk. */
const backend = { active: 'a', listed: null as string | null, names: ['cat', 'ls', 'tar'], reads: 0, failChunk: 0 }
const fetchPage = () => fetchSeoSitemapPage({ distro: 'debian', page: 1 })
const file = (datasetReleaseId: string, names: string[]) => ({ datasetReleaseId, items: names.map((name) => ({ name, section: '1' })), page: 1 })

beforeEach(() => {
  vi.useFakeTimers()
  mocks.cache.clear()
  Object.assign(backend, { active: 'a', listed: null, names: ['cat', 'ls', 'tar'], reads: 0, failChunk: 0 })
  mocks.query.mockImplementation(async (_fn: unknown, args: { paginationOpts?: { cursor: string | null } }) => {
    if (!args.paginationOpts) {
      return { urlsPerFile: 10000, items: [{ distro: 'debian', datasetReleaseId: backend.listed ?? backend.active, ingestedAt: '', pageCount: 3 }] }
    }
    backend.reads += 1
    if (backend.reads === backend.failChunk) throw new Error('Convex is down')
    const from = Number(args.paginationOpts.cursor ?? 0)
    const { items } = file(backend.active, backend.names.slice(from, from + 2))
    return { datasetReleaseId: backend.active, items, page: 1, isDone: from + 2 >= backend.names.length, continueCursor: String(from + 2) }
  })
})
afterEach(() => {
  vi.useRealTimers()
})

it('reads a release once a week, so a change to the indexing rules shows within that time', async () => {
  expect(await fetchPage()).toEqual(file('a', ['cat', 'ls', 'tar']))
  backend.names = ['ls', 'tar']
  vi.advanceTimersByTime(6 * DAY)
  expect(await fetchPage()).toEqual(file('a', ['cat', 'ls', 'tar']))
  expect(backend.reads).toBe(2)
  vi.advanceTimersByTime(DAY + HOUR)
  expect(await fetchPage()).toEqual(file('a', ['ls', 'tar']))
})

it('shows a promotion and a rollback as soon as the hourly release list does', async () => {
  await fetchPage()
  for (const active of ['b', 'a']) {
    backend.active = active
    vi.advanceTimersByTime(HOUR + 1000)
    expect(await fetchPage()).toEqual(file(active, ['cat', 'ls', 'tar']))
  }
  expect(backend.reads).toBe(4) // two chunks for each release, none for the rollback
})

it('serves the active release uncached when the listed release is stale or pruned', async () => {
  Object.assign(backend, { active: 'current', listed: 'pruned' })
  for (const reads of [2, 4]) {
    expect(await fetchPage()).toEqual(file('current', ['cat', 'ls', 'tar']))
    expect(backend.reads).toBe(reads)
  }
})

it('does not keep part of a file when a later chunk fails', async () => {
  backend.failChunk = 2
  await expect(fetchPage()).rejects.toThrow('Convex is down')
  expect(await fetchPage()).toEqual(file('a', ['cat', 'ls', 'tar']))
})
