import type { GetServerSidePropsContext } from 'next'
import { getFunctionName, type FunctionReference } from 'convex/server'
import { NextRequest, type NextFetchEvent } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Release B is promoted while the proxy cannot read the release, so it still
 * keys views on A, its last known one. Convex answers the pages themselves, from
 * B. Each URL kind runs through the real proxy and its real renderer: no B answer
 * may be stored under A, in the data cache or at the edge.
 */
const backend = vi.hoisted(() => ({ active: 'A' as 'A' | 'B', infoDown: false, infoMs: 0, store: new Map<string, unknown>(), forwarded: new Headers() }))

// The data cache: an entry is stored only when the function returns.
vi.mock('next/cache', () => ({
  unstable_cache: <A extends unknown[], R>(fn: (...args: A) => Promise<R>, key: string[]) => async (...args: A) => {
    const id = JSON.stringify([key, args])
    if (backend.store.has(id)) return backend.store.get(id) as R
    const value = await fn(...args)
    backend.store.set(id, value)
    return value
  },
}))
vi.mock('next/headers', () => ({ headers: async () => backend.forwarded, cookies: async () => ({ get: () => undefined }) }))
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('notFound') },
  redirect: (to: string) => { throw new Error(`307 ${to}`) },
  permanentRedirect: (to: string) => { throw new Error(`308 ${to}`) },
}))
vi.mock('./rateLimit', () => ({ isRateLimited: async () => false }))
vi.mock('./manText', () => ({ renderManText: (data: { page: { datasetReleaseId: string } }) => `release ${data.page.datasetReleaseId}` }))
vi.mock('./convexClient', () => ({ getConvexClient: () => ({ query: answer, action: answer }) }))

async function answer(ref: FunctionReference<'query' | 'action'>, args: { name?: string; section?: string; locale?: string; distro?: string }): Promise<unknown> {
  const { active } = backend
  const english = `en-${active}`
  const german = `de-${active}`
  switch (getFunctionName(ref)) {
    case 'queries:getInfo':
      if (backend.infoDown) throw new Error('down')
      if (backend.infoMs) await new Promise((resolve) => setTimeout(resolve, backend.infoMs))
      return { datasetReleaseId: args.distro === 'arch' ? 'uninitialized' : english, distro: 'debian', locale: 'en', pageCount: 1, lastUpdated: '2026-10-28T00:00:00Z', ...(args.locale ? { translation: { locale: args.locale, datasetReleaseId: german } } : {}) }
    case 'content:getManByNameAndSection': {
      if (args.name === 'gone') return { kind: 'not_found', datasetReleaseId: english, translation: { state: 'missing', translatedReleaseId: german } }
      const data = {
        page: { id: 'p', name: args.name, section: '1', title: '', description: '', datasetReleaseId: args.locale ? german : english, hasParseWarnings: false },
        content: { blocks: [], toc: [], synopsis: [], options: [], seeAlso: [] }, variants: [],
      }
      return { kind: 'page', data, ...(args.locale ? { translation: { state: 'translated', englishReleaseId: english, englishHasRoute: true } } : {}) }
    }
    case 'queries:resolveManByName':
      return { kind: 'page', name: args.name, section: active === 'A' ? '1' : '9', title: '', description: '', datasetReleaseId: args.locale ? german : english }
    case 'queries:getRelated':
      return { items: [], datasetReleaseId: args.locale ? german : english }
    case 'queries:suggest':
      return { query: args.name, suggestions: [], datasetReleaseId: english }
    case 'queries:listManDistros':
      return { distros: ['debian'], datasetReleaseIds: [english] }
    default:
      throw new Error(`unexpected ${getFunctionName(ref)}`)
  }
}

import ShortUrlPage from '../app/[...short]/page'
import { GET as text } from '../app/plain-text/[...page]/route'
import { getServerSideProps as nameProps } from '../pages/man/[name]/index'
import { getServerSideProps as pageProps } from '../pages/man/[name]/[section]'
import { proxy } from '../proxy'
import { PENDING_READ_MAX_MS, REFRESH_WAIT_MS, RELEASE_TTL_MS, resetReleaseCache } from './manRelease'

type Answer = { key: string; status: number; location: string | null; shared: boolean }

