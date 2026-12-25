import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { App, AppError, deploymentProblem, fingerprint, isRunning, parseArgs, run, settingsKey, start, startedAt, stop, waitUntil } from './app.mjs'

// A checkout whose Convex, Next.js and seed are small scripts that append what they did to `calls`.
const FILES = {
  'package.json': '{}', 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '', '.gitignore': 'node_modules\n.local-app\n.env.local\n.next\n_bm\ncalls\npages\nfail-*\n',
  'convex/schema.ts': '1', 'nextjs/package.json': '{}', 'nextjs/page.tsx': '1', 'nextjs/e2e/home.spec.ts': '1', 'nextjs/next-env.d.ts': 'committed\n',
  'node_modules/dotenv/index.js': `exports.parse = (text) => Object.fromEntries(String(text).split('\\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)))`,
  'node_modules/convex/package.json': '{"name":"convex","bin":{"convex":"cli.js"}}',
  'node_modules/convex/cli.js': `
    const fs = require('fs'); const [command] = process.argv.slice(2)
    fs.appendFileSync('calls', 'convex ' + command + '\\n')
    if (command === 'env') process.exit(0)
    if (fs.existsSync('fail-convex')) { console.log('schema is wrong'); process.exit(3) }
    fs.writeFileSync('.env.local', 'CONVEX_DEPLOYMENT=anonymous:x\\nVITE_CONVEX_URL=http://c\\nVITE_CONVEX_SITE_URL=http://s\\n')
    require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    console.log('Convex functions ready!'); setInterval(() => {}, 1000)`,
  'nextjs/node_modules/next/package.json': '{"name":"next"}',
  'nextjs/node_modules/next/dist/bin/next': `
    const fs = require('fs'); const [command, , , , port] = process.argv.slice(2)
    fs.appendFileSync('../calls', 'next ' + command + '\\n')
    const scripts = (names) => { fs.rmSync('public/_bm', { recursive: true, force: true }); fs.mkdirSync('public/_bm', { recursive: true }); for (const name of names) fs.writeFileSync('public/_bm/' + name, name) }
    if (command === 'dev') scripts(['man.js'])
    if (command === 'build') {
      if (fs.existsSync('../fail-build')) { console.log('type error in page.tsx'); process.exit(1) }
      fs.mkdirSync('.next', { recursive: true }); fs.writeFileSync('.next/BUILD_ID', String(Math.random())); scripts(['man.0123456789abcdef.js']); fs.writeFileSync('next-env.d.ts', 'rewritten\\n'); process.exit(0)
    }
    require('http').createServer((req, res) => res.end(JSON.stringify({ pageCount: fs.existsSync('../pages') ? 15 : 0 }))).listen(port, '127.0.0.1')`,
  'scripts/seed-convex-e2e.mjs': `import fs from 'node:fs'; fs.appendFileSync('calls', 'seed\\n'); fs.writeFileSync('pages', '')`,
}

const freePort = () => new Promise((resolve) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) }) })

async function checkout(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bm-app-')))
  for (const [file, text] of Object.entries(FILES)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text) }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, encoding: 'utf8' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x')
  const options = { dev: false, rebuild: false, reseed: false, port: await freePort() }
  const app = () => new App(root)
  t.after(async () => { await app().locked(() => app().down()); rmSync(root, { recursive: true, force: true }) })
  return {
    root, git, options,
    up: (change) => { const a = app(); return a.locked(() => a.up({ ...options, ...change })) },
    down: () => { const a = app(); return a.locked(() => a.down()) },
    status: () => app().status(), state: () => app().state,
    // The steps since the last call. Seeding and building overlap, so order is not compared.
    calls: () => { const file = join(root, 'calls'); const text = existsSync(file) ? readFileSync(file, 'utf8') : ''; rmSync(file, { force: true }); return text.split('\n').filter(Boolean).sort() },
  }
}

const SETUP = ['convex dev', 'convex env', 'convex env', 'seed']

test('up starts everything, a second up does nothing, and down leaves nothing running', async (t) => {
  const c = await checkout(t)
  const first = await c.up()
  assert.equal(first.pages, 15)
  assert.deepEqual(c.calls(), [...SETUP, 'next build', 'next start'].sort())
  const { convex, next } = c.state()
  assert.deepEqual((await c.up()).took, {})
  assert.deepEqual(c.calls(), [])
  assert.deepEqual([c.state().convex, c.state().next], [convex, next], 'the same servers keep running')
  await c.down()
  for (const server of [convex, next]) assert.throws(() => process.kill(-server.pid, 0), { code: 'ESRCH' }, 'children are stopped too')
  assert.deepEqual(c.status(), { url: null, mode: 'production', convex: false, next: false })
  assert.equal(c.git('status', '--porcelain'), '', "Next's rewrite of next-env.d.ts is undone")
})

