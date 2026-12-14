import { beforeEach, expect, it, vi } from 'vitest'

import { FastApiError, fetchInfo, listSections, search } from '../../lib/api'
import HomePage from './page'

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }))
vi.mock('../../lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/api')>(),
  fetchInfo: vi.fn(async () => ({ pageCount: 42 })),
  listSections: vi.fn(async () => []),
  search: vi.fn(async () => ({ results: [], suggestions: [], hasMore: false })),
}))

beforeEach(() => vi.clearAllMocks())

it('loads the catalog only while browsing', async () => {
  await HomePage({ searchParams: Promise.resolve({ q: '  ', distro: 'ubuntu' }) })
  expect(fetchInfo).toHaveBeenCalledWith('ubuntu')
  expect(listSections).toHaveBeenCalledWith('ubuntu')
  expect(search).not.toHaveBeenCalled()
})

it('searches without reading the catalog, including on a fallback release', async () => {
  vi.mocked(search).mockRejectedValueOnce(new FastApiError(404, 'RELEASE_NOT_FOUND', 'Unavailable'))
  await HomePage({ searchParams: Promise.resolve({ q: ' tar ', distro: 'ubuntu' }) })
  expect(vi.mocked(search).mock.calls.map(([opts]) => opts.distro)).toEqual(['ubuntu', 'debian'])
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ q: 'tar', limit: 8, brief: true }))
  expect(fetchInfo).not.toHaveBeenCalled()
  expect(listSections).not.toHaveBeenCalled()
})
