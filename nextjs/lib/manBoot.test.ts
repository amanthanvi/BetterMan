import { describe, expect, it } from 'vitest'

import { MAN_BOOT_SCRIPT } from './manBoot'

/** Runs the exact inline script against a stub <html>, storage and cookie jar; returns the attributes it set. */
function boot({ stored, cookie = '' }: { stored?: string; cookie?: string }) {
  const attributes: Record<string, string> = {}
  const documentElement = { setAttribute: (name: string, value: unknown) => { attributes[name] = String(value) } }
  const document = { documentElement, cookie }
  const window = {
    localStorage: { getItem: (key: string) => (key === 'bm-reading-prefs' ? stored ?? null : null) },
    matchMedia: () => ({ matches: false }),
  }
  new Function('window', 'document', MAN_BOOT_SCRIPT)(window, document)
  return attributes
}

const prefsCookie = (value: unknown) => `bm-reading-prefs=${encodeURIComponent(JSON.stringify(value))}`

describe('the man page boot script', () => {
  it('sets only the theme for a reader without saved preferences', () => {
    expect(boot({})).toEqual({ 'data-theme': 'light' })
  })

  it('applies a saved font size from localStorage', () => {
    expect(boot({ stored: JSON.stringify({ version: 1, fontSize: 'xlarge' }) })).toEqual({ 'data-theme': 'light', 'data-bm-font-size': 'xlarge' })
  })

  it('applies the font size of a blob saved with the removed axes, and nothing else from it', () => {
    const before409 = { version: 1, fontSize: 'large', fontFamily: 'mono', lineHeight: 'compact', columnWidth: 'wide', codeTheme: 'dark' }
    expect(boot({ stored: JSON.stringify(before409) })).toEqual({ 'data-theme': 'light', 'data-bm-font-size': 'large' })
    expect(boot({ stored: JSON.stringify({ ...before409, fontFamily: 'comic', codeTheme: 7 }) })).toEqual({ 'data-theme': 'light', 'data-bm-font-size': 'large' })
  })

  it('falls back to the cookie when localStorage has nothing', () => {
    expect(boot({ cookie: prefsCookie({ version: 1, fontSize: 'small', fontFamily: 'sans' }) })).toEqual({ 'data-theme': 'light', 'data-bm-font-size': 'small' })
  })

  it.each([
    'garbage',
    'null',
    JSON.stringify({ version: 2, fontSize: 'large' }),
    JSON.stringify({ version: 1, fontSize: 'huge' }),
    JSON.stringify({ version: 1, fontSize: ['large'] }),
  ])('ignores an invalid blob: %s', (stored) => {
    expect(boot({ stored })).toEqual({ 'data-theme': 'light' })
  })
})
