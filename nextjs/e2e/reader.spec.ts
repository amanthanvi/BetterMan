import { test, expect, type Page } from '@playwright/test'

import { waitForInteractiveShell } from './shortcuts'

const MACOS_MARKER = 'macOS variant: this page is intentionally different for E2E testing.'
const UBUNTU_MARKER = 'Ubuntu variant: this page is intentionally different for E2E testing.'

function duplicateIds(page: Page) {
  return page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id)
    return ids.filter((id, i) => ids.indexOf(id) !== i)
  })
}

async function storedDistro(page: Page) {
  const cookie = (await page.context().cookies()).find((c) => c.name === 'bm-distro')?.value ?? null
  const local = await page.evaluate(() => localStorage.getItem('bm-distro'))
  return { cookie, local }
}

test('reader: the options index and the body definitions have distinct ids', async ({ page }) => {
  await page.goto('/man/tar/1')
  const row = page.getByRole('table', { name: 'Command-line options' }).getByRole('link', { name: /--create/ })
  await expect(row).toHaveAttribute('id', 'opt-opt-create')
  await expect(row).toHaveAttribute('href', '#opt-opt-create')
  await expect(page.locator('dt#opt-create')).toHaveCount(1)
  expect(await duplicateIds(page)).toEqual([])
})

test('reader: an existing #anchor link lands on the body definition and selects the option', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 })
  await page.goto('/man/tar/1#opt-create')
  await expect(page.locator('dt#opt-create')).toBeInViewport()
  await expect(page.locator('mark[data-bm-opt]').filter({ hasText: '--create' }).first()).toBeVisible()
})

test('reader: an options row links to itself', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 })
  await page.goto('/man/tar/1#opt-opt-create')
  const row = page.locator('#opt-opt-create')
  await expect(row).toBeInViewport()
  await expect(page.locator('mark[data-bm-opt]').first()).toBeVisible()

  await page.goto('/man/tar/1')
  await waitForInteractiveShell(page)
  await page.getByRole('table', { name: 'Command-line options' }).getByText('-c', { exact: true }).click()
  await expect(page).toHaveURL(/\/man\/tar\/1#opt-opt-create$/)
})

test('reader: option highlighting marks a flag only as a whole token', async ({ page }) => {
  await page.goto('/man/tar/1')
  await waitForInteractiveShell(page)
  await page.getByRole('table', { name: 'Command-line options' }).getByText('-c', { exact: true }).click()

  // `-c` also occurs inside `Non-compressed` and `--catalog`; only the standalone flag is marked.
  const paragraph = page.locator('p').filter({ hasText: 'Non-compressed input and --catalog' })
  await expect(paragraph.locator('mark[data-bm-opt]')).toHaveText(['-c'])
})

test('reader: f opens find; typing shows match 1 and the first Enter goes to match 2', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 500 })
  await page.goto('/man/bash/1')
  await waitForInteractiveShell(page)

  const findbar = page.locator('[data-bm-findbar]')
  const input = findbar.getByRole('textbox', { name: 'Find in page' })
  await page.keyboard.press('f')
  await expect(input).toBeVisible()
  await expect(input).toBeFocused()
  await input.fill('')
  await input.pressSequentially('known issue')

  const count = findbar.getByText(/^\d+\/\d+$/)
  await expect(count).toHaveText('1/30')
  const marks = page.locator('mark[data-bm-find]')
  await expect(marks.first()).toHaveClass(/bm-find-active/)
  await expect(marks.first()).toBeInViewport()

  await page.keyboard.press('Enter')
  await expect(count).toHaveText('2/30')
  await expect(marks.nth(1)).toHaveClass(/bm-find-active/)
  await expect(marks.first()).not.toHaveClass(/bm-find-active/)
})

test('reader: Find leaves unrelated syntax alone and can match across syntax spans', async ({ page }) => {
  await page.goto('/man/printf/3')
  await waitForInteractiveShell(page)
  const code = page.locator('#description-code code')
  const original = await code.innerHTML()
  await page.keyboard.press('/')
  const input = page.getByRole('textbox', { name: 'Find in page' })
  await input.fill('stdout')
  await expect(page.locator('mark.bm-find-active')).toHaveText('stdout')
  expect(await code.innerHTML()).toBe(original)
  await input.fill('int printf')
  await expect(code.locator('mark.bm-find-active')).toHaveText('int printf')
  await input.clear()
  expect(await code.innerHTML()).toBe(original)
})

