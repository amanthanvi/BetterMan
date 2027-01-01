import { expect, test, type Page, type Request } from '@playwright/test'

import { RECENT_STORAGE_KEY } from '../lib/recent'
import { waitForInteractiveShell } from './shortcuts'

function isPrefetch(request: Request): boolean {
  const headers = request.headers()
  return 'next-router-prefetch' in headers || 'next-router-segment-prefetch' in headers
}

// Holds every navigation payload (not prefetches) so a navigation stays pending
// long enough to observe the feedback shown while it is.
async function delayNavigations(page: Page, ms: number) {
  await page.route('**/*', async (route) => {
    const request = route.request()
    if (request.headers()['rsc'] === '1' && !isPrefetch(request)) {
      await new Promise((resolve) => setTimeout(resolve, ms))
    }
    await route.fallback()
  })
}

async function holdNavigation(page: Page, pathname: string) {
  let release!: () => void
  let onRequest!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const requested = new Promise<void>((resolve) => { onRequest = resolve })
  // The service worker can issue the network request for a manual document.
  await page.context().route('**/*', async (route) => {
    const request = route.request()
    const navigation = pathname.startsWith('/man/') || (request.headers()['rsc'] === '1' && !isPrefetch(request))
    if (navigation && new URL(request.url()).pathname === pathname) {
      onRequest()
      await held
    }
    await route.continue()
  })
  return { requested, release }
}

test('navigation: finishing a live search leaves an open palette focused', async ({ page }) => {
  await page.goto('/search')
  await waitForInteractiveShell(page)
  const navigation = await holdNavigation(page, '/search')
  const palette = page.getByRole('combobox', { name: 'Command palette input' })
  try {
    await page.getByRole('searchbox').fill('tar')
    await navigation.requested
    await page.keyboard.press('ControlOrMeta+K')
    await expect(palette).toBeFocused()
  } finally {
    navigation.release()
  }
  await expect(page).toHaveURL(/\/search\?q=tar$/)
  await expect(palette).toBeFocused()
})

for (const submit of ['live search', 'Enter']) {
  test(`navigation: typing while a section loads keeps the selected section with ${submit}`, async ({ page }) => {
    await page.goto('/search?q=tar')
    await waitForInteractiveShell(page)
    const navigation = await holdNavigation(page, '/search')
    const nextQuery = page.waitForRequest((request) => {
      if (submit === 'Enter' && !request.isNavigationRequest()) return false
      const url = new URL(request.url())
      return url.pathname === '/search' && url.searchParams.get('q') === 'gzip' && !isPrefetch(request)
    })
    const field = page.getByRole('searchbox')
    try {
      await page.getByRole('link', { name: 'Section 1: User Commands', exact: true }).click()
      await navigation.requested
      await field.fill('gzip')
      if (submit === 'Enter') await field.press('Enter')
      expect(new URL((await nextQuery).url()).searchParams.get('section')).toBe('1')
    } finally {
      navigation.release()
    }
    await expect(page).toHaveURL(/\/search\?q=gzip&section=1$/)
    await expect(field).toHaveValue('gzip')
  })
}

