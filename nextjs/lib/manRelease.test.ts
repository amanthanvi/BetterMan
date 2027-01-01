import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const convex = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('./convexClient', () => ({ getConvexClient: () => convex }))

import { createHash } from 'node:crypto'

import { MAN_BOOT_SCRIPT, manBootScriptHash } from './manBoot'
import { decodeReleaseHeader, encodeReleaseHeader, LAST_KNOWN_MAX_AGE_MS, REFRESH_WAIT_MS, RELEASE_TTL_MS, resetReleaseCache, servingRelease, servingReleases, trustedProxyRelease, trustedRelease } from './manRelease'

const info = (distro: string, datasetReleaseId = `2026-10-28+${distro}`) => ({ datasetReleaseId, distro, locale: 'en', pageCount: 7, lastUpdated: '2026-10-28T00:00:00Z' })

beforeEach(() => {
  resetReleaseCache()
  convex.query.mockReset()
  convex.query.mockImplementation(async (_ref: unknown, { distro }: { distro: string }) => info(distro))
})

it('asks Convex once per distro per TTL, then again after it', async () => {
  await expect(servingRelease('ubuntu', 0)).resolves.toMatchObject({ datasetReleaseId: '2026-10-28+ubuntu', distro: 'ubuntu', pageCount: 7 })
  await servingRelease('ubuntu', RELEASE_TTL_MS - 1)
  expect(convex.query).toHaveBeenCalledTimes(1)
  convex.query.mockResolvedValueOnce(info('ubuntu', '2026-10-29+ubuntu'))
  await expect(servingRelease('ubuntu', RELEASE_TTL_MS)).resolves.toMatchObject({ datasetReleaseId: '2026-10-29+ubuntu' })
  expect(convex.query).toHaveBeenCalledTimes(2)
})

it("keys a distro without a release on Debian's, which its pages fall back to", async () => {
  convex.query.mockImplementation(async (_ref: unknown, { distro }: { distro: string }) => (distro === 'arch' ? info('arch', 'uninitialized') : info(distro)))
  await expect(servingRelease('arch', 0)).resolves.toMatchObject({ datasetReleaseId: '2026-10-28+debian', distro: 'debian' })
})

it('remembers a failed read for the TTL rather than retrying every view', async () => {
  convex.query.mockRejectedValue(new Error('down'))
  await expect(servingRelease('debian', 0)).resolves.toBeNull()
  await expect(servingRelease('debian', 1)).resolves.toBeNull()
  expect(convex.query).toHaveBeenCalledTimes(1)
})