test('reader: Enter commits a pending Find and Escape discards the next edit', async ({ page }) => {
  await page.goto('/man/bash/1')
  await waitForInteractiveShell(page)
  await page.keyboard.press('/')
  const input = page.getByRole('textbox', { name: 'Find in page' })
  // Dispatch both keys before a debounce timer can fire, even on a busy worker.
  await input.evaluate((el) => {
    if (!(el instanceof HTMLInputElement)) throw new Error('Expected the Find input')
    for (const [value, key] of [['known issue', 'Enter'], ['filler block', 'Escape']] as const) {
      el.value = value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    }
  })
  await expect(page.locator('[data-bm-findbar]')).toHaveCount(0)
  await page.keyboard.press('n')
  await expect(page.locator('mark[data-bm-find]').nth(1)).toHaveClass(/bm-find-active/)
  await page.keyboard.press('/')
  await expect(input).toHaveValue('known issue')
  await expect(page.locator('[data-bm-findbar] [aria-live]')).toHaveText('Match 2 of 30')
})

test('reader: the heading palette and bracket keys navigate the same sections', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/man/bash/1')
  await waitForInteractiveShell(page)
  await page.keyboard.press('ControlOrMeta+K')
  const input = page.getByRole('combobox', { name: 'Command palette input' })
  await input.fill('#notes')
  await input.press('Enter')
  await expect(page).toHaveURL(/#notes$/)
  await expect(page.locator('#notes')).toBeInViewport()
  await page.keyboard.press('[')
  await expect(page).toHaveURL(/#description$/)
  await expect(page.locator('#description')).toBeInViewport()
  await page.keyboard.press(']')
  await expect(page).toHaveURL(/#notes$/)
  await expect(page.locator('#notes')).toBeInViewport()
})

test('reader: a flag change preserves the last Find position even with the bar closed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/man/tar/1')
  await waitForInteractiveShell(page)
  await page.keyboard.press('/')
  const input = page.getByRole('textbox', { name: 'Find in page' })
  await input.fill('archive')
  const hits = page.locator('mark[data-bm-find]')
  await expect(hits.first()).toHaveClass(/bm-find-active/)
  await input.press('Enter')
  await expect(hits.nth(1)).toHaveClass(/bm-find-active/)
  await input.press('Escape')
  await page.getByRole('table', { name: 'Command-line options' }).getByText('-c', { exact: true }).click()
  await expect(page.locator('mark[data-bm-opt]').first()).toBeVisible()
  await page.keyboard.press('n')
  await expect(hits.nth(2)).toHaveClass(/bm-find-active/)
  await page.keyboard.press('/')
  await expect(input).toHaveValue('archive')
  await expect(page.locator('[data-bm-findbar] [aria-live]')).toHaveText(/Match 3 of /)
})

test('reader: Find follows the sorted table and skips its controls', async ({ page }) => {
  await page.goto('/man/ascii/7')
  await waitForInteractiveShell(page)
  const sort = page.getByRole('columnheader', { name: 'Dec' }).getByRole('button')
  await page.keyboard.press('/')
  const input = page.getByRole('textbox', { name: 'Find in page' })
  await input.fill('06')
  const current = page.locator('td:has(mark.bm-find-active)')
  await expect(current).toHaveText('060')
  await sort.click()
  await sort.click()
  await expect(page.locator('[data-bm-findbar] [aria-live]')).toHaveText('Match 3 of 3')
  await input.press('Enter')
  await expect(current).toHaveText('062')
  await input.fill('Original order')
  await expect(page.locator('[data-bm-findbar] [aria-live]')).toHaveText('No matches')
  await expect(page.locator('[data-bm-table-tools] mark')).toHaveCount(0)
})

