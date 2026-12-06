import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { check, importerManifestPath, parseLock, snapshotKey } from './check-vercel-prod-closure.mjs'

// A minimal v9 lockfile: importer `.` with `deps` as production dependencies and
// vercel as a dev dependency, plus the given snapshot entries.
const lock = (deps, snapshots, { version = "'9.0'", extra = '' } = {}) =>
  `lockfileVersion: ${version}\n\nimporters:\n\n  .:\n    dependencies:\n${deps}\n    devDependencies:\n      vercel:\n        specifier: 1.0.0\n        version: 1.0.0\n${extra}\nsnapshots:\n\n${snapshots}\n  vercel@1.0.0: {}\n`
const dep = (name, version = '1.0.0') => `      ${name}:\n        specifier: ^1.0.0\n        version: ${version}\n`
const snap = (key, edges = {}, field = 'dependencies') =>
  `  ${key}:\n${Object.keys(edges).length ? `    ${field}:\n${Object.entries(edges).map(([n, v]) => `      ${n}: ${v}\n`).join('')}` : ''}`.replace(/:\n$/, ': {}\n')
const clean = { 'package.json': { devDependencies: { vercel: '1.0.0' } } }

test('passes when vercel is only a dev dependency', () => {
  assert.deepEqual(check({ manifests: clean, lock: lock(dep('a'), `${snap('a@1.0.0', { b: '1.0.0' })}\n  b@1.0.0: {}\n`) }), [])
})
test('fails when vercel is moved into dependencies', () => {
  const manifests = { 'package.json': { dependencies: { vercel: '1.0.0' } } }
  assert.match(check({ manifests, lock: lock(dep('vercel'), '') })[0], /lists vercel in dependencies/)
})
test('fails when a production dependency pulls vercel in transitively', () => {
  const snapshots = `${snap('a@1.0.0', { b: '1.0.0' }, 'optionalDependencies')}\n${snap('b@1.0.0', { vercel: '1.0.0' })}`
  assert.match(check({ manifests: clean, lock: lock(dep('a'), snapshots) })[0], /a@1\.0\.0 > b@1\.0\.0 > vercel@1\.0\.0/)
})

// Finding 1: aliased packages.
test('snapshotKey keeps scoped names, peer suffixes and aliases apart', () => {
  assert.equal(snapshotKey('a', '1.0.0'), 'a@1.0.0')
  assert.equal(snapshotKey('a', "'1.0.0(peer@2.0.0)'"), 'a@1.0.0(peer@2.0.0)')
  assert.equal(snapshotKey('@s/a', '1.0.0(@p/q@2.0.0)'), '@s/a@1.0.0(@p/q@2.0.0)')
  assert.equal(snapshotKey('alias', 'real@1.0.0'), 'real@1.0.0')
  assert.equal(snapshotKey('alias', '@s/real@1.0.0(peer@2.0.0)'), '@s/real@1.0.0(peer@2.0.0)')
  assert.equal(snapshotKey('local', 'link:../local'), null)
})
test('fails when a manifest aliases vercel under another name', () => {
  const manifests = { 'package.json': { dependencies: { 'my-cli': 'npm:vercel@1.0.0' } } }
  const errors = check({ manifests, lock: lock(dep('my-cli', 'vercel@1.0.0'), '') })
  assert.match(errors[0], /lists vercel in dependencies as my-cli \(npm:vercel@1\.0\.0\)/)
  assert.match(errors[1], /production closure: vercel@1\.0\.0/)
})
test('fails when a transitive dependency reaches vercel through an alias', () => {
  const snapshots = `${snap('a@1.0.0', { 'b-alias': 'b@1.0.0(peer@2.0.0)' })}\n${snap('b@1.0.0(peer@2.0.0)', { vercel: '1.0.0' })}\n  peer@2.0.0: {}\n`
  assert.match(check({ manifests: clean, lock: lock(dep('a'), snapshots) })[0], /a@1\.0\.0 > b@1\.0\.0\(peer@2\.0\.0\) > vercel@1\.0\.0/)
})
test('fails when an aliased package is vercel itself', () => {
  const snapshots = snap('a@1.0.0', { cli: 'vercel@1.0.0' })
  assert.match(check({ manifests: clean, lock: lock(dep('a'), snapshots) })[0], /a@1\.0\.0 > vercel@1\.0\.0/)
})