test('only the steps whose inputs changed run again', async (t) => {
  const c = await checkout(t)
  await c.up(); c.calls()
  appendFileSync(join(c.root, 'nextjs/e2e/home.spec.ts'), '2')
  await c.up()
  assert.deepEqual(c.calls(), [], 'a spec edit needs no build')
  writeFileSync(join(c.root, 'nextjs/new.tsx'), '1')
  await c.up()
  assert.deepEqual(c.calls(), ['next build', 'next start'], 'an untracked source file does')
  appendFileSync(join(c.root, 'convex/schema.ts'), '2')
  await c.up()
  assert.deepEqual(c.calls(), ['convex dev', 'next build', 'next start'])
  writeFileSync(join(c.root, 'nextjs/.next/BUILD_ID'), 'someone else built this')
  await c.up()
  assert.deepEqual(c.calls(), ['next build', 'next start'], 'a build made outside app:up is not trusted')
  rmSync(join(c.root, 'pages'))
  await c.up()
  assert.deepEqual(c.calls(), ['convex env', 'convex env', 'next start', 'seed'], 'lost data is seeded again, and Next.js drops what it cached')
})

test('a deleted file changes the fingerprint and is not an error', async (t) => {
  const c = await checkout(t)
  const seen = [fingerprint(c.root, ['nextjs'])]
  writeFileSync(join(c.root, 'nextjs/page.tsx'), '')
  seen.push(fingerprint(c.root, ['nextjs']))
  rmSync(join(c.root, 'nextjs/page.tsx')) // Git still lists it, so reading it fails.
  seen.push(fingerprint(c.root, ['nextjs']))
  assert.equal(new Set(seen).size, 3)
})

test('production is rebuilt after next dev replaced its man page scripts', async (t) => {
  const c = await checkout(t)
  await c.up(); c.calls()
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), ['next dev'])
  await c.up()
  assert.deepEqual(c.calls(), ['next build', 'next start'])
  assert.ok(existsSync(join(c.root, 'nextjs/public/_bm/man.0123456789abcdef.js')))
})

test('a changed setting reaches the server and the seed', async (t) => {
  const c = await checkout(t)
  const set = (name, value) => { process.env[name] = value; t.after(() => { delete process.env[name] }) }
  await c.up({ dev: true }); c.calls()
  set('BM_I18N_PREVIEW', 'ro')
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), ['next dev'])
  set('BETTERMAN_E2E_UNSCORED', '1')
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), ['convex env', 'convex env', 'next dev', 'seed'])
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), [])
  assert.equal(settingsKey({ BM_A: '1', TERM: 'x' }), settingsKey({ TERM: 'y', BM_A: '1' }), 'unrelated variables do not count')
})

test('a crash fails at once with the reason, and the next up recovers', async (t) => {
  const c = await checkout(t)
  writeFileSync(join(c.root, 'fail-convex'), '')
  const from = Date.now()
  await assert.rejects(c.up(), (error) => error instanceof AppError && /Convex exited \(3\)[\s\S]*schema is wrong/.test(error.message))
  assert.ok(Date.now() - from < 10_000, 'it does not wait for the deadline')
  rmSync(join(c.root, 'fail-convex'))
  writeFileSync(join(c.root, 'fail-build'), '')
  await assert.rejects(c.up(), /next build failed \(1\)[\s\S]*type error in page\.tsx/)
  assert.equal(c.status().convex, true, 'Convex stays up for the retry')
  rmSync(join(c.root, 'fail-build')); c.calls()
  await c.up()
  assert.deepEqual(c.calls(), ['next build', 'next start'])
})

test('a port held by another program is reported, not taken', async (t) => {
  const c = await checkout(t)
  const other = createServer((req, res) => res.end('mine')).listen(c.options.port, '127.0.0.1')
  await new Promise((resolve) => other.once('listening', resolve))
  t.after(() => other.close())
  await assert.rejects(c.up(), /port \d+ is in use by something app:up did not start/)
  assert.deepEqual(c.calls(), [])
  assert.equal(await (await fetch(`http://127.0.0.1:${c.options.port}`)).text(), 'mine')
})