test('reader: a shared ?distro= link does not become the default distro', async ({ page }) => {
  await page.goto('/man/tar/1?distro=macos')
  await expect(page.getByText(MACOS_MARKER)).toBeVisible()
  await waitForInteractiveShell(page)
  await expect(page.getByLabel('Select distribution variant')).toHaveValue('macos')
  expect(await storedDistro(page)).toEqual({ cookie: null, local: null })

  // systemctl(1) is not in the macOS release, so this only renders on the Debian default.
  const res = await page.goto('/man/systemctl/1')
  expect(res?.status()).toBe(200)
  const header = page.locator('header').filter({ has: page.getByRole('heading', { level: 1, name: /systemctl\(1\)/i }) })
  await expect(header.getByText('Debian', { exact: true })).toBeVisible()
  expect(await storedDistro(page)).toEqual({ cookie: null, local: null })
})

test('reader: a shared ?distro= link keeps a chosen default', async ({ page }) => {
  await page.goto('/man/tar/1')
  await waitForInteractiveShell(page)
  await page.getByRole('button', { name: 'Reading preferences' }).click()
  const dialog = page.getByRole('dialog', { name: 'Reading preferences' })
  await dialog.getByRole('radiogroup', { name: 'Default distro' }).getByRole('radio', { name: '@ubuntu' }).click()
  await expect(page).toHaveURL(/\?distro=ubuntu$/)
  await expect.poll(() => storedDistro(page)).toEqual({ cookie: 'ubuntu', local: 'ubuntu' })

  await page.goto('/man/tar/1?distro=macos')
  await expect(page.getByText(MACOS_MARKER)).toBeVisible()
  await waitForInteractiveShell(page)
  await page.getByRole('button', { name: 'Reading preferences' }).click()
  await expect(dialog.getByRole('radiogroup', { name: 'Default distro' }).getByRole('radio', { name: '@ubuntu' })).toBeChecked()
  expect(await storedDistro(page)).toEqual({ cookie: 'ubuntu', local: 'ubuntu' })

  await page.goto('/man/tar/1')
  await expect(page.getByText(UBUNTU_MARKER)).toBeVisible()
})

async function chooseUbuntuDefault(page: Page) {
  await page.goto('/man/tar/1')
  await waitForInteractiveShell(page)
  await page.getByRole('button', { name: 'Reading preferences' }).click()
  const dialog = page.getByRole('dialog', { name: 'Reading preferences' })
  await dialog.getByRole('radiogroup', { name: 'Default distro' }).getByRole('radio', { name: '@ubuntu' }).click()
  await expect.poll(() => storedDistro(page)).toEqual({ cookie: 'ubuntu', local: 'ubuntu' })
}

test('reader: an explicit Debian link keeps Debian through links while the default stays Ubuntu', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await chooseUbuntuDefault(page)

  await page.goto('/man/tar/1?distro=debian')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('tar')
  await expect(page.getByText(UBUNTU_MARKER)).toHaveCount(0)
  await waitForInteractiveShell(page)

  await page.getByRole('button', { name: 'Copy link to clipboard' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/man\/tar\/1\?distro=debian$/)

  const siteHeader = page.getByRole('banner', { name: 'Site header' })
  await expect(siteHeader.getByRole('link', { name: /BetterMan/ })).toHaveAttribute('href', '/?distro=debian')
  await expect(page.locator('article p').getByRole('link', { name: 'bash(1)' })).toHaveAttribute('href', '/man/bash/1?distro=debian')
  await page.getByRole('complementary', { name: 'See also' }).getByRole('link', { name: 'gzip(1)' }).click()
  await expect(page).toHaveURL(/\/man\/gzip\/1\?distro=debian$/)
  const header = page.locator('header').filter({ has: page.getByRole('heading', { level: 1, name: /gzip\(1\)/i }) })
  await expect(header.getByText('Debian', { exact: true })).toBeVisible()

  // The shell persists across client navigation, so its handlers are still attached.
  await page.getByRole('button', { name: 'Search' }).click()
  await page.getByRole('combobox', { name: 'Command palette input' }).fill('>go home')
  await page.getByRole('option', { name: /Go home/ }).click()
  await expect(page).toHaveURL(/\/\?distro=debian$/)
  await page.getByRole('region', { name: 'Browse sections' }).getByRole('link', { name: /^1\b/ }).click()
  await expect(page).toHaveURL(/\/section\/1\?distro=debian$/)
  await expect(page.getByRole('link', { name: /^tar\(1\)/ })).toHaveAttribute('href', '/man/tar/1?distro=debian')

  await page.goto('/search?q=tar&distro=debian')
  await page.getByRole('link', { name: /tar\(1\)/i }).first().click()
  await expect(page).toHaveURL(/\/man\/tar\/1\?distro=debian$/)
  await expect(page.getByText(UBUNTU_MARKER)).toHaveCount(0)
  expect(await storedDistro(page)).toEqual({ cookie: 'ubuntu', local: 'ubuntu' })

  // A bare URL still resolves on the stored default.
  await page.goto('/man/tar/1')
  await expect(page.getByText(UBUNTU_MARKER)).toBeVisible()
})

