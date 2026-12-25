import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, describeFailure, runPnpm, vercelPaths, whyArgs } from './check-vercel-prod-closure.mjs'

const ok = (value) => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) })
const found = (field = 'devDependencies', via = []) => [{ name: 'vercel', dependents: [via.reduceRight((inner, name) => ({ name, dependents: [inner] }), { name: 'root', depField: field })] }]

// Decision logic with injected pnpm output, run against a tiny fake repository root.
const fake = mkdtempSync(join(tmpdir(), 'vercel-closure-fake-'))
for (const f of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) writeFileSync(join(fake, f), 'x')
const decide = async ({ list = ok([{ path: fake }]), frozen = ok(''), control = ok(found()), prod = ok([]) }) => {
  const calls = []
  const run = async (args, cwd) => {
    calls.push({ args, cwd, staged: existsSync(join(cwd, 'pnpm-lock.yaml')) })
    return args[0] === 'ls' ? list : args[0] === 'install' ? frozen : args.includes('--prod') ? prod : control
  }
  return { errors: await check(run, fake), calls }
}

test('passes when only the positive control finds vercel, querying a staged copy that is removed afterwards', async () => {
  const { errors, calls } = await decide({})
  assert.deepEqual(errors, [])
  assert.deepEqual(calls.map((c) => c.args.find((a) => ['ls', 'install', 'why'].includes(a))), ['ls', 'install', 'why', 'why'])
  const [, install, control, prod] = calls
  assert.equal(calls[0].cwd, fake)
  for (const c of [install, control, prod]) { assert.notEqual(c.cwd, fake); assert.ok(c.staged); assert.equal(existsSync(c.cwd), false) }
  assert.ok(prod.args.includes('--prod') && !control.args.includes('--prod'))
})
test('both why queries force the wanted lockfile before the subcommand', () => {
  for (const prod of [true, false]) assert.deepEqual(whyArgs(prod).slice(0, 2), ['--config.lockfile-only=true', 'why'])
})
test('reports each path when the production query finds vercel', async () => {
  const { errors } = await decide({ prod: ok(found('dependencies', ['mid', 'a'])) })
  assert.deepEqual(errors, ['vercel is in the production closure: root (dependencies) > a > mid > vercel'])
})
test('ignores entries that are not named vercel', async () => {
  const { errors } = await decide({ prod: ok([{ name: 'vercel-helper', dependents: [{ name: 'root', depField: 'dependencies' }] }]) })
  assert.deepEqual(errors, [])
})
test('fails when the positive control finds nothing, and says what to do', async () => {
  const { errors, calls } = await decide({ control: ok([]) })
  assert.match(errors[0], /positive control failed.*finds no vercel.*update or retire this check in the same pull request/)
  assert.equal(calls.length, 3)
})
test('fails with pnpm\'s error code and stderr when the lockfile is out of date or unreadable', async () => {
  const stderr = 'ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile"\nline 2\n'
  const { errors, calls } = await decide({ frozen: { code: 1, failure: 'exit', stdout: '', stderr } })
  assert.match(errors[0], /not up to date.*exited with code 1 \(ERR_PNPM_OUTDATED_LOCKFILE\): ERR_PNPM_OUTDATED_LOCKFILE {2}Cannot install.*\| line 2/)
  assert.equal(calls.length, 2)
})
test('fails when the project list cannot be read', async () => {
  assert.match((await decide({ list: { code: 1, failure: 'exit', stdout: '', stderr: 'boom' } })).errors[0], /could not list the workspace projects.*code 1.*boom/)
  assert.match((await decide({ list: ok('nope') })).errors[0], /not JSON/)
})
test('fails without leaving a staged directory when a project lies outside the repository', async () => {
  const staged = () => readdirSync(tmpdir()).filter((d) => /^vercel-closure-[A-Za-z0-9]{6}$/.test(d)).length
  const before = staged()
  const { errors } = await decide({ list: ok([{ path: dirname(fake) }]) })
  assert.match(errors[0], /outside the repository/)
  assert.equal(staged(), before)
})
test('fails on non-zero exit, empty or unparseable output from either query', async () => {
  for (const bad of [{ code: 1, stdout: '[]' }, ok(''), ok('not json'), ok('{"a":1}')]) {
    assert.match((await decide({ control: bad })).errors[0], /positive control failed/)
    assert.match((await decide({ prod: bad })).errors[0], /production query failed/)
  }
})
test('failure messages tell not found, timeout and exit code apart and cap stderr', () => {
  assert.match(describeFailure({ code: 1, failure: 'not-found', stdout: '', stderr: '' }), /^pnpm was not found on PATH$/)
  assert.match(describeFailure({ code: 1, failure: 'timeout', stdout: '', stderr: '' }), /^pnpm timed out after 120 s$/)
  assert.match(describeFailure({ code: 7, failure: 'exit', stdout: '{"error":{"code":"ERR_PNPM_BROKEN_LOCKFILE"}}', stderr: '' }), /^pnpm exited with code 7 \(ERR_PNPM_BROKEN_LOCKFILE\)$/)
  const long = describeFailure({ code: 1, failure: 'exit', stdout: '', stderr: `${'x'.repeat(500)}\n1\n2\n3\n4\n5\n6\n` })
  assert.ok(long.length < 400 && !long.includes('6'))
})
test('vercelPaths rejects untrusted output', () => {
  assert.throws(() => vercelPaths({ code: 2, failure: 'exit', stdout: '[]' }), /code 2/)
  assert.throws(() => vercelPaths(ok('')), /not JSON/)
  assert.throws(() => vercelPaths(ok('{}')), /not a list/)
})

