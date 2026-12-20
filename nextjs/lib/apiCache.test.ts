import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getFunctionName } from 'convex/server'
import { ConvexError } from 'convex/values'
import archive from './__fixtures__/explain-archive.json'
const mocks = vi.hoisted(() => ({ action: vi.fn(), query: vi.fn(), writes: vi.fn(), cache: new Map<string, unknown>() }))
vi.mock('next/cache', () => ({ unstable_cache: (fn: (...args: unknown[]) => Promise<unknown>, key: string[], options: unknown) => async (...args: unknown[]) => {
  const id = JSON.stringify([key, args])
  if (mocks.cache.has(id)) return mocks.cache.get(id)
  const result = await fn(...args)
  mocks.cache.set(id, result)
  mocks.writes(key, options)
  return result
} }))
vi.mock('./convexClient', () => ({ getConvexClient: () => ({ action: mocks.action, query: mocks.query }) }))
import { fetchExplanation, fetchLicenses, fetchManByName, fetchManByNameAndSectionOrAlias, fetchManResolve } from './api'
import { lookupManPage, resolveManName } from './manLookup'
beforeEach(() => { vi.clearAllMocks(); mocks.cache.clear() })
afterEach(() => vi.unstubAllGlobals())

it('keeps definitions and cells on an older Convex deployment without caching the command', async () => {
  const opts = { distro: 'debian' as const, cmd: archive.input }
  const cells = { systems: [], cells: { extract: 'aaa' } }
  mocks.query.mockRejectedValueOnce(new Error("Server Error\nCould not find public function for 'explain:explainPage'."))
    .mockResolvedValueOnce(archive).mockResolvedValueOnce(cells)
  expect(await fetchExplanation(opts)).toEqual({ kind: 'ok', data: archive, portability: [['tar(1)', cells]] })
  expect(mocks.query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(['explain:explainPage', 'explain:explain', 'portability:getCells'])
  expect(mocks.query.mock.calls[2][1]).toEqual({ distro: 'debian', name: 'tar', section: '1', anchors: ['extract', 'gzip', 'verbose', 'file', 'directory'] })
  expect(mocks.writes).not.toHaveBeenCalled()
})

it('does not repeat a failed or over-limit explanation', async () => {
  const opts = { distro: 'debian' as const, cmd: archive.input }
  mocks.query.mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new ConvexError({ code: 'EXPLAIN_TOO_MANY_TOKENS' }))
  expect(await fetchExplanation(opts)).toEqual({ kind: 'unavailable' })
  expect(await fetchExplanation(opts)).toEqual({ kind: 'limit' })
  expect(mocks.query).toHaveBeenCalledTimes(2)
})