test('navigation: palette page navigation shows feedback after closing until the payload arrives', async ({ page }) => {
  await page.goto('/')
  await waitForInteractiveShell(page)
  await page.getByRole('button', { name: 'Search' }).click()
  await page.getByRole('combobox', { name: 'Command palette input' }).fill('tar --create')
  const option = page.getByRole('option', { name: /tar\(1\)/i })
  await expect(option).toBeVisible()

  const requests = manualRequests(page)
  const navigation = await holdNavigation(page, '/man/tar/1')
  const pending = page.getByRole('status', { name: 'Navigation', exact: true })
  try {
    // Start observing before the click. Locators issued during a document
    // navigation wait for the new document, which this test is holding back.
    await Promise.all([
      page.waitForFunction(() => {
        const status = document.querySelector('[role="status"][aria-label="Navigation"]')
        return location.pathname === '/' && !document.querySelector('[role="dialog"]') &&
          status?.textContent === 'Loading…' && !status.classList.contains('sr-only')
      }),
      option.click({ noWaitAfter: true }),
      navigation.requested,
    ])
  } finally {
    navigation.release()
  }
  await expect(page).toHaveURL(/\/man\/tar\/1#opt-create$/)
  expect(requests).toEqual(['document'])
  await expect(page.getByRole('heading', { name: /tar\(1\)/i })).toBeVisible()
  await expect(page.locator('mark[data-bm-opt]').filter({ hasText: '--create' }).first()).toBeVisible()
  await expect(pending).toBeEmpty()
  await expect(page.locator('#main-content')).toBeFocused()
})

test('navigation: palette search supersedes queued typing and clears feedback even on a repeated search', async ({ page }) => {
  await page.clock.install()
  await page.goto('/search?q=grep')
  await waitForInteractiveShell(page)
  await page.evaluate((key) => {
    localStorage.setItem(key, JSON.stringify({ version: 1, items: [{ kind: 'search', query: 'tar', at: Date.now() }] }))
  }, RECENT_STORAGE_KEY)
  // Hold the typing debounce until the explicit choice is already on its way.
  await page.clock.pauseAt(Date.now() + 1000)
  await page.getByRole('searchbox').fill('gzip')
  await page.keyboard.press('ControlOrMeta+K')
  const option = page.getByRole('option', { name: /tar/ })
  await expect(option).toBeVisible()

  const navigation = await holdNavigation(page, '/search')
  const pending = page.getByRole('status', { name: 'Navigation', exact: true })
  try {
    await option.click()
    await navigation.requested
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0)
    await expect(pending).toHaveText('Loading…')
    await expect(pending).toBeVisible()
    await expect(page).toHaveURL(/\/search\?q=grep$/)
    await page.clock.fastForward(500)
  } finally {
    await page.clock.resume()
    navigation.release()
  }
  await expect(page).toHaveURL(/\/search\?q=tar$/)
  await expect(page.getByRole('searchbox', { name: 'Search man pages' })).toHaveValue('tar')
  await expect(pending).toBeEmpty()

  await page.getByRole('button', { name: 'Search' }).click()
  await option.click()
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0)
  await expect(pending).toBeEmpty()
  await expect(page).toHaveURL(/\/search\?q=tar$/)
})

test('navigation: distro replacement shows feedback as the new page loads and keeps the hash', async ({ page }) => {
  await page.goto('/man/tar/1#synopsis')
  await waitForInteractiveShell(page)
  const pending = page.getByRole('status', { name: 'Navigation', exact: true })

  // Man pages are plain HTML, so choosing a system loads that variant's document;
  // the header says so the moment the choice is made, before the old page goes.
  const shown = await page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Select distribution variant"]')!
    select.value = 'freebsd'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    const status = document.querySelector('[role="status"][aria-label="Navigation"]')!
    return { text: status.textContent, hidden: status.classList.contains('sr-only') }
  })
  expect(shown).toEqual({ text: 'Loading…', hidden: false })

  await expect(page).toHaveURL(/\/man\/tar\/1\?distro=freebsd#synopsis$/)
  await expect(page.getByText('FreeBSD variant: this page is intentionally different for E2E testing.')).toBeVisible()
  await expect(pending).toBeEmpty()

  await page.getByLabel('Select distribution variant').selectOption('debian')
  await expect(page).toHaveURL(/\/man\/tar\/1#synopsis$/)
  await expect(page.getByLabel('Select distribution variant')).toHaveValue('debian')
  await expect(pending).toBeEmpty()
})

function manualRequests(page: Page) {
  const types: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/man/')) types.push(request.resourceType())
  })
  return types
}

for (const path of ['/section/1', '/search?q=tar']) {
  test(`navigation: ${path} opens only the chosen manual and dims its link while loading`, async ({ page }) => {
    const requests = manualRequests(page)
    await page.goto(path)
    await waitForInteractiveShell(page)
    await page.waitForLoadState('networkidle')
    expect(requests).toEqual([])
    const link = page.getByRole('link', { name: /^tar\(1\)/ })
    await expect(link).toHaveCSS('opacity', '1')

    const navigation = await holdNavigation(page, '/man/tar/1')
    try {
      await Promise.all([
        page.waitForFunction(() => {
          const target = document.querySelector('a[href="/man/tar/1"]')
          return target && getComputedStyle(target).opacity === '0.55'
        }),
        link.click({ noWaitAfter: true }),
        navigation.requested,
      ])
    } finally {
      navigation.release()
    }
    await expect(page).toHaveURL(/\/man\/tar\/1$/)
    await expect(page.getByRole('heading', { name: /tar\(1\)/i })).toBeVisible()
    expect(requests).toEqual(['document'])
  })
}