test('reader: a bare URL sends a reader with another default to its explicit URL, whose links keep it', async ({ page, context, request }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await chooseUbuntuDefault(page)

  // Man pages are cached at the edge, so the bare URL never varies by cookie: the
  // proxy answers this reader privately with the explicit URL (#389).
  const redirect = await page.request.get('/man/tar/1', { maxRedirects: 0 })
  expect(redirect.status()).toBe(307)
  expect(redirect.headers()['location']).toBe('/man/tar/1?distro=ubuntu')
  expect(redirect.headers()['cache-control']).toBe('private, no-store')

  await page.goto('/man/tar/1#synopsis')
  await expect(page).toHaveURL(/\/man\/tar\/1\?distro=ubuntu#synopsis$/)
  await expect(page.getByText(UBUNTU_MARKER)).toBeVisible()
  await waitForInteractiveShell(page)
  await page.getByRole('button', { name: 'Copy link to clipboard' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/man\/tar\/1\?distro=ubuntu#synopsis$/)
  await expect(page.getByRole('banner', { name: 'Site header' }).getByRole('link', { name: /BetterMan/ })).toHaveAttribute('href', '/?distro=ubuntu')
  await expect(page.locator('article p').getByRole('link', { name: 'bash(1)' })).toHaveAttribute('href', '/man/bash/1?distro=ubuntu')

  // Without such a default the bare URL is the shared, cacheable Debian page, and its links stay bare.
  const bare = await request.get('/man/tar/1', { maxRedirects: 0 })
  expect(bare.status()).toBe(200)
  const html = await bare.text()
  expect(html).not.toContain(UBUNTU_MARKER)
  expect(html).toContain('href="/man/gzip/1"')
  expect(html).not.toMatch(/href="[^"]*distro=/)
})

test('reader: a stored default that has not reached the cookie yet still picks the distro', async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('bm-e2e-seeded')) {
      localStorage.setItem('bm-distro', 'ubuntu')
      sessionStorage.setItem('bm-e2e-seeded', '1')
    }
  })
  await page.goto('/search?q=tar')
  await waitForInteractiveShell(page)
  await expect.poll(() => storedDistro(page)).toEqual({ cookie: 'ubuntu', local: 'ubuntu' })
  const result = page.getByRole('link', { name: /tar\(1\)/i }).first()
  await expect(result).toHaveAttribute('href', '/man/tar/1')
  await result.click()
  await expect(page).toHaveURL(/\/man\/tar\/1\?distro=ubuntu$/)
  await expect(page.getByText(UBUNTU_MARKER)).toBeVisible()
})

test('reader: link hrefs on an explicit-distro URL do not depend on the distro cookie', async ({ request }) => {
  const hrefs = async (path: string, cookie: string | null) => {
    const res = await request.get(path, { headers: cookie ? { cookie: `bm-distro=${cookie}` } : {} })
    expect(res.status(), path).toBe(200)
    // The language switch's own links (`/-/lang/…`) carry the page to return to, not the reading context.
    return [...(await res.text()).matchAll(/<a\b[^>]*\shref="(\/[^"]*)"/g)].map((m) => m[1]).filter((href) => !href.startsWith('/-/'))
  }
  for (const path of ['/man/tar/1?distro=debian', '/?distro=debian', '/search?q=tar&distro=debian', '/section/1?distro=debian']) {
    const plain = await hrefs(path, null)
    expect(plain.length, path).toBeGreaterThan(1)
    for (const href of plain) expect(href, path).toContain('distro=debian')
    expect(await hrefs(path, 'ubuntu'), path).toEqual(plain)
    expect(await hrefs(path, 'macos'), path).toEqual(plain)
  }
})