/** One request through the proxy, then the renderer its path belongs to, with only what the proxy forwarded. */
async function visit(path: string): Promise<Answer> {
  const url = new URL(`https://betterman.test${path}`)
  const proxied = await proxy(new NextRequest(url))
  const forwarded = new Headers([...proxied.headers].flatMap(([key, value]) => key.startsWith('x-middleware-request-') ? [[key.slice('x-middleware-request-'.length), value] as [string, string]] : []))
  const rewrite = proxied.headers.get('x-middleware-rewrite')
  const target = rewrite ? new URL(rewrite) : url
  const key = target.searchParams.get('__bm_release') ?? (JSON.parse(forwarded.get('x-bm-release')!) as { datasetReleaseId: string }).datasetReleaseId
  const segments = url.pathname.split('/').slice(1)

  if (segments[0] !== 'man') {
    backend.forwarded = forwarded
    const location = await ShortUrlPage({ params: Promise.resolve({ short: segments }), searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) })
      .then(() => null, (err: Error) => err.message.split(' ')[1])
    return { key, status: 307, location, shared: proxied.headers.get('cache-control') !== 'private, no-store' }
  }
  if (url.pathname.endsWith('.txt')) {
    const response = await text(new Request(target, { headers: forwarded }), { params: Promise.resolve({ page: [segments[1], segments[2].slice(0, -4)] }) })
    return { key, status: response.status, location: response.headers.get('location'), shared: response.headers.get('cache-control') !== 'private, no-store' }
  }
  const res = { statusCode: 200, headers: {} as Record<string, string>, setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value } }
  const params = { name: segments[1], ...(segments[2] ? { section: segments[2] } : {}) }
  const ctx = { params, query: { ...Object.fromEntries(target.searchParams), ...params }, req: { headers: Object.fromEntries(forwarded), url: path }, res } as unknown as GetServerSidePropsContext
  const result = await (segments[2] ? pageProps(ctx) : nameProps(ctx))
  const shared = res.headers['cache-control'] !== 'private, no-store' && Boolean(res.headers['cdn-cache-control'])
  return { key, status: 'redirect' in result ? 307 : res.statusCode, location: 'redirect' in result ? result.redirect.destination : null, shared }
}

/** Lookups B answered that are stored under a key that does not name B, where a rollback would find them again. */
const misfiled = () => [...backend.store].filter(([key, value]) => JSON.stringify(value).includes('-B') && !key.includes('-B'))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  vi.stubEnv('BM_RELEASE_TOKEN', 'stall-test-token')
  vi.stubEnv('BM_RESERVED_PATH_SEGMENTS', 'man/api/search/section')
  resetReleaseCache()
  backend.store.clear()
  backend.active = 'A'
  backend.infoDown = false
  backend.infoMs = 0
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it.each([
  ['a page', '/man/probe/1', 'en-A', true],
  ['a miss', '/man/gone/1', 'en-A', true],
  ['a name', '/man/probe', 'en-A', true],
  ['a translated page', '/man/probe/1?lang=de', 'en-A~de:de-A', true],
  ['a translated miss', '/man/gone/1?lang=de', 'en-A~de:de-A', true],
  ['a translated name', '/man/probe?lang=de', 'en-A~de:de-A', true],
  ['plain text', '/man/probe/1.txt', 'en-A', true],
  ['a short URL', '/probe', 'en-A', false],
  ['a translated short URL', '/probe?lang=de', 'en-A', false],
])('keeps %s on the last known release without storing what a newer one answered', async (_kind, path, key, shareable) => {
  // Learn A, and prove the harness sees a shared answer when the key and the answer agree.
  const before = await visit(path)
  expect(before).toMatchObject({ key, shared: shareable })
  expect(backend.store.size).toBeGreaterThan(0)

  // The release read fails from here on, B is promoted, and nothing is cached yet.
  backend.store.clear()
  backend.infoDown = true
  backend.active = 'B'
  vi.setSystemTime(RELEASE_TTL_MS)
  const during = await visit(path)
  expect(during).toMatchObject({ key, shared: false })
  expect(misfiled()).toEqual([])

  // A rollback finds A's answers under A's key, not B's.
  backend.active = 'A'
  expect(await visit(path)).toEqual(before)

  // Once the read answers again, B gets its own key and is shared under it.
  backend.store.clear()
  backend.infoDown = false
  backend.active = 'B'
  vi.setSystemTime(2 * RELEASE_TTL_MS)
  expect(await visit(path)).toMatchObject({ key: key.replaceAll('-A', '-B'), shared: shareable })
})