it.each([{ names: [] }, { names: ['gap'] }])('uses warning index $names without fetching the large manifest', async ({ names }) => {
  const packages = [{ name: 'Gap', version: '1', hasLicenseText: true }]
  const page = { datasetReleaseId: 'r', nextCursor: null, packageManifest: null, packageManifestBytes: 900_000,
    packageManifestUrl: 'https://files.example/large' }
  mocks.query.mockResolvedValueOnce({ ...page, packages: [{ ...packages[0], name: 'cursor' }], nextCursor: 'cursor', warningNames: names })
    .mockResolvedValueOnce({ ...page, packages })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const result = await fetchLicenses({ distro: 'arch' })
  expect(result).not.toHaveProperty('warningNames')
  expect(result.packages[1].licenseWarning).toBe(names.length ? 'No license text is available for this package.' : undefined)
  expect(fetch).not.toHaveBeenCalled()
  expect(mocks.query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(['queries:licenseIndex', 'queries:listLicenses'])
})

it('reads legacy license data on an older deployment and never retries an ordinary failure', async () => {
  const page = { datasetReleaseId: 'r', packages: [], nextCursor: null, packageManifest: { packages: [] } }
  mocks.query.mockRejectedValueOnce(new Error("Could not find public function for 'queries:licenseIndex'."))
    .mockResolvedValueOnce(page).mockRejectedValueOnce(new Error('timeout'))
  expect(await fetchLicenses({ distro: 'arch' })).toEqual(page)
  await expect(fetchLicenses({ distro: 'alpine' })).rejects.toThrow('timeout')
  expect(mocks.query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(['queries:licenseIndex', 'queries:listLicenses', 'queries:licenseIndex'])
})

it('reuses only warning names from large license manifests and follows a new storage URL', async () => {
  const packages = [{ name: 'tool', version: '1', hasLicenseText: true }]
  const page = { packages, nextCursor: null, packageManifest: null, packageManifestBytes: 3_000_000 }
  mocks.query.mockResolvedValueOnce({ ...page, packageManifestUrl: 'https://files.example/first' })
    .mockResolvedValueOnce({ ...page, packageManifestUrl: 'https://files.example/first' })
    .mockResolvedValueOnce({ ...page, packageManifestUrl: 'https://files.example/second' })
  const fetch = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ packages: [{ name: 'Tool', standardLicenseIdentifiers: [] }], extra: 'only in storage' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ packages: [] }) })
  vi.stubGlobal('fetch', fetch)
  const first = await fetchLicenses({ distro: 'arch' })
  expect(first.packages[0].licenseWarning).toBeTruthy()
  expect(await fetchLicenses({ distro: 'arch' })).toEqual(first)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(JSON.stringify([...mocks.cache.values()])).not.toContain('only in storage')
  const expirePage = () => {
    for (const key of mocks.cache.keys()) if (key.includes('license-packages')) mocks.cache.delete(key)
  }
  expirePage()
  expect(await fetchLicenses({ distro: 'arch' })).toEqual(first)
  expect(fetch).toHaveBeenCalledTimes(1)
  expirePage()
  expect((await fetchLicenses({ distro: 'arch' })).packages).toEqual(packages)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(mocks.writes).toHaveBeenCalledWith(
    expect.arrayContaining(['license-manifest']), expect.objectContaining({ revalidate: false }),
  )
})
it('returns an oversized manual without a cache write or a second Convex call', async () => {
  const data = { page: { name: 'gcc' }, content: { blocks: [{ type: 'paragraph', inlines: [{ type: 'text', text: 'a'.repeat(2_100_000) }] }] }, variants: [] }
  mocks.action.mockResolvedValue({ kind: 'page', data })
  expect(await fetchManByName({ distro: 'debian', name: 'gcc' })).toEqual({ kind: 'page', data })
  expect(mocks.action).toHaveBeenCalledTimes(1)
  expect(mocks.writes).not.toHaveBeenCalled()
})
it('retains the shared cache for ordinary small manual responses', async () => {
  const data = { page: { name: 'tar' }, content: { blocks: [] }, variants: [] }
  mocks.action.mockResolvedValue({ kind: 'page', data })
  expect(await fetchManByName({ distro: 'debian', name: 'tar' })).toEqual({ kind: 'page', data })
  expect(mocks.action).toHaveBeenCalledTimes(1)
  expect(mocks.writes).toHaveBeenCalledTimes(1)
})
it.each(['lsb_release', 'SDL2_sound-devel', 'SDL_sound-devel', 'R'])('proves provider %s before caching its unchanged selector', async pkg => {
  const result = { kind: 'page', data: { page: { name: 'shared' }, content: {}, variants: [], providers: { packages: ['default', pkg], defaultPackage: 'default' } } }
  mocks.query.mockResolvedValue({ packages: ['default', pkg] })
  mocks.action.mockResolvedValue(result)
  expect(await fetchManByNameAndSectionOrAlias({ distro: 'fedora', name: 'shared', section: '1', pkg })).toEqual(result)
  expect(mocks.action).toHaveBeenCalledTimes(1)
  expect(mocks.action).toHaveBeenLastCalledWith(expect.anything(), { distro: 'fedora', name: 'shared', section: '1', pkg, reportRelease: true })
  await fetchManByNameAndSectionOrAlias({ distro: 'fedora', name: 'shared', section: '1', pkg })
  expect(mocks.action).toHaveBeenCalledTimes(1)
})
it('redirects a verified package alias without querying related links', async () => {
  mocks.query.mockResolvedValueOnce({ packages: ['math-doc', 'other-doc'], datasetReleaseId: 'A' })
  const alias = { kind: 'alias', name: 'acos', section: '3', pkg: 'math-doc', datasetReleaseId: 'A' }
  mocks.action.mockResolvedValueOnce(alias)
  expect(await lookupManPage({ distro: 'debian', name: 'acosf', section: '3', pkg: 'other-doc', release: 'A' }))
    .toEqual({ ...alias, distro: 'debian', servedRelease: 'A' })
  expect(mocks.query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(['queries:providersFor'])
})

it('only queries related links for a provider that serves a page', async () => {
  const opts = { distro: 'fedora' as const, name: 'shared', section: '1', release: 'A' }
  mocks.query.mockResolvedValueOnce({ packages: ['alternate', 'stub'], datasetReleaseId: 'A' })
  expect(await lookupManPage({ ...opts, pkg: 'invented' })).toMatchObject({ kind: 'miss' })
  expect(mocks.action).not.toHaveBeenCalled()
  mocks.action.mockResolvedValueOnce({ kind: 'alias', name: 'shared', section: '1', pkg: 'alternate', datasetReleaseId: 'A' })
  expect(await lookupManPage({ ...opts, pkg: 'stub' })).toMatchObject({ kind: 'alias', pkg: 'alternate' })
  expect(mocks.query).toHaveBeenCalledTimes(1)
  mocks.action.mockResolvedValueOnce({ kind: 'page', data: { page: { datasetReleaseId: 'A' } } })
  mocks.query.mockResolvedValueOnce({ items: [{ name: 'linked' }], datasetReleaseId: 'A' })
  expect(await lookupManPage({ ...opts, pkg: 'alternate' })).toMatchObject({ kind: 'page', related: [{ name: 'linked' }], servedRelease: 'A' })
  expect(mocks.query.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(['queries:providersFor', 'queries:getRelated'])
})

it('repeated invented selectors reuse only route metadata and cause no provider lookups or entries', async () => {
  mocks.query.mockResolvedValue({ packages: ['real'] })
  for (let repeat = 0; repeat < 3; repeat++) for (const pkg of ['made-up-one', 'Made_Up_Two', 'made-up-three']) {
    await expect(fetchManByNameAndSectionOrAlias({ distro: 'fedora', name: 'shared', section: '1', pkg })).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND' })
  }
  expect(mocks.query).toHaveBeenCalledExactlyOnceWith(expect.anything(), { distro: 'fedora', name: 'shared', section: '1' })
  expect(mocks.action).not.toHaveBeenCalled()
  expect([...mocks.cache.keys()].every(key => key.includes('providers-for'))).toBe(true)
  expect(mocks.writes).toHaveBeenCalledTimes(1)
})

it('proves providers on alias-owned routes without looking up invented selectors', async () => {
  mocks.query.mockResolvedValue({ packages: ['ftp.app', 'tnftp'] })
  mocks.action.mockResolvedValue({ kind: 'page', data: { page: { sourcePackage: 'ftp.app' } } })
  await expect(fetchManByNameAndSectionOrAlias({ distro: 'debian', name: 'ftp', section: '1', pkg: 'invented' })).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND' })
  expect(mocks.action).not.toHaveBeenCalled()
  await expect(fetchManByNameAndSectionOrAlias({ distro: 'debian', name: 'ftp', section: '1', pkg: 'ftp.app' })).resolves.toMatchObject({ kind: 'page' })
  expect(mocks.action).toHaveBeenCalledTimes(1)
})

it('never stores provider proof from another release under the requested release key', async () => {
  mocks.query.mockResolvedValue({ packages: ['B-only'], datasetReleaseId: 'B' })
  for (let repeat = 0; repeat < 2; repeat++) {
    await expect(fetchManByNameAndSectionOrAlias({ distro: 'fedora', name: 'shared', section: '1', pkg: 'A-only', release: 'A' })).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND', datasetReleaseId: 'B' })
  }
  expect(mocks.query).toHaveBeenCalledTimes(2)
  expect(mocks.cache.size).toBe(0)
  mocks.query.mockResolvedValue({ packages: ['A-only'], datasetReleaseId: 'A' })
  mocks.action.mockResolvedValue({ kind: 'page', data: { page: { datasetReleaseId: 'A' } } })
  await fetchManByNameAndSectionOrAlias({ distro: 'fedora', name: 'shared', section: '1', pkg: 'A-only', release: 'A' })
  expect(mocks.query).toHaveBeenCalledTimes(3)
  expect(mocks.action).toHaveBeenCalledTimes(1)
  expect(mocks.cache.size).toBe(2)
})


it('caches translated links together with the page only under the release pair that answered', async () => {
  const opts = { distro: 'debian' as const, name: 'tar', section: '1', release: 'en1', translation: { lang: 'de' as const, known: true, datasetReleaseId: 'de1' } }
  const fallback = (translatedReleaseId?: string | null) => ({
    kind: 'page', data: { page: { datasetReleaseId: 'en1' } }, related: [],
    translation: { state: 'missing', locale: 'de', translatedReleaseId },
  })
  for (const active of ['de2', null, undefined]) {
    mocks.action.mockResolvedValueOnce(fallback(active))
    expect((await lookupManPage(opts)).servedRelease).toBeNull()
    expect(mocks.cache.size).toBe(0)
  }
  mocks.action.mockResolvedValueOnce(fallback('de1'))
  for (let i = 0; i < 2; i++) expect((await lookupManPage(opts)).servedRelease).toBe('en1')
  const promoted = { ...opts, translation: { ...opts.translation, datasetReleaseId: 'de2' } }
  mocks.action.mockResolvedValueOnce({ ...fallback('de2'), related: [{ name: 'new' }] })
  expect(await lookupManPage(promoted)).toMatchObject({ related: [{ name: 'new' }] })
  expect(await lookupManPage(opts)).toMatchObject({ related: [] })
  expect(mocks.action).toHaveBeenCalledTimes(5)
  expect(mocks.query).not.toHaveBeenCalled()
})

it.each(['de2', null, undefined])('does not cache or key an English fallback read against translated release %s under de1', async active => {
  mocks.query.mockResolvedValue({ kind: 'page', name: 'tar', section: '5', datasetReleaseId: 'en1', translatedReleaseId: active })
  const key = { lang: 'de' as const, known: true, datasetReleaseId: 'de1' }
  const skewed = await resolveManName('tar', 'debian', 'en1', key)
  expect(skewed).toMatchObject({ result: { section: '5' }, servedRelease: null })
  expect(mocks.cache.size).toBe(0)
  mocks.query.mockResolvedValue({ kind: 'page', name: 'tar', section: '1', datasetReleaseId: 'de1' })
  const rolledBack = await resolveManName('tar', 'debian', 'en1', key)
  expect(rolledBack).toMatchObject({ result: { section: '1' }, servedRelease: 'en1' })
  expect(mocks.query).toHaveBeenCalledTimes(2)
})

it.each(['de1', null])('retains keyed English fallbacks when their translated pointer matches %s', async translated => {
  mocks.query.mockResolvedValue({ kind: 'page', name: 'tar', section: '5', datasetReleaseId: 'en1', translatedReleaseId: translated })
  for (let i = 0; i < 2; i++) {
    expect(await resolveManName('tar', 'debian', 'en1', { lang: 'de', known: true, datasetReleaseId: translated }))
      .toMatchObject({ result: { section: '5' }, servedRelease: 'en1' })
  }
  expect(mocks.query).toHaveBeenCalledTimes(1)
})

it('keeps a name miss private when its translated pointer differs from the key', async () => {
  mocks.query.mockResolvedValue({ kind: 'not_found', datasetReleaseId: 'en1', translatedReleaseId: 'de2' })
  expect(await resolveManName('tar', 'debian', 'en1', { lang: 'de', known: true, datasetReleaseId: 'de1' }))
    .toEqual({ result: null, servedRelease: null })
  expect(mocks.cache.size).toBe(0)
})


it.each([false, true])('does not reuse a pre-preference resolver cache entry (translated %s)', async translated => {
  const oldKey = translated
    ? ['betterman', 'convex', 'resolve-man-by-name-lang', 'v2']
    : ['betterman', 'convex', 'resolve-man-by-name', 'b4-v1']
  const args = translated ? ['debian', 'tar', 'de', 'en1', 'de1'] : ['debian', 'tar', 'en1']
  const old = { kind: 'ambiguous', indexable: true, options: [], datasetReleaseId: translated ? 'de1' : 'en1' }
  mocks.cache.set(JSON.stringify([oldKey, args]), old)
  mocks.query.mockResolvedValue({ ...old, preferred: '1' })
  const opts = { distro: 'debian' as const, name: 'tar', release: 'en1', ...(translated ? { lang: { lang: 'de', translated: 'de1' } } : {}) }
  expect(await fetchManResolve(opts)).toMatchObject({ preferred: '1' })
  expect(await fetchManResolve(opts)).toMatchObject({ preferred: '1' })
  expect(mocks.query).toHaveBeenCalledTimes(1)
})