// Real pnpm against scratch workspaces. `file:` packages resolve offline.
const root = mkdtempSync(join(tmpdir(), 'vercel-closure-test-'))
after(() => { rmSync(root, { recursive: true, force: true }); rmSync(fake, { recursive: true, force: true }) })
const packageManager = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).packageManager
const json = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(value)) }
const STORE = ['--store-dir', join(root, 'store')]
let n = 0
async function scratch({ root: rootPkg, a = {}, extraFake = {}, lockfile = true }) {
  const dir = join(root, `w${n++}`)
  mkdirSync(dir)
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  json(join(dir, 'package.json'), { name: 'root', version: '1.0.0', private: true, packageManager, ...rootPkg })
  json(join(dir, 'packages/a/package.json'), { name: 'a', version: '1.0.0', ...a })
  json(join(dir, 'fake/vercel/package.json'), { name: 'vercel', version: '1.0.0' })
  json(join(dir, 'fake/mid/package.json'), { name: 'mid', version: '1.0.0', dependencies: { vercel: 'file:../vercel' } })
  for (const [name, pkg] of Object.entries(extraFake)) json(join(dir, `fake/${name}/package.json`), pkg)
  if (lockfile) assert.equal((await runPnpm(['install', '--lockfile-only', '--offline', '--ignore-scripts'], dir)).code, 0)
  return dir
}
const pnpm = async (dir, ...args) => assert.equal((await runPnpm([...args, ...STORE], dir)).code, 0, args.join(' '))
const rootPackage = (extra) => ({ name: 'root', version: '1.0.0', private: true, packageManager, ...extra })
const V = 'file:./fake/vercel', VA = 'file:../../fake/vercel'
const verdict = (dir) => check(runPnpm, dir)

