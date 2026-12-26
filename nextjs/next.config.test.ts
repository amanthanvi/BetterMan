import { readdirSync } from 'node:fs'
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server'
import { afterEach, expect, it, vi } from 'vitest'
import { analyticsConfig } from './lib/analyticsConfig'
import { nextConfig } from './next.config'

afterEach(() => vi.unstubAllEnvs())

it('sets non-HTML security headers without invoking middleware for static assets', async () => {
  expect(await nextConfig.headers!()).toEqual(expect.arrayContaining([
    { source: '/assets/:path*', headers: expect.arrayContaining([
      { key: 'Content-Security-Policy', value: "default-src 'none'; frame-ancestors 'none'" },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
    ]) },
  ]))
})

it('gives the proxy-skipped service worker its own security headers', async () => {
  expect(await nextConfig.headers!()).toEqual(expect.arrayContaining([
    // The worker's fetch() passes pages through, so its CSP keeps same-origin connections.
    { source: '/sw.js', headers: expect.arrayContaining([
      { key: 'Content-Security-Policy', value: "default-src 'self'; frame-ancestors 'none'" },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
    ]) },
  ]))
})

it('gives every proxy-skipped font, icon and manifest its security headers and keeps its cache lifetime', async () => {
  vi.stubEnv('NODE_ENV', 'production')
  const get = async (path: string) => (await unstable_getResponseFromNextConfig({ url: `https://betterman.sh${path}`, nextConfig })).headers
  const fonts = readdirSync(new URL('./public/fonts/bm-text/', import.meta.url)).filter((file) => file.endsWith('.woff2'))
  expect(fonts.length).toBeGreaterThan(0)
  const strict = "default-src 'none'; frame-ancestors 'none'"
  for (const [path, cacheControl, csp] of [
    ...fonts.map((file) => [`/fonts/bm-text/${file}`, 'public, max-age=2592000', strict] as const),
    ['/favicon.svg', 'public, max-age=86400', strict],
    ['/site.webmanifest', null, strict],
    // Inline styles, or the browser's own image viewer loses its layout when the icon is opened directly.
    ['/icon-192.png', 'public, max-age=86400', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"],
  ] as const) {
    const headers = await get(path)
    expect(headers.get('content-security-policy'), path).toBe(csp)
    expect(headers.get('x-content-type-options'), path).toBe('nosniff')
    expect(headers.get('strict-transport-security'), path).toBe('max-age=31536000; includeSubDomains')
    expect(headers.get('cache-control'), path).toBe(cacheControl)
  }
  // Paths the proxy still answers get no second policy from here.
  for (const path of ['/fonts', '/fonts/missing', '/fonts/bm-text/missing.woff2', '/fonts/bm-text/OFL.txt', '/icon-512.png', '/site.webmanifest/x']) {
    expect((await get(path)).get('content-security-policy'), path).toBeNull()
  }
})

it('keeps test files out of the Pages Router public route tree', () => {
  const files = readdirSync(new URL('./pages/', import.meta.url), { recursive: true, encoding: 'utf8' })
  expect(files.filter((file) => /\.(?:test|spec)\./.test(file))).toEqual([])
})

it.each([
  ['', '{"analytics":{"scriptSrc":"/prefixed/script.js"}}', '/prefixed/script.js'],
  ['{"analytics":{"scriptSrc":"/primary/script.js"}}', '{"analytics":{"scriptSrc":"/prefixed/script.js"}}', '/primary/script.js'],
  ['', '{"analytics":{"scriptSrc":"https://external.invalid/script.js"}}', null],
  ['', '{', null],
])('retains and validates the primary or prefixed build configuration', async (primary, prefixed, expected) => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('VERCEL_OBSERVABILITY_CLIENT_CONFIG', primary)
  vi.stubEnv('NEXT_PUBLIC_VERCEL_OBSERVABILITY_CLIENT_CONFIG', prefixed)
  vi.resetModules()
  const { nextConfig: configured } = await import('./next.config')
  vi.stubEnv('VERCEL_OBSERVABILITY_CLIENT_CONFIG', configured.env!.VERCEL_OBSERVABILITY_CLIENT_CONFIG!)
  expect(analyticsConfig()?.scriptSrc ?? null).toBe(expected)
})