// The home list and the section switcher put nine section links on screen. A
// prefetch of one carries no list, so none is requested until a link is chosen.
for (const [path, name, target] of [
  ['/', /Library Functions$/, '/section/3'],
  ['/section/1?from=t', 'Previous', '/section/1'],
] as const) {
  test(`navigation: ${path} requests only the chosen section and dims its link while loading`, async ({ page }) => {
    const sections: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (request.headers()['rsc'] === '1' && pathname.startsWith('/section/')) sections.push(pathname)
    })
    await page.goto(path)
    await waitForInteractiveShell(page)
    const link = page.getByRole('main').getByRole('link', { name })
    await link.scrollIntoViewIfNeeded()
    await page.waitForLoadState('networkidle')
    expect(sections).toEqual([])

    const navigation = await holdNavigation(page, target)
    try {
      await link.click()
      await navigation.requested
      await expect(link).toHaveCSS('opacity', '0.55')
    } finally {
      navigation.release()
    }
    await expect(page).toHaveURL((url) => url.pathname === target && url.search !== '?from=t')
    await expect(page.locator('[data-bm-section-list]').getByRole('link').first()).toBeVisible()
    expect(sections).toEqual([target])
  })
}

// /search has no loading boundary either. Home does, so a link to it may still
// prefetch its skeleton (the last test in this file).
for (const [path, name] of [
  ['/search', 'tar'],
  ['/search?q=tarr', 'tar'],
  ['/definitely/not/a-route', 'Search'],
] as const) {
  test(`navigation: ${path} requests no search until its link is followed`, async ({ page }) => {
    const searches: string[] = []
    page.on('request', (request) => {
      const { pathname, searchParams } = new URL(request.url())
      if (request.headers()['rsc'] === '1' && pathname === '/search') searches.push(searchParams.get('q') ?? '')
    })
    await page.goto(path)
    await waitForInteractiveShell(page)
    const link = page.getByRole('main').getByRole('link', { name, exact: true })
    await expect(link).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(searches).toEqual([])

    await link.click()
    const q = name === 'tar' ? 'tar' : ''
    await expect(page).toHaveURL((url) => url.pathname === '/search' && (url.searchParams.get('q') ?? '') === q)
    await expect(page.getByRole('searchbox', { name: 'Search man pages' })).toHaveValue(q)
    expect(searches).toEqual([q])
  })
}

test('navigation: retrying a pending manual keeps feedback until the page is restored', async ({ page }) => {
  await page.goto('/section/1')
  await waitForInteractiveShell(page)
  const navigation = await holdNavigation(page, '/man/tar/1')
  try {
    const states = await page.evaluate(async () => {
      const link = document.querySelector<HTMLAnchorElement>('a[href="/man/tar/1"]')!
      const status = document.querySelector('[role="status"][aria-label="Navigation"]')!
      const feedback = async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        return [link.hasAttribute('data-bm-link-pending'), status.textContent]
      }
      link.click()
      const first = await feedback()
      link.click()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))
      const second = await feedback()
      window.stop()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      const cancelled = await feedback()
      link.click()
      const third = await feedback()
      window.stop()
      // Playwright disables Chromium's back/forward cache. Replay its restore event.
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      return [first, second, cancelled, third, await feedback()]
    })
    expect(states).toEqual([[true, 'Loading…'], [true, 'Loading…'], [false, ''], [true, 'Loading…'], [false, '']])
  } finally {
    navigation.release()
  }
})

test('navigation: a link to the home page shows its prefetched skeleton while the payload is pending', async ({ page }) => {
  const prefetched = page.waitForResponse((res) => new URL(res.url()).pathname === '/' && isPrefetch(res.request()))
  await page.goto('/definitely/not/a-route')
  await prefetched
  // A still in-flight prefetch would complete the navigation without the skeleton.
  await page.waitForLoadState('networkidle')

  await delayNavigations(page, 1500)
  await page.getByRole('link', { name: 'Go home' }).click()
  await expect(page.getByRole('status', { name: 'Loading' })).toBeVisible()
  await expect(page.getByRole('searchbox', { name: 'Search man pages' })).toBeVisible()
})