// Each test waits on several pnpm processes and owns its workspace, so they overlap.
// Four at a time: the CI runner has 4 vCPUs.
describe('real pnpm', { concurrency: 4 }, () => {
  test('real pnpm: dev dependency only passes', async () => {
    assert.deepEqual(await verdict(await scratch({ root: { devDependencies: { vercel: V } } })), [])
  })
  test('real pnpm: direct production dependency of the root fails', async () => {
    const errors = await verdict(await scratch({ root: { dependencies: { vercel: V } } }))
    assert.deepEqual(errors, ['vercel is in the production closure: root (dependencies) > vercel'])
  })
  test('real pnpm: production dependency of a second workspace package fails', async () => {
    const errors = await verdict(await scratch({ root: { devDependencies: { vercel: V } }, a: { dependencies: { vercel: VA } } }))
    assert.deepEqual(errors, ['vercel is in the production closure: a (dependencies) > vercel'])
  })
  test('real pnpm: transitive production dependency fails', async () => {
    const errors = await verdict(await scratch({ root: { devDependencies: { vercel: V } }, a: { dependencies: { mid: 'file:../../fake/mid' } } }))
    assert.deepEqual(errors, ['vercel is in the production closure: a (dependencies) > mid > vercel'])
  })
  test('real pnpm: optional dependency fails', async () => {
    const errors = await verdict(await scratch({ root: { devDependencies: { vercel: V } }, a: { optionalDependencies: { vercel: VA } } }))
    assert.deepEqual(errors, ['vercel is in the production closure: a (optionalDependencies) > vercel'])
  })
  test('real pnpm: names that only contain vercel pass', async () => {
    const extraFake = { 'vercel-helper': { name: 'vercel-helper', version: '1.0.0' }, analytics: { name: '@vercel/analytics', version: '1.0.0' }, edge: { name: '@sentry/vercel-edge', version: '1.0.0' } }
    const dependencies = { 'vercel-helper': 'file:./fake/vercel-helper', '@vercel/analytics': 'file:./fake/analytics', '@sentry/vercel-edge': 'file:./fake/edge' }
    assert.deepEqual(await verdict(await scratch({ root: { dependencies, devDependencies: { vercel: V } }, extraFake })), [])
  })
  test('real pnpm: a lockfile older than the manifests fails', async () => {
    const dir = await scratch({ root: { devDependencies: { vercel: V } } })
    json(join(dir, 'package.json'), rootPackage({ dependencies: { vercel: V } }))
    assert.match((await verdict(dir))[0], /not up to date.*ERR_PNPM_OUTDATED_LOCKFILE/)
  })
  test('real pnpm: a missing lockfile fails', async () => {
    assert.match((await verdict(await scratch({ root: { devDependencies: { vercel: V } }, lockfile: false })))[0], /not up to date|could not read/)
  })
  test('real pnpm: a workspace without vercel fails the positive control', async () => {
    assert.match((await verdict(await scratch({ root: {} })))[0], /positive control failed/)
  })

  // A stale node_modules must not decide the answer: `pnpm why` prefers node_modules/.pnpm/lock.yaml.
  test('real pnpm: vercel moved to dependencies after an install is still found', async () => {
    const dir = await scratch({ root: { devDependencies: { vercel: V } } })
    await pnpm(dir, 'install', '--offline', '--ignore-scripts')
    json(join(dir, 'package.json'), rootPackage({ dependencies: { vercel: V } }))
    await pnpm(dir, 'install', '--lockfile-only', '--offline', '--ignore-scripts')
    assert.deepEqual(await verdict(dir), ['vercel is in the production closure: root (dependencies) > vercel'])
    // The guard on its own: against the stale installed tree the query must still read pnpm-lock.yaml.
    assert.deepEqual(vercelPaths(await runPnpm(whyArgs(true), dir)), ['root (dependencies) > vercel'])
  })
  test('real pnpm: a --prod install of a dev-only tree still passes', async () => {
    const dir = await scratch({ root: { devDependencies: { vercel: V } } })
    await pnpm(dir, 'install', '--prod', '--offline', '--ignore-scripts')
    assert.deepEqual(await verdict(dir), [])
    assert.deepEqual(vercelPaths(await runPnpm(whyArgs(false), dir)), ['root (devDependencies) > vercel'])
  })

  // The check must not write to the repository it inspects.
  const fingerprint = (file) => `${readFileSync(file).toString('base64')}@${statSync(file).mtimeMs}`
  test('real pnpm: pnpm-lock.yaml bytes and mtime are unchanged, even with a trailing comment', async () => {
    const dir = await scratch({ root: { devDependencies: { vercel: V } } })
    const lock = join(dir, 'pnpm-lock.yaml')
    appendFileSync(lock, '# harmless trailing comment\n')
    const past = new Date(Date.now() - 3_600_000)
    utimesSync(lock, past, past)
    const before = fingerprint(lock)
    assert.deepEqual(await verdict(dir), [])
    assert.equal(fingerprint(lock), before)
    assert.equal(existsSync(join(dir, 'node_modules')), false)
  })
  test('real repo: passes without touching pnpm-lock.yaml, and the control still finds vercel as a dev dependency', async () => {
    const lock = fileURLToPath(new URL('../pnpm-lock.yaml', import.meta.url))
    const before = fingerprint(lock)
    assert.deepEqual(await check(), [])
    assert.equal(fingerprint(lock), before)
    const control = vercelPaths(await runPnpm(whyArgs(false)))
    assert.ok(control.some((p) => p.endsWith('(devDependencies) > vercel')), control.join('\n'))
  })
})