test('commands in one checkout never overlap, and a killed one leaves no lock behind', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bm-app-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  await new App(root).locked(() => assert.rejects(new App(root).locked(() => {}), /another app:up or app:down/))
  const command = (body) => spawn(process.execPath, ['--input-type=module', '-e', `import { appendFileSync } from 'node:fs'
    import { App } from ${JSON.stringify(new URL('./app.mjs', import.meta.url).href)}
    const log = (line) => appendFileSync(${JSON.stringify(join(root, 'log'))}, line + '\\n'); const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    ${body}`], { stdio: ['ignore', 'pipe', 'ignore'] })
  const killed = command(`await new App(${JSON.stringify(root)}).locked(async () => { console.log('held'); await sleep(60_000) })`)
  await once(killed.stdout, 'data')
  await assert.rejects(new App(root).locked(() => {}), /another app:up or app:down/)
  killed.kill('SIGKILL'); await once(killed, 'exit')
  // Several start together right after the crash, which is when a stale lock file would be contested.
  const racing = Array.from({ length: 6 }, () => command(`
    for (let i = 0; i < 40; i++) { try { await new App(${JSON.stringify(root)}).locked(async () => { log('in'); await sleep(20); log('out') }); break } catch (error) { if (!/another app/.test(error.message)) throw error; await sleep(15) } }`))
  assert.deepEqual((await Promise.all(racing.map((child) => once(child, 'exit')))).map(([code]) => code), [0, 0, 0, 0, 0, 0])
  const lines = readFileSync(join(root, 'log'), 'utf8').trim().split('\n')
  assert.ok(lines.length >= 2)
  assert.ok(lines.every((line, i) => line === (i % 2 ? 'out' : 'in')), lines.join(' '))
})

test('stop never signals a pid that now belongs to another process', async (t) => {
  const log = join(mkdtempSync(join(tmpdir(), 'bm-app-stop-')), 'log')
  const { server } = start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { log })
  t.after(() => stop(server))
  assert.equal(await stop({ ...server, startedAt: 'Thu Jan  1 00:00:00 1970' }), false)
  assert.equal(isRunning(server), true)
  assert.equal(await stop(server), true)
  assert.equal(startedAt(server.pid), null)
})

test('waits and commands end at their deadline and show the log', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'bm-app-wait-')), 'log')
  const hang = ['-e', 'console.log("still compiling"); setInterval(() => {}, 1000)']
  const started = start(process.execPath, hang, { log })
  await assert.rejects(waitUntil('Next.js', started, () => false, 700), /Next\.js was not ready after 0\.7 s[\s\S]*still compiling/)
  await stop(started.server)
  await assert.rejects(run('next build', process.execPath, hang, { log }, 700), /did not finish in 0\.7 s[\s\S]*still compiling/)
  await assert.rejects(run('seeding', '/nonexistent/binary', [], { log }, 700), /seeding failed \(not started\)/)
})

test('only the anonymous local loop is accepted, with the shell winning over the files', () => {
  assert.equal(deploymentProblem([{}, {}, {}]), null)
  for (const name of ['anonymous:a', 'local:b']) assert.equal(deploymentProblem([{}, { CONVEX_DEPLOYMENT: name }]), null)
  for (const source of [{ CONVEX_DEPLOYMENT: 'prod:x' }, { CONVEX_DEPLOYMENT: 'dev:x' }, { CONVEX_DEPLOY_KEY: 'k' }, { CONVEX_DEPLOYMENT_TOKEN: 't' }, { CONVEX_SELF_HOSTED_URL: 'u' }]) {
    assert.match(deploymentProblem([source, { CONVEX_DEPLOYMENT: 'anonymous:a' }]), /cloud or self-hosted/)
    assert.match(deploymentProblem([{}, {}, source]), /cloud or self-hosted/)
  }
})

test('arguments are checked', () => {
  assert.deepEqual(parseArgs(['up', '--dev', '--port', '3100']), { command: 'up', dev: true, rebuild: false, reseed: false, port: 3100 })
  for (const argv of [[], ['start'], ['up', '--port'], ['up', '--port', '0'], ['up', '--port', '70000'], ['down', '--dev'], ['up', '--prot', '1']]) assert.throws(() => parseArgs(argv), AppError)
})