test('reader: a page missing from the active distro links to the distros that have it', async ({ page }) => {
  const res = await page.goto('/man/systemctl/1?distro=macos')
  expect(res?.status()).toBe(404)
  const others = page.getByRole('region', { name: 'Other distributions' })
  await expect(others).toContainText('Not in macOS (BSD-licensed subset).')
  await expect(others.getByRole('link')).toHaveText(['Debian', 'Ubuntu', 'Fedora'])

  await others.getByRole('link', { name: 'Ubuntu' }).click()
  await expect(page).toHaveURL(/\/man\/systemctl\/1\?distro=ubuntu$/)
  await expect(page.getByRole('heading', { level: 1 })).toContainText('systemctl')
})

test('reader: a page missing everywhere lists no other distributions', async ({ page }) => {
  const res = await page.goto('/man/ta/9')
  expect(res?.status()).toBe(404)
  await expect(page.getByRole('link', { name: 'tar(1)' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Other distributions' })).toHaveCount(0)
})

test('reader: report a problem opens a prefilled bug report for the served page', async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin
  // The URL names the served distro, Debian included, so the report reproduces on any default.
  for (const [path, distro, label, served] of [
    ['/man/tar/1', 'debian', 'Debian', '/man/tar/1?distro=debian'],
    ['/man/tar/1?distro=ubuntu', 'ubuntu', 'Ubuntu', '/man/tar/1?distro=ubuntu'],
  ]) {
    // Built on the server: the HTML has the absolute URL before hydration.
    expect(await (await request.get(path)).text(), path).toContain(encodeURIComponent(`${origin}${served}`))
    await page.goto(path)
    const link = page.getByRole('link', { name: 'Report a problem' })
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('href', new RegExp(`^https://github\\.com/amanthanvi/BetterMan/issues/new\\?.*${encodeURIComponent(origin)}`))
    const href = new URL((await link.getAttribute('href'))!)
    expect(href.searchParams.get('template'), path).toBe('bug_report.yml')
    expect(href.searchParams.get('title'), path).toBe(`[Bug]: tar(1) on ${label}`)
    const body = href.searchParams.get('what-happened') ?? ''
    expect(body, path).toContain('Page: tar(1)\n')
    expect(body, path).toContain(`Distro: ${label}\n`)
    expect(body, path).toContain('Package: tar 1.35+dfsg-3\n')
    expect(body, path).toMatch(new RegExp(`Dataset release: e2e-${distro}-\\d+\\n`))
    expect(body, path).toContain(`URL: ${origin}${served}`)
  }
})

test('reader: RELATED leaves out pages SEE ALSO already lists', async ({ page }) => {
  await page.goto('/man/tar/1')
  await expect(page.getByRole('complementary', { name: 'See also' }).getByRole('link', { name: 'gzip(1)' })).toBeVisible()
  const related = page.getByRole('complementary', { name: 'Related commands' })
  await expect(related.getByRole('link')).toHaveCount(1)
  await expect(related.getByRole('link')).toContainText('bash(1)')
})

test('reader: plain-text URLs become external links', async ({ page }) => {
  await page.goto('/man/tar/1')
  const link = page.getByRole('link', { name: /^https:\/\/www\.gnu\.org\/software\/tar\// })
  await expect(link).toHaveAttribute('href', 'https://www.gnu.org/software/tar/')
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
})

test('reader: code blocks in section 3 default to C highlighting', async ({ page }) => {
  await page.goto('/man/printf/3')
  const code = page.locator('#description-code code')
  await expect(code).toHaveClass(/language-c/)
  await expect(code.locator('.hljs-type').first()).toBeVisible()

  await page.goto('/man/tar/1')
  await expect(page.locator('#example-1 code')).toHaveClass(/language-bash/)
})

test('reader: the home browse label names the sections it lists', async ({ page }) => {
  await page.goto('/')
  const browse = page.getByRole('region', { name: 'Browse sections' })
  await expect(browse.getByRole('link', { name: /^1\s/ })).toBeVisible()
  await expect(browse.getByRole('link', { name: /^3\s/ })).toBeVisible()
  // The seed lists sections 1, 3 and 7 (ascii(7), for the man page's live tables).
  await expect(browse.getByText('Sections 1, 3, 7', { exact: true })).toBeVisible()
})