describe('a read that is still unanswered when the response goes out', () => {
  type Kept = { at: number; settledAt: number | null }

  /** One request through the proxy: how long it took, the release it was keyed on, and what it handed to `waitUntil`. */
  async function view(path: string, withEvent = true) {
    const start = Date.now()
    const kept: Kept[] = []
    const event = { waitUntil: (work: Promise<unknown>) => {
      const entry: Kept = { at: Date.now() - start, settledAt: null }
      kept.push(entry)
      void work.then(() => { entry.settledAt = Date.now() - start })
    } } as unknown as NextFetchEvent
    let done: { release: string; waited: number; kept: Kept[] } | undefined
    void proxy(new NextRequest(`https://betterman.test${path}`), withEvent ? event : undefined).then((response) => {
      const release = response.headers.get('x-middleware-request-x-bm-release')!
      done = { release: release === 'unknown' ? release : (JSON.parse(release) as { datasetReleaseId: string }).datasetReleaseId, waited: Date.now() - start, kept }
    })
    await vi.advanceTimersByTimeAsync(0)
    while (!done) await vi.advanceTimersToNextTimerAsync()
    return done
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 })
    // The CSP hash is real async work that fake timers do not wait for.
    vi.stubEnv('CSP_ENABLED', 'false')
  })

  it.each([
    ['a page', '/man/probe/1', 1],
    ['a translated page', '/man/probe/1?lang=de', 1],
    ['plain text', '/man/probe/1.txt', 1],
    ['a short URL', '/probe', 1],
    // Its own release, then Debian's: two waits.
    ['a page of a distro without a release', '/man/probe/1?distro=arch', 2],
  ])('keeps the server up until it has the answer: %s', async (_kind, path, waits) => {
    // Nothing to keep up for when the read answers in time, or the lookup is cached.
    backend.infoMs = REFRESH_WAIT_MS - 1
    expect(await view(path)).toMatchObject({ release: 'en-A', kept: [] })
    expect(await view(path)).toMatchObject({ release: 'en-A', waited: 0, kept: [] })
    vi.setSystemTime(RELEASE_TTL_MS * 2)
    expect(await view(path)).toMatchObject({ release: 'en-A', kept: [] })

    backend.active = 'B'
    backend.infoMs = 800
    vi.setSystemTime(RELEASE_TTL_MS * 4)
    const slow = await view(path)
    expect(slow).toMatchObject({ release: 'en-A', waited: waits * REFRESH_WAIT_MS, kept: [{ settledAt: null }] })
    const answered = (waits - 1) * REFRESH_WAIT_MS + 800
    await vi.advanceTimersByTimeAsync(answered - slow.waited)
    expect(slow.kept).toEqual([{ at: slow.waited, settledAt: answered }])
    expect(await view(path)).toMatchObject({ release: 'en-B', waited: 0, kept: [] })
  })

  it.each(['/man/probe/1?distro=arch', '/man/probe/1?distro=arch&lang=de'])('keeps a fresh server up for Debian\'s read too, which starts after the view gave up: %s', async (path) => {
    // Nothing known, no release of its own, and each read outlasts the view.
    backend.infoMs = 2000
    const first = await view(path)
    expect(first).toMatchObject({ release: 'unknown', kept: [{ settledAt: null }] })
    await vi.advanceTimersByTimeAsync(4000 - first.waited)
    expect(first.kept).toEqual([{ at: first.waited, settledAt: 4000 }])
    expect(await view(path)).toMatchObject({ release: 'en-A', waited: 0, kept: [] })
  })

  it('stops keeping the server up for a hung read, however many views it had', async () => {
    await view('/man/probe/1')
    backend.infoMs = 10 * RELEASE_TTL_MS
    vi.setSystemTime(RELEASE_TTL_MS)
    const first = await view('/man/probe/1')
    await vi.advanceTimersByTimeAsync(2000)
    const later = await view('/man/probe/1')
    await vi.advanceTimersByTimeAsync(PENDING_READ_MAX_MS)
    // Both are let go at the same moment, counted from when the read was sent.
    expect(first.kept).toEqual([{ at: REFRESH_WAIT_MS, settledAt: PENDING_READ_MAX_MS }])
    expect(later.kept).toEqual([{ at: 0, settledAt: PENDING_READ_MAX_MS - REFRESH_WAIT_MS - 2000 }])
    const after = await view('/man/probe/1')
    await vi.advanceTimersByTimeAsync(0)
    expect(after.kept.every(({ settledAt }) => settledAt === 0)).toBe(true)
  })

  it('needs no event', async () => {
    await view('/man/probe/1')
    backend.infoMs = 800
    vi.setSystemTime(RELEASE_TTL_MS)
    expect(await view('/man/probe/1', false)).toMatchObject({ release: 'en-A', waited: REFRESH_WAIT_MS })
  })
})
