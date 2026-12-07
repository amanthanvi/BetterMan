import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { buildManClient, translatedLangsFromLocales, watchManClient } from './build-man-client.mjs'

const dirs: string[] = []
afterAll(async () => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('betterman.manClientWatchers')]
  // The watch build leaves esbuild watchers running; stopping the service closes them.
  const { stop } = await import('esbuild')
  stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A minimal Next root whose `LANGS` is `langs`; each language's man catalog says which language it is. */
function fixture(langs: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'bm-man-client-'))
  dirs.push(root)
  mkdirSync(path.join(root, 'lib/i18n'), { recursive: true })
  mkdirSync(path.join(root, 'man-client'))
  writeFileSync(path.join(root, 'tsconfig.json'), '{}')
  writeFileSync(path.join(root, 'lib/i18n/locales.ts'), `export const LANGS = ${JSON.stringify(langs)} as const\n`)
  writeFileSync(
    path.join(root, 'lib/i18n/server.ts'),
    'export async function loadCatalog(lang: string) { return { man: { Hello: `hello-${lang}` } } }\n',
  )
  writeFileSync(path.join(root, 'lib/i18n/expand.ts'), 'export const expandPlurals = (messages: object) => messages\n')
  writeFileSync(path.join(root, 'man-client/index.ts'), 'console.log(__BM_LANG__, __BM_DICT__)\n')
  return root
}

describe('the man script languages', () => {
  it('reads every non-English code from LANGS', () => {
    expect(translatedLangsFromLocales(fixture(['en', 'de', 'xx']))).toEqual(['de', 'xx'])
  })

  it('builds one production bundle per LANGS entry, each with its own dictionary', async () => {
    const root = fixture(['en', 'de', 'xx'])
    const urls = (await buildManClient(root)) as Record<string, string>
    expect(Object.keys(urls)).toEqual(['en', 'de', 'xx'])
    expect(urls.xx).toMatch(/^\/_bm\/man\.xx\.[0-9a-f]{16}\.js$/)
    expect(readFileSync(path.join(root, 'public', urls.xx), 'utf8')).toContain('hello-xx')
    expect(readFileSync(path.join(root, 'public', urls.en), 'utf8')).not.toContain('hello-')
  })

  it('watches one development bundle per LANGS entry', async () => {
    const root = fixture(['en', 'yy'])
    const urls = await watchManClient(root)
    expect(urls).toEqual({ en: '/_bm/man.js', yy: '/_bm/man.yy.js' })
    expect(readFileSync(path.join(root, 'public/_bm/man.yy.js'), 'utf8')).toContain('hello-yy')
  })
})
