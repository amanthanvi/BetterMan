import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ReadingPrefsProvider, useReadingPrefs } from '../components/state/readingPrefs'
import type { ReadingPreferences } from '../lib/readingPrefs'
import { ANALYTICS_BOOT_SCRIPT } from '../lib/analyticsBoot'
import RootLayout from './layout'

const cookie = vi.hoisted(() => ({ prefs: '' }))

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'bm-reading-prefs' && cookie.prefs ? { value: cookie.prefs } : undefined),
  }),
  headers: async () => ({ get: () => 'test-nonce' }),
}))
vi.mock('./providers', () => ({
  Providers: ({ children, initialReadingPrefs }: { children: React.ReactNode; initialReadingPrefs: ReadingPreferences }) => (
    <ReadingPrefsProvider initialPrefs={initialReadingPrefs}>{children}</ReadingPrefsProvider>
  ),
}))

function PrefsProbe() {
  return <output>{useReadingPrefs().prefs.fontSize}</output>
}

afterEach(() => vi.unstubAllEnvs())

describe('RootLayout', () => {

  it('renders only the fixed head bootstrap with configured data and the request nonce', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('VERCEL_OBSERVABILITY_CLIENT_CONFIG', JSON.stringify({ analytics: { scriptSrc: '/project-intake/script.js', eventEndpoint: '/project-intake/event', viewEndpoint: '/project-intake/view' } }))
    const html = renderToStaticMarkup(await RootLayout({ children: null }))
    expect(html.split('</head>')[0]).toContain(`<script nonce="test-nonce" data-script-src="/project-intake/script.js" data-event-endpoint="/project-intake/event" data-view-endpoint="/project-intake/view">${ANALYTICS_BOOT_SCRIPT}</script>`)
    expect(html).not.toContain('src="/project-intake/script.js" nonce=')
    expect(html).not.toContain('<script defer=')
  })

  it.each(['preview', 'development', ''])('omits analytics outside Vercel production (%s)', async (env) => {
    vi.stubEnv('VERCEL_ENV', env)
    vi.stubEnv('VERCEL_OBSERVABILITY_CLIENT_CONFIG', JSON.stringify({ analytics: { scriptSrc: '/project-intake/script.js' } }))
    const html = renderToStaticMarkup(await RootLayout({ children: null }))
    expect(html).not.toContain('window.va=')
    expect(html).not.toContain('/project-intake/')
  })
  it.each([
    ['saved now', { version: 1, fontSize: 'large' }],
    // Saved before #409 pruned the other axes: their keys are ignored, even invalid ones.
    ['saved with the removed axes', { version: 1, fontSize: 'large', fontFamily: 'comic', lineHeight: 'compact', columnWidth: 'narrow', codeTheme: 'dark' }],
  ])('stamps the saved font size on the server-rendered body and seeds the provider (%s)', async (_, saved) => {
    cookie.prefs = JSON.stringify(saved)
    const html = renderToStaticMarkup(await RootLayout({ children: <PrefsProbe /> }))
    expect(html).toContain('<body data-bm-font-size="large">')
    expect(html).toContain('<output>large</output>')
  })

  it('renders the default font size without a saved cookie', async () => {
    cookie.prefs = ''
    const html = renderToStaticMarkup(await RootLayout({ children: <PrefsProbe /> }))
    expect(html).toContain('<body data-bm-font-size="medium">')
    expect(html).toContain('<output>medium</output>')
  })

  it('advertises the OpenSearch descriptor', async () => {
    const html = renderToStaticMarkup(await RootLayout({ children: null }))
    expect(html).toContain(
      '<link rel="search" type="application/opensearchdescription+xml" title="BetterMan" href="/opensearch.xml"/>',
    )
  })
})

it('emits no analytics in production until project configuration is available', async () => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('VERCEL_OBSERVABILITY_CLIENT_CONFIG', '')
  expect(renderToStaticMarkup(await RootLayout({ children: null }))).not.toContain('window.va=')
})
