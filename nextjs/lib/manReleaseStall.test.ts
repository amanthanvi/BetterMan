import type { GetServerSidePropsContext } from 'next'
import { getFunctionName, type FunctionReference } from 'convex/server'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/**
 * Release B is promoted while the proxy cannot read the release, so it still
 * keys views on A, its last known one. Convex answers the pages themselves, from
 * B. Each URL kind runs through the real proxy and its real renderer: no B answer
 * may be stored under A, in the data cache or at the edge.
 */
const backend = vi.hoisted(() => ({ active: 'A' as 'A' | 'B', infoDown: false, store: new Map<string, unknown>(), forwarded: new Headers() }))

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

async function answer(ref: FunctionReference<'query' | 'action'>, args: { name?: string; section?: string; locale?: string }): Promise<unknown> {
  const { active } = backend
  const english = `en-${active}`
  const german = `de-${active}`
  switch (getFunctionName(ref)) {
    case 'queries:getInfo':
      if (backend.infoDown) throw new Error('down')
      return { datasetReleaseId: english, distro: 'debian', locale: 'en', pageCount: 1, lastUpdated: '2026-10-28T00:00:00Z', ...(args.locale ? { translation: { locale: args.locale, datasetReleaseId: german } } : {}) }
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
import { RELEASE_TTL_MS, resetReleaseCache } from './manRelease'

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
