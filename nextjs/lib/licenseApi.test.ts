import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConvexError } from 'convex/values'

const mocks = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('next/cache', () => ({ unstable_cache: <T,>(fn: T) => fn }))
vi.mock('./convexClient', () => ({ getConvexClient: () => mocks }))
import { fetchLicenses } from './api'

beforeEach(() => { mocks.query.mockReset() })
afterEach(() => vi.unstubAllGlobals())
const pkg = (name: string) => ({ name, version: '1', hasLicenseText: true })
const first = { datasetReleaseId: 'release', packageManifest: null, packageManifestUrl: null, packages: [pkg('a')], nextCursor: null }

it('reassembles package pages pinned to one release and fetches detached provenance', async () => {
  mocks.query.mockResolvedValueOnce({ ...first, nextCursor: 'a', packageManifestUrl: 'https://files.example/manifest' })
    .mockResolvedValueOnce({ ...first, packages: [pkg('b')], nextCursor: null })
  const manifest = { packages: Array.from({ length: 9000 }, (_, i) => ({ name: `pkg${i}`, version: '1' })) }
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => manifest })
  vi.stubGlobal('fetch', fetch)
  const result = await fetchLicenses({ distro: 'debian' })
  expect(result.packages.map((pkg) => pkg.name)).toEqual(['a', 'b'])
  expect(result.packageManifest).toEqual(manifest)
  expect(mocks.query).toHaveBeenLastCalledWith(expect.anything(), { distro: 'debian', cursor: 'a', datasetReleaseId: 'release' })
  expect(fetch).toHaveBeenCalledWith('https://files.example/manifest')
})

it('retains inline legacy provenance without a storage fetch', async () => {
  mocks.query.mockResolvedValue({ ...first, packageManifest: { old: true } })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect((await fetchLicenses({ distro: 'debian' })).packageManifest).toEqual({ old: true })
  expect(fetch).not.toHaveBeenCalled()
})

it('fails on a stalled cursor or unreadable provenance', async () => {
  mocks.query.mockResolvedValue({ ...first, nextCursor: 'a' })
  await expect(fetchLicenses({ distro: 'debian' })).rejects.toThrow('did not advance')
  mocks.query.mockResolvedValue({ ...first, packageManifestUrl: 'https://files.example/manifest' })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
  await expect(fetchLicenses({ distro: 'debian' })).rejects.toThrow('Failed to load package manifest')
})

it('keeps a large manifest as a separate download instead of embedding it in HTML/API data', async () => {
  mocks.query.mockResolvedValue({ ...first, packageManifestUrl: 'https://files.example/large', packageManifestBytes: 2_000_000 })
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const result = await fetchLicenses({ distro: 'debian' })
  expect(result.packageManifest).toBeNull()
  expect(result.packageManifestUrl).toBe('https://files.example/large')
  expect(fetch).not.toHaveBeenCalled()
})

it('projects warning-only coverage from detached B2 manifests without embedding the manifest', async () => {
  mocks.query.mockResolvedValue({ ...first, packages: [pkg('gap'), pkg('partial'), pkg('own')], packageManifestUrl: 'https://files.example/large', packageManifestBytes: 2_000_000 })
  const manifest = { packages: [
    { name: 'GAP', standardLicenseIdentifiers: [], missingLicenseIdentifiers: ['Public-Domain'] },
    { name: 'partial', standardLicenseIdentifiers: ['MIT'], missingLicenseIdentifiers: ['custom:x'] },
    { name: 'own' },
  ] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => manifest }))
  const result = await fetchLicenses({ distro: 'fedora' })
  expect(result.packageManifest).toBeNull()
  expect(result.packages).toEqual([
    { ...pkg('gap'), licenseWarning: 'No license text is available for this package.' },
    pkg('partial'), pkg('own'),
  ])
})

function redactedError(code: string) {
  return Object.assign(new ConvexError(code), { message: 'Server Error' })
}

it('recognizes a missing release even when the backend redacts the message', async () => {
  mocks.query.mockRejectedValueOnce(redactedError('ACTIVE_RELEASE_NOT_FOUND'))
  await expect(fetchLicenses({ distro: 'arch' })).rejects.toMatchObject({ status: 404, code: 'RELEASE_NOT_FOUND' })
})

it('restarts at the new release after promotion without mixing package generations', async () => {
  mocks.query.mockResolvedValueOnce({ ...first, nextCursor: 'a' })
    .mockRejectedValueOnce(redactedError('RELEASE_CHANGED'))
    .mockResolvedValueOnce({ ...first, datasetReleaseId: 'new', packages: [pkg('new-a')], nextCursor: 'new-a' })
    .mockResolvedValueOnce({ ...first, datasetReleaseId: 'new', packages: [pkg('new-b')] })
  const result = await fetchLicenses({ distro: 'debian' })
  expect(result.datasetReleaseId).toBe('new')
  expect(result.packages.map(p => p.name)).toEqual(['new-a', 'new-b'])
  expect(mocks.query.mock.calls[2][1]).toEqual({ distro: 'debian' })
  expect(mocks.query.mock.calls[3][1]).toEqual({ distro: 'debian', datasetReleaseId: 'new', cursor: 'new-a' })
})

it('returns a retryable 503 if promotions repeatedly interrupt pagination', async () => {
  mocks.query.mockRejectedValue(new Error('RELEASE_CHANGED'))
  await expect(fetchLicenses({ distro: 'debian' })).rejects.toMatchObject({ status: 503, code: 'RELEASE_CHANGED' })
  expect(mocks.query).toHaveBeenCalledTimes(3)
})
