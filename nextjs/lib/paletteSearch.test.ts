import { afterEach, expect, it, vi } from 'vitest'

import { paletteContext, paletteMessage, requestPalette } from './paletteSearch'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('ties a reply to the query, distribution and language, including an explicit Debian override', () => {
  const saved = paletteContext('tar', 'ubuntu', null, 'fr')
  const explicit = paletteContext('@debian tar', 'ubuntu', null, 'fr')
  expect(explicit.linkDistro).toBe('debian')
  expect(explicit.url).toContain('lang=fr')
  expect(explicit.url).not.toContain('distro=')
  expect(paletteMessage(explicit.url, { url: saved.url, results: [] }, 'tar', 0)).toBe('Searching…')
  expect(paletteMessage(saved.url, { url: saved.url, results: [] }, 'tar', 0)).toBe('No matches.')
  expect(paletteMessage(saved.url, { url: saved.url, results: null }, 'tar', 0)).toBe('Search failed.')
  expect(paletteContext('#tar', 'ubuntu', null, 'fr').url).toBe('')
})

it('cancels the timer and discards a late response even when the network ignores abort', async () => {
  vi.useFakeTimers()
  let respond!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { respond = resolve })
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(pending)
  vi.stubGlobal('fetch', fetch)
  const receive = vi.fn()
  const cancelTimer = requestPalette('/first', receive)
  cancelTimer()
  const cancelFetch = requestPalette('/second', receive)
  await vi.advanceTimersByTimeAsync(120)
  expect(fetch).toHaveBeenCalledOnce()
  cancelFetch()
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  respond(Response.json({ results: [] }))
  await vi.runAllTimersAsync()
  expect(receive).not.toHaveBeenCalled()
})
