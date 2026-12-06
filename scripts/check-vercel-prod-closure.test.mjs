import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { check } from './check-vercel-prod-closure.mjs'

const lock = (importerDeps, snapshots) => `importers:\n\n  .:\n    dependencies:\n${importerDeps}\n    devDependencies:\n      vercel:\n        specifier: 1.0.0\n        version: 1.0.0\n\nsnapshots:\n\n${snapshots}\n  vercel@1.0.0: {}\n`
const dep = (n) => `      ${n}:\n        specifier: ^1.0.0\n        version: 1.0.0\n`
const clean = { manifests: { 'package.json': { devDependencies: { vercel: '1.0.0' } } } }

test('passes when vercel is only a dev dependency', () => {
  assert.deepEqual(check({ ...clean, lock: lock(dep('a'), '  a@1.0.0:\n    dependencies:\n      b: 1.0.0\n\n  b@1.0.0: {}\n') }), [])
})
test('fails when vercel is moved into dependencies', () => {
  const manifests = { 'package.json': { dependencies: { vercel: '1.0.0' } } }
  assert.match(check({ manifests, lock: lock(dep('vercel'), '') })[0], /lists vercel in dependencies/)
})
test('fails when a production dependency pulls vercel in transitively', () => {
  const errors = check({ ...clean, lock: lock(dep('a'), '  a@1.0.0:\n    optionalDependencies:\n      b: 1.0.0\n\n  b@1.0.0:\n    dependencies:\n      vercel: 1.0.0\n') })
  assert.match(errors[0], /a@1\.0\.0 > b@1\.0\.0 > vercel@1\.0\.0/)
})
test('passes on the real repo', () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
  const manifests = Object.fromEntries(['package.json', 'nextjs/package.json'].map((f) => [f, JSON.parse(read(f))]))
  assert.deepEqual(check({ manifests, lock: read('pnpm-lock.yaml') }), [])
})