// Finding 2: fail closed.
test('fails on an empty lockfile instead of passing', () => {
  const errors = check({ manifests: { 'package.json': {} }, lock: '' })
  assert.match(errors.join('\n'), /lockfileVersion/)
  assert.match(errors.join('\n'), /no importers/)
  assert.match(errors.join('\n'), /no snapshots/)
})
test('fails when the importers or snapshots section is missing', () => {
  const noSnapshots = "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a:\n        version: 1.0.0\n"
  const noImporters = "lockfileVersion: '9.0'\n\nsnapshots:\n\n  a@1.0.0: {}\n"
  assert.match(check({ manifests: { 'package.json': {} }, lock: noSnapshots }).join('\n'), /no snapshots/)
  assert.match(check({ manifests: { 'package.json': {} }, lock: noImporters }).join('\n'), /no importers/)
})
test('fails and names the key when an edge or importer dependency does not resolve', () => {
  const edge = check({ manifests: clean, lock: lock(dep('a'), snap('a@1.0.0', { gone: '9.9.9' })) })
  assert.match(edge.join('\n'), /does not resolve to a snapshot: a@1\.0\.0 > gone > gone@9\.9\.9/)
  const root = check({ manifests: clean, lock: lock(dep('missing'), '') })
  assert.match(root.join('\n'), /does not resolve to a snapshot: importer \. > missing > missing@1\.0\.0/)
})
test('fails on a lockfile version the parser was not written for', () => {
  const errors = check({ manifests: clean, lock: lock(dep('a'), snap('a@1.0.0'), { version: "'10.0'" }) })
  assert.match(errors.join('\n'), /lockfileVersion "10\.0" is not one this check was written for/)
})

// Finding 3: manifests come from the importers; peerDependencies count.
test('fails when an importer has no manifest provided', () => {
  const two = lock(dep('a'), snap('a@1.0.0'), { extra: '\n  nextjs:\n    dependencies:\n      a:\n        specifier: ^1.0.0\n        version: 1.0.0\n' })
  assert.deepEqual(parseLock(two).importers, ['.', 'nextjs'])
  assert.match(check({ manifests: clean, lock: two })[0], /nextjs\/package\.json is missing for importer nextjs/)
  assert.deepEqual(check({ manifests: { ...clean, 'nextjs/package.json': {} }, lock: two }), [])
  assert.equal(importerManifestPath('.'), 'package.json')
  assert.equal(importerManifestPath('nextjs'), 'nextjs/package.json')
})
test('fails when a manifest lists vercel in peerDependencies', () => {
  const manifests = { 'package.json': { peerDependencies: { vercel: '*' } } }
  assert.match(check({ manifests, lock: lock(dep('a'), snap('a@1.0.0')) })[0], /lists vercel in peerDependencies/)
})

// Finding 4: line endings, quoting, lookalike names.
test('reads a lockfile with CRLF line endings', () => {
  const crlf = (s) => s.replace(/\n/g, '\r\n')
  assert.deepEqual(check({ manifests: clean, lock: crlf(lock(dep('a'), snap('a@1.0.0'))) }), [])
  const hit = crlf(lock(dep('a'), snap('a@1.0.0', { vercel: '1.0.0' })))
  assert.match(check({ manifests: clean, lock: hit })[0], /a@1\.0\.0 > vercel@1\.0\.0/)
})
test('reads double-quoted keys and values', () => {
  const quoted = `lockfileVersion: "9.0"\n\nimporters:\n\n  ".":\n    dependencies:\n      "a":\n        specifier: "^1.0.0"\n        version: "1.0.0"\n\nsnapshots:\n\n  "a@1.0.0":\n    dependencies:\n      "vercel": "1.0.0"\n\n  "vercel@1.0.0": {}\n`
  assert.match(check({ manifests: clean, lock: quoted })[0], /a@1\.0\.0 > vercel@1\.0\.0/)
})
test('ignores names that only contain vercel', () => {
  const names = ['@vercel/analytics', 'vercel-helper', '@sentry/vercel-edge']
  const manifests = { 'package.json': { dependencies: Object.fromEntries(names.map((n) => [n, '1.0.0'])), optionalDependencies: { 'my-vercel': 'npm:vercel-helper@1.0.0' } } }
  const snapshots = names.map((n) => snap(`${n}@1.0.0`)).join('\n')
  assert.deepEqual(check({ manifests, lock: lock(names.map((n) => dep(n)).join(''), snapshots) }), [])
})

// Finding 5: every manifest field is covered.
test('fails when a manifest lists vercel in optionalDependencies', () => {
  const manifests = { 'package.json': { optionalDependencies: { vercel: '1.0.0' } } }
  assert.match(check({ manifests, lock: lock(dep('a'), snap('a@1.0.0')) })[0], /lists vercel in optionalDependencies/)
})

test('passes on the real repo and its lockfile has no unresolved edges', () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
  const text = read('pnpm-lock.yaml')
  const parsed = parseLock(text)
  assert.deepEqual(parsed.unresolved, [])
  assert.ok(parsed.importers.length > 0 && parsed.graph.size > 0)
  const manifests = Object.fromEntries(parsed.importers.map((i) => [importerManifestPath(i), JSON.parse(read(importerManifestPath(i)))]))
  assert.deepEqual(check({ manifests, lock: text }), [])
})
