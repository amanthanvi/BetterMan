import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { check, runPnpm, vercelPaths } from './check-vercel-prod-closure.mjs'

const ok = (value) => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) })
const found = (field = 'devDependencies', via = []) => [{ name: 'vercel', dependents: [via.reduceRight((inner, name) => ({ name, dependents: [inner] }), { name: 'root', depField: field })] }]

// Decision logic with injected pnpm output: [frozen install, control query, production query].
const decide = (...answers) => {
  const calls = []
  const run = async (args) => { calls.push(args); return answers[calls.length - 1] ?? ok([]) }
  return check(run).then((errors) => ({ errors, calls }))
}

test('passes when only the positive control finds vercel', async () => {
  const { errors, calls } = await decide(ok(''), ok(found()), ok([]))
  assert.deepEqual(errors, [])
  assert.deepEqual(calls.map((c) => c[0]), ['install', 'why', 'why'])
  assert.ok(calls[2].includes('--prod') && !calls[1].includes('--prod'))
})
test('reports each path when the production query finds vercel', async () => {
  const { errors } = await decide(ok(''), ok(found()), ok(found('dependencies', ['mid', 'a'])))
  assert.deepEqual(errors, ['vercel is in the production closure: root (dependencies) > a > mid > vercel'])
})
test('ignores entries that are not named vercel', async () => {
  const { errors } = await decide(ok(''), ok(found()), ok([{ name: 'vercel-helper', dependents: [{ name: 'root', depField: 'dependencies' }] }]))
  assert.deepEqual(errors, [])
})
test('fails when the positive control finds nothing', async () => {
  const { errors, calls } = await decide(ok(''), ok([]), ok([]))
  assert.match(errors[0], /positive control failed.*finds no vercel/)
  assert.equal(calls.length, 2)
})
test('fails when the lockfile is out of date or unreadable', async () => {
  const { errors, calls } = await decide({ code: 1, stdout: '' })
  assert.match(errors[0], /not up to date.*code 1/)
  assert.equal(calls.length, 1)
})
test('fails on non-zero exit, empty or unparseable output from either query', async () => {
  for (const bad of [{ code: 1, stdout: '[]' }, ok(''), ok('not json'), ok('{"a":1}')]) {
    assert.match((await decide(ok(''), bad, ok([]))).errors[0], /positive control failed/)
    assert.match((await decide(ok(''), ok(found()), bad)).errors[0], /production query failed/)
  }
})
test('vercelPaths rejects untrusted output', () => {
  assert.throws(() => vercelPaths({ code: 2, stdout: '[]' }), /code 2/)
  assert.throws(() => vercelPaths(ok('')), /not JSON/)
  assert.throws(() => vercelPaths(ok('{}')), /not a list/)
})

// Real pnpm against scratch workspaces. `file:` packages resolve offline.
const root = mkdtempSync(join(tmpdir(), 'vercel-closure-'))
after(() => rmSync(root, { recursive: true, force: true }))
const packageManager = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).packageManager
const json = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(value)) }
let n = 0
async function scratch({ root: rootPkg, a = {}, extraFake = {}, lockfile = true }) {
  const dir = join(root, `w${n++}`)
  writeFileSync((mkdirSync(dir), join(dir, 'pnpm-workspace.yaml')), 'packages:\n  - packages/*\n')
  json(join(dir, 'package.json'), { name: 'root', version: '1.0.0', private: true, packageManager, ...rootPkg })
  json(join(dir, 'packages/a/package.json'), { name: 'a', version: '1.0.0', ...a })
  json(join(dir, 'fake/vercel/package.json'), { name: 'vercel', version: '1.0.0' })
  json(join(dir, 'fake/mid/package.json'), { name: 'mid', version: '1.0.0', dependencies: { vercel: 'file:../vercel' } })
  for (const [name, pkg] of Object.entries(extraFake)) json(join(dir, `fake/${name}/package.json`), pkg)
  if (lockfile) assert.equal((await runPnpm(['install', '--lockfile-only', '--offline', '--ignore-scripts'], dir)).code, 0)
  return dir
}
const run = (dir) => (args) => runPnpm(args, dir)
const V = 'file:./fake/vercel', VA = 'file:../../fake/vercel'

test('real pnpm: dev dependency only passes', async () => {
  assert.deepEqual(await check(run(await scratch({ root: { devDependencies: { vercel: V } } }))), [])
})
test('real pnpm: direct production dependency of the root fails', async () => {
  const errors = await check(run(await scratch({ root: { dependencies: { vercel: V } } })))
  assert.deepEqual(errors, ['vercel is in the production closure: root (dependencies) > vercel'])
})
test('real pnpm: production dependency of a second workspace package fails', async () => {
  const errors = await check(run(await scratch({ root: { devDependencies: { vercel: V } }, a: { dependencies: { vercel: VA } } })))
  assert.deepEqual(errors, ['vercel is in the production closure: a (dependencies) > vercel'])
})
test('real pnpm: transitive production dependency fails', async () => {
  const errors = await check(run(await scratch({ root: { devDependencies: { vercel: V } }, a: { dependencies: { mid: 'file:../../fake/mid' } } })))
  assert.deepEqual(errors, ['vercel is in the production closure: a (dependencies) > mid > vercel'])
})
test('real pnpm: optional dependency fails', async () => {
  const errors = await check(run(await scratch({ root: { devDependencies: { vercel: V } }, a: { optionalDependencies: { vercel: VA } } })))
  assert.deepEqual(errors, ['vercel is in the production closure: a (optionalDependencies) > vercel'])
})
test('real pnpm: names that only contain vercel pass', async () => {
  const lookalikes = { 'vercel-helper': { name: 'vercel-helper', version: '1.0.0' }, analytics: { name: '@vercel/analytics', version: '1.0.0' }, edge: { name: '@sentry/vercel-edge', version: '1.0.0' } }
  const dependencies = { 'vercel-helper': 'file:./fake/vercel-helper', '@vercel/analytics': 'file:./fake/analytics', '@sentry/vercel-edge': 'file:./fake/edge' }
  const extraFake = { 'vercel-helper': lookalikes['vercel-helper'], analytics: lookalikes.analytics, edge: lookalikes.edge }
  assert.deepEqual(await check(run(await scratch({ root: { dependencies, devDependencies: { vercel: V } }, extraFake }))), [])
})
test('real pnpm: a lockfile older than the manifests fails', async () => {
  const dir = await scratch({ root: { devDependencies: { vercel: V } } })
  json(join(dir, 'package.json'), { name: 'root', version: '1.0.0', private: true, packageManager, dependencies: { vercel: V } })
  assert.match((await check(run(dir)))[0], /not up to date/)
})
test('real pnpm: a missing lockfile fails', async () => {
  assert.match((await check(run(await scratch({ root: { devDependencies: { vercel: V } }, lockfile: false }))))[0], /not up to date|could not read/)
})
test('real pnpm: a workspace without vercel fails the positive control', async () => {
  assert.match((await check(run(await scratch({ root: {} }))))[0], /positive control failed/)
})

test('real repo: passes, and the control still finds vercel as a dev dependency', async () => {
  assert.deepEqual(await check(), [])
  const control = vercelPaths(await runPnpm(['why', 'vercel', '-r', '--json', '--depth', '1000']))
  assert.ok(control.some((p) => p.endsWith('(devDependencies) > vercel')), control.join('\n'))
})