describe('while Convex is slow or failing', () => {
  beforeEach(() => void vi.useFakeTimers({ now: 0 }))
  afterEach(() => void vi.useRealTimers())

  const never = () => new Promise<never>(() => {})
  const after = <T,>(ms: number, value: T) => () => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
  /** What a view gets, and how long it waited for it. */
  async function view<T>(serve: () => Promise<T>): Promise<{ value: T; waited: number }> {
    const start = Date.now()
    let done: { value: T; waited: number } | undefined
    void serve().then((value) => { done = { value, waited: Date.now() - start } })
    await vi.advanceTimersByTimeAsync(0)
    while (!done) await vi.advanceTimersToNextTimerAsync()
    return done
  }
  const id = async (distro: 'debian' | 'ubuntu' | 'arch' = 'debian') => {
    const { value, waited } = await view(() => servingRelease(distro))
    return { id: value?.datasetReleaseId ?? null, waited }
  }

  it('keeps the last release after a failed read, at one read per TTL, and moves on with the next good one', async () => {
    await id()
    convex.query.mockRejectedValue(new Error('down'))
    vi.setSystemTime(RELEASE_TTL_MS)
    for (let i = 0; i < 50; i++) expect(await id()).toEqual({ id: '2026-10-28+debian', waited: 0 })
    expect(convex.query).toHaveBeenCalledTimes(2)
    convex.query.mockResolvedValue(info('debian', '2026-10-29+debian'))
    vi.setSystemTime(2 * RELEASE_TTL_MS)
    expect(await id()).toEqual({ id: '2026-10-29+debian', waited: 0 })
    expect(convex.query).toHaveBeenCalledTimes(3)
  })

  it('waits once for a slow read, together, and serves its answer from the moment it lands', async () => {
    await id()
    convex.query.mockImplementation(after(5000, info('debian', '2026-10-29+debian')))
    vi.setSystemTime(RELEASE_TTL_MS)
    const burst = await view(() => Promise.all(Array.from({ length: 50 }, () => servingRelease('debian'))))
    expect(burst.waited).toBe(REFRESH_WAIT_MS)
    expect(new Set(burst.value.map((release) => release?.datasetReleaseId))).toEqual(new Set(['2026-10-28+debian']))
    expect(await id()).toEqual({ id: '2026-10-28+debian', waited: 0 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(await id()).toEqual({ id: '2026-10-29+debian', waited: 0 })
    expect(convex.query).toHaveBeenCalledTimes(2)
  })

  it('prefers a new answer that arrives within the wait', async () => {
    await id()
    convex.query.mockImplementation(after(REFRESH_WAIT_MS - 1, info('debian', '2026-10-29+debian')))
    vi.setSystemTime(RELEASE_TTL_MS)
    expect(await id()).toEqual({ id: '2026-10-29+debian', waited: REFRESH_WAIT_MS - 1 })
  })

  it('asks again after the TTL when a read never answers', async () => {
    await id()
    convex.query.mockImplementation(never)
    vi.setSystemTime(RELEASE_TTL_MS)
    expect(await id()).toEqual({ id: '2026-10-28+debian', waited: REFRESH_WAIT_MS })
    convex.query.mockResolvedValue(info('debian', '2026-10-29+debian'))
    vi.setSystemTime(2 * RELEASE_TTL_MS)
    expect(await id()).toEqual({ id: '2026-10-29+debian', waited: 0 })
  })

  it('never serves an answer older than its bound', async () => {
    await id()
    convex.query.mockRejectedValue(new Error('down'))
    let last = 0
    for (let at = RELEASE_TTL_MS; at < 2 * LAST_KNOWN_MAX_AGE_MS; at += 1000) {
      vi.setSystemTime(at)
      if ((await id()).id !== null) last = at
    }
    expect(last).toBeLessThanOrEqual(LAST_KNOWN_MAX_AGE_MS)
    expect(last).toBeGreaterThan(LAST_KNOWN_MAX_AGE_MS - 2 * RELEASE_TTL_MS)
  })

  it('counts the ten minutes of a slow answer from when it was asked for', async () => {
    await id()
    convex.query.mockImplementation(after(45_000, info('debian', '2026-10-29+debian')))
    const asked = RELEASE_TTL_MS
    vi.setSystemTime(asked)
    await id()
    await vi.advanceTimersByTimeAsync(45_000)
    convex.query.mockRejectedValue(new Error('down'))
    let last = 0
    // Off the minute, so a clock started at the answer would show.
    for (let at = asked + RELEASE_TTL_MS; at < 2 * LAST_KNOWN_MAX_AGE_MS; at += 7000) {
      vi.setSystemTime(at)
      if ((await id()).id === '2026-10-29+debian') last = at
    }
    expect(last).toBeLessThanOrEqual(asked + LAST_KNOWN_MAX_AGE_MS)
    expect(last).toBeGreaterThan(asked + LAST_KNOWN_MAX_AGE_MS - 2 * RELEASE_TTL_MS)
  })

  it('takes "no release" as an answer that replaces the last known one', async () => {
    await id('ubuntu')
    await id()
    convex.query.mockImplementation(async (_ref: unknown, { distro }: { distro: string }) => info(distro, 'uninitialized'))
    vi.setSystemTime(RELEASE_TTL_MS)
    expect((await id()).id).toBeNull()
    convex.query.mockRejectedValue(new Error('down'))
    vi.setSystemTime(2 * RELEASE_TTL_MS)
    expect((await id()).id).toBeNull()
    expect((await id('ubuntu')).id).toBe('2026-10-28+ubuntu')
  })

  it('does the same for the release pair of ?lang=', async () => {
    const pair = (english: string, german: string | null) => ({ ...info('debian', english), translation: { locale: 'de', datasetReleaseId: german } })
    const lang = () => view(() => servingReleases('debian', 'de'))
    convex.query.mockResolvedValue(pair('en-A', 'de-A'))
    await lang()
    convex.query.mockImplementation(never)
    vi.setSystemTime(RELEASE_TTL_MS)
    expect(await lang()).toMatchObject({ value: { release: { datasetReleaseId: 'en-A' }, translation: 'de-A' }, waited: REFRESH_WAIT_MS })
    expect(await lang()).toMatchObject({ value: { translation: 'de-A' }, waited: 0 })
    // The language lost its release: an answer, kept through the next failure.
    convex.query.mockResolvedValue(pair('en-A', null))
    vi.setSystemTime(2 * RELEASE_TTL_MS)
    expect((await lang()).value).toMatchObject({ translation: null })
    convex.query.mockRejectedValue(new Error('down'))
    vi.setSystemTime(3 * RELEASE_TTL_MS)
    expect((await lang()).value).toMatchObject({ release: { datasetReleaseId: 'en-A' }, translation: null })
    vi.setSystemTime(2 * RELEASE_TTL_MS + LAST_KNOWN_MAX_AGE_MS + 1)
    expect((await lang()).value).toBeUndefined()
  })

  it("holds Debian's release to its own age when ?lang= falls back to it", async () => {
    const down = new Set<string>()
    convex.query.mockImplementation(async (_ref: unknown, { distro }: { distro: string }) => {
      if (down.has(distro)) throw new Error('down')
      return distro === 'debian' ? info(distro) : { ...info(distro, 'uninitialized'), translation: { locale: 'de', datasetReleaseId: null } }
    })
    const lang = async () => (await view(() => servingReleases('arch', 'de'))).value?.release?.datasetReleaseId ?? null
    expect(await lang()).toBe('2026-10-28+debian')
    down.add('debian')
    // Arch answers "no release" for a while longer; that must not make Debian's older answer look new.
    let last = 0
    for (let at = RELEASE_TTL_MS; at < 2 * LAST_KNOWN_MAX_AGE_MS; at += RELEASE_TTL_MS / 2) {
      if (at === LAST_KNOWN_MAX_AGE_MS / 2) down.add('arch')
      vi.setSystemTime(at)
      if (await lang()) last = at
    }
    expect(last).toBeLessThanOrEqual(LAST_KNOWN_MAX_AGE_MS)
    expect(last).toBeGreaterThan(LAST_KNOWN_MAX_AGE_MS - 2 * RELEASE_TTL_MS)
  })
})

it('round-trips the forwarded header and rejects anything malformed', () => {
  const release = { datasetReleaseId: 'r1', distro: 'debian' as const, pageCount: 3, lastUpdated: '2026-10-28T00:00:00Z' }
  expect(decodeReleaseHeader(encodeReleaseHeader(release))).toEqual(release)
  for (const bad of [undefined, '', 'not json', '{}', '{"datasetReleaseId":"r1","distro":"nope","pageCount":1,"lastUpdated":""}', '{"datasetReleaseId":"r1","distro":"debian","pageCount":"1","lastUpdated":""}']) {
    expect(decodeReleaseHeader(bad)).toBeNull()
  }
})

it('hashes the boot script exactly as the CSP needs it', async () => {
  await expect(manBootScriptHash()).resolves.toBe(`'sha256-${createHash('sha256').update(MAN_BOOT_SCRIPT).digest('base64')}'`)
})

it('trusts a forwarded release only with the proxy token', () => {
  process.env.BM_RELEASE_TOKEN = 'secret-token'
  const header = encodeReleaseHeader({ datasetReleaseId: 'r1', distro: 'debian', pageCount: 3, lastUpdated: '2026-10-28T00:00:00Z' })
  expect(trustedRelease({ 'x-bm-release': header, 'x-bm-release-token': 'secret-token' })).toMatchObject({ datasetReleaseId: 'r1' })
  expect(trustedRelease({ 'x-bm-release': header })).toBeNull()
  expect(trustedRelease({ 'x-bm-release': header, 'x-bm-release-token': 'secret-tokem' })).toBeNull()
  delete process.env.BM_RELEASE_TOKEN
  expect(trustedRelease({ 'x-bm-release': header, 'x-bm-release-token': '' })).toBeNull()
})

it('distinguishes a trusted unknown release from missing or malformed headers', () => {
  vi.stubEnv('BM_RELEASE_TOKEN', 'secret-token')
  expect(trustedProxyRelease({ 'x-bm-release': 'unknown', 'x-bm-release-token': 'secret-token' })).toBeNull()
  expect(trustedProxyRelease({ 'x-bm-release': 'unknown' })).toBeUndefined()
  expect(trustedProxyRelease({ 'x-bm-release': '{}', 'x-bm-release-token': 'secret-token' })).toBeUndefined()
  vi.unstubAllEnvs()
})
