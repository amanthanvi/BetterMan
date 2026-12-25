import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { App, AppError, deploymentProblem, fingerprint, finish, isRunning, parseArgs, settingsKey, start, startedAt, stop, waitUntil } from './app.mjs'

// A checkout whose Convex, Next.js and seed are small scripts that append what they did to `calls`.
const FILES = {
  'package.json': '{}', 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '', '.gitignore': 'node_modules\n.local-app\n.env.local\n.next\n_bm\ncalls\npages\nfail-*\nslow-*\nbuild-pid\nbackend-pid\nhelper-pid\n.convex\n',
  'convex/schema.ts': '1', 'nextjs/package.json': '{}', 'nextjs/page.tsx': '1', 'nextjs/e2e/home.spec.ts': '1', 'nextjs/next-env.d.ts': 'committed\n',
  'node_modules/dotenv/index.js': `exports.parse = (text) => Object.fromEntries(String(text).split('\\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)))`,
  'node_modules/convex/package.json': '{"name":"convex","bin":{"convex":"cli.js"}}',
  'node_modules/convex/cli.js': `
    const fs = require('fs'); const [command] = process.argv.slice(2)
    fs.appendFileSync('calls', 'convex ' + command + '\\n')
    if (command === 'env') process.exit(0)
    if (fs.existsSync('fail-convex')) { console.log('schema is wrong'); process.exit(3) }
    const backend = require('child_process').spawn(process.execPath, ['-e', "require('http').createServer((q, r) => r.end()).listen(0, '127.0.0.1', function () { console.log(this.address().port) })"], { stdio: ['ignore', 'pipe', 'ignore'] })
    fs.writeFileSync('backend-pid', String(backend.pid))
    backend.stdout.once('data', (port) => {
      fs.writeFileSync('.env.local', 'CONVEX_DEPLOYMENT=anonymous:x\\nVITE_CONVEX_URL=http://127.0.0.1:' + String(port).trim() + '\\nVITE_CONVEX_SITE_URL=http://s\\n')
      console.log('Convex functions ready!')
    })
    setInterval(() => {}, 1000)`,
  'nextjs/node_modules/next/package.json': '{"name":"next"}',
  'nextjs/node_modules/next/dist/bin/next': `
    const fs = require('fs'); const [command, , , , port] = process.argv.slice(2)
    fs.appendFileSync('../calls', 'next ' + command + '\\n')
    const scripts = (names) => { fs.rmSync('public/_bm', { recursive: true, force: true }); fs.mkdirSync('public/_bm', { recursive: true }); for (const name of names) fs.writeFileSync('public/_bm/' + name, name) }
    // As Next.js does: asked to stop, it leaves a detached process behind.
    if (command === 'dev') process.on('SIGTERM', () => { fs.writeFileSync('../helper-pid', String(require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: 'ignore' }).pid)); process.exit(143) })
    if (command === 'dev') { scripts(['man.js']); fs.writeFileSync('next-env.d.ts', 'rewritten by dev\\n') }
    if (command === 'build' && fs.existsSync('../slow-build')) { fs.writeFileSync('../build-pid', String(process.pid)); setInterval(() => {}, 1000); return }
    if (command === 'build') {
      if (fs.existsSync('../fail-build')) { console.log('type error in page.tsx'); process.exit(1) }
      fs.mkdirSync('.next', { recursive: true }); fs.writeFileSync('.next/BUILD_ID', String(Math.random())); scripts(['man.0123456789abcdef.js']); fs.writeFileSync('next-env.d.ts', 'rewritten\\n'); process.exit(0)
    }
    const slow = (req) => req.url.includes('info') && fs.existsSync('../slow-info') ? 1500 : 0
    require('http').createServer((req, res) => setTimeout(() => res.end(JSON.stringify({ pageCount: fs.existsSync('../pages') ? 15 : 0 })), slow(req))).listen(port, '127.0.0.1')`,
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
  t.after(async () => { const a = app(); await a.locked(() => a.down()); rmSync(root, { recursive: true, force: true }) })
  return {
    root, git, options,
    up: (change) => { const a = app(); return a.locked(() => a.up({ ...options, ...change })) },
    down: () => { const a = app(); return a.locked(() => a.down()) },
    status: () => app().status(), state: () => app().state,
    // The real command line, from a copy of the script inside the checkout.
    command: (...args) => {
      copyFileSync(fileURLToPath(new URL('./app.mjs', import.meta.url)), join(root, 'scripts/app.mjs'))
      return spawn(process.execPath, [join(root, 'scripts/app.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    },
    // The steps since the last call. Seeding and building overlap, so order is not compared.
    calls: () => { const file = join(root, 'calls'); const text = existsSync(file) ? readFileSync(file, 'utf8') : ''; rmSync(file, { force: true }); return text.split('\n').filter(Boolean).sort() },
  }
}

const CONVEX = ['convex dev', 'convex env', 'convex env']
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (what, done) => { for (let i = 0; i < 200; i++) { if (await done()) return; await sleep(50) } assert.fail(`timed out: ${what}`) }
const text = async (stream) => { let all = ''; for await (const part of stream) all += part; return all }

// Each has its own checkout and mostly waits on processes. Four at a time: the CI runner has 4 vCPUs.
describe('app', { concurrency: 4 }, () => {
  test('up starts everything, a second up does nothing, and down leaves nothing running', async (t) => {
    const c = await checkout(t)
    const first = await c.up()
    assert.equal(first.pages, 15)
    assert.deepEqual(c.calls(), [...CONVEX, 'next build', 'next start', 'seed'].sort())
    const { convex, next } = c.state()
    assert.deepEqual((await c.up()).took, {})
    assert.deepEqual(c.calls(), [])
    assert.deepEqual([c.state().convex, c.state().next], [convex, next], 'the same servers keep running')
    await c.down()
    // This process is their parent here, so an ended server answers signals until Node.js collects it.
    for (const server of [convex, next]) await until('its children are stopped too', () => !alive(-server.pid))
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
    assert.deepEqual(c.calls(), [...CONVEX, 'next build', 'next start'])
    writeFileSync(join(c.root, 'nextjs/.next/BUILD_ID'), 'someone else built this')
    await c.up()
    assert.deepEqual(c.calls(), ['next build', 'next start'], 'a build made outside app:up is not trusted')
    rmSync(join(c.root, 'pages'))
    await c.up()
    assert.deepEqual(c.calls(), ['next start', 'seed'], 'lost data is seeded again, and Next.js drops what it cached')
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

  test('waits and commands end at their deadline and show the log', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bm-app-wait-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const log = join(dir, 'log')
    const hang = () => start(process.execPath, ['-e', 'console.log("still compiling"); setInterval(() => {}, 1000)'], { log })
    const started = hang()
    await assert.rejects(waitUntil('Next.js', started, () => false, 700), /Next\.js was not ready after 0\.7 s[\s\S]*still compiling/)
    await stop(started.server)
    const slow = hang()
    await assert.rejects(finish('next build', slow, 700), /did not finish in 0\.7 s[\s\S]*still compiling/)
    assert.equal(isRunning(slow.server), false)
    await assert.rejects(finish('seeding', start('/nonexistent/binary', [], { log }), 700), /seeding failed \(not started\)/)
  })

  test('killing app:up never leaves a build behind for good', async (t) => {
    const c = await checkout(t)
    const interruptedBuild = async (signal) => {
      rmSync(join(c.root, 'build-pid'), { force: true })
      const child = c.command('up', '--port', String(c.options.port))
      const exit = once(child, 'exit'), errors = text(child.stderr)
      // Seeding overlaps the build. Let it end, so that only the build is interrupted.
      await until('only the build is left', () => existsSync(join(c.root, 'build-pid')) && readFileSync(join(c.root, 'build-pid'), 'utf8') && c.state().seedKey)
      const pid = +readFileSync(join(c.root, 'build-pid'), 'utf8')
      child.kill(signal)
      return { pid, code: (await exit)[0], errors: await errors }
    }
    writeFileSync(join(c.root, 'slow-build'), '')
    const asked = await interruptedBuild('SIGTERM')
    assert.equal(asked.code, 143)
    assert.match(asked.errors, /interrupted/)
    await until('the build stops with it', () => !alive(asked.pid))
    // Nothing can react to SIGKILL, so the next command has to clean up, and must not need the first one's word for it.
    const killed = await interruptedBuild('SIGKILL')
    assert.equal(alive(killed.pid), true)
    rmSync(join(c.root, 'slow-build')); c.calls()
    await c.up()
    assert.equal(alive(killed.pid), false)
    assert.deepEqual(c.calls(), ['next build', 'next start'], 'what the killed runs did finish is kept')
  })

  test('the command line works through a symlink and is refused inside pnpm heavy', async (t) => {
    const c = await checkout(t)
    c.command('status')
    const link = `${c.root}-link`
    symlinkSync(c.root, link); t.after(() => rmSync(link))
    const run = async (env, ...args) => {
      const child = spawn(process.execPath, [join(link, 'scripts/app.mjs'), ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
      const [out, errors, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'exit')])
      return { out, errors, code }
    }
    const status = await run({}, 'status')
    assert.deepEqual([JSON.parse(status.out).next, status.code], [false, 1])
    const heavy = await run({ BETTERMAN_HEAVY_ACTIVE: '1' }, 'up')
    assert.match(heavy.errors, /without `pnpm heavy`/)
    assert.equal(heavy.code, 1)
    assert.deepEqual(c.calls(), [])
  })

  test('a slow machine is not mistaken for lost data', async (t) => {
    const c = await checkout(t)
    await c.up(); c.calls()
    writeFileSync(join(c.root, 'slow-info'), '')
    await c.up()
    assert.deepEqual(c.calls(), [])
  })

  test('a dead Convex backend is replaced even while its command line runs', async (t) => {
    const c = await checkout(t)
    await c.up(); c.calls()
    process.kill(+readFileSync(join(c.root, 'backend-pid'), 'utf8'), 'SIGKILL')
    await c.up()
    assert.ok(c.calls().includes('convex dev'))
  })

  test('next dev is stopped without the process it would leave behind', async (t) => {
    const c = await checkout(t)
    const none = () => assert.equal(existsSync(join(c.root, 'helper-pid')), false)
    await c.up({ dev: true }); await c.up(); none()
    await c.up({ dev: true }); await c.down(); none()
  })

  test("another checkout's Convex is left alone and avoided, and this checkout's own is never doubled", async (t) => {
    const c = await checkout(t)
    const backend = createServer((req, res) => { res.statusCode = req.headers.authorization === 'Convex theirs' ? 200 : 401; res.end() }).listen(0, '127.0.0.1')
    await once(backend, 'listening')
    t.after(() => backend.close())
    const { port } = backend.address()
    const file = join(c.root, '.convex/local/default/config.json')
    const config = (adminKey) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ adminKey, ports: { cloud: port, site: port + 1 }, deploymentName: 'anonymous-agent' })) }
    config('theirs')
    await assert.rejects(c.up(), /already running on port \d+, but app:up did not start it/)
    assert.deepEqual(c.calls(), [])
    config('ours')
    await c.up()
    const moved = JSON.parse(readFileSync(file, 'utf8'))
    assert.notEqual(moved.ports.cloud, port)
    assert.deepEqual([moved.adminKey, moved.deploymentName], ['ours', 'anonymous-agent'])
    assert.ok(c.calls().includes('convex dev'))
    assert.equal(backend.listening, true)
  })

  test('files Git ignores still count when Next.js reads them', async (t) => {
    const c = await checkout(t)
    await c.up(); c.calls()
    writeFileSync(join(c.root, 'nextjs/.env.local'), 'A=1')
    await c.up()
    assert.deepEqual(c.calls(), ['next build', 'next start'])
    mkdirSync(join(c.root, 'node_modules/.pnpm'), { recursive: true })
    writeFileSync(join(c.root, 'node_modules/.pnpm/lock.yaml'), 'after pnpm install')
    await c.up()
    assert.deepEqual(c.calls(), [...CONVEX, 'next build', 'next start'])
  })

  test('cached Convex data is dropped when Next.js restarts', async (t) => {
    const c = await checkout(t)
    await c.up()
    const cache = join(c.root, 'nextjs/.next/cache/fetch-cache')
    mkdirSync(cache, { recursive: true })
    appendFileSync(join(c.root, 'convex/schema.ts'), '2')
    await c.up()
    assert.equal(existsSync(cache), false)
  })

  test("Next's rewrites of next-env.d.ts are undone after any mix of modes, and an edit is kept", async (t) => {
    const c = await checkout(t)
    await c.up(); await c.up({ dev: true }); await c.down()
    assert.equal(c.git('status', '--porcelain'), '')
    await c.up()
    writeFileSync(join(c.root, 'nextjs/next-env.d.ts'), 'mine')
    await c.down()
    assert.equal(readFileSync(join(c.root, 'nextjs/next-env.d.ts'), 'utf8'), 'mine')
  })
})

// These change process.env, or need no checkout.
test('a changed setting reaches the server and the seed', async (t) => {
  const c = await checkout(t)
  const set = (name, value) => { process.env[name] = value; t.after(() => { delete process.env[name] }) }
  await c.up({ dev: true }); c.calls()
  set('BM_I18N_PREVIEW', 'ro')
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), ['next dev'])
  set('BETTERMAN_E2E_UNSCORED', '1')
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), ['next dev', 'seed'])
  await c.up({ dev: true })
  assert.deepEqual(c.calls(), [])
  assert.equal(settingsKey({ BM_A: '1', TERM: 'x' }), settingsKey({ TERM: 'y', BM_A: '1' }), 'unrelated variables do not count')
})

test('stop never signals a pid that now belongs to another process', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-app-stop-'))
  const { server } = start(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { log: join(dir, 'log') })
  t.after(async () => { await stop(server); rmSync(dir, { recursive: true, force: true }) })
  const zone = process.env.TZ
  process.env.TZ = 'Asia/Tokyo'
  assert.equal(isRunning(server), true, 'another shell can have another time zone')
  if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone
  assert.equal(await stop({ ...server, startedAt: 'Thu Jan  1 00:00:00 1970' }), false)
  assert.equal(isRunning(server), true)
  assert.equal(await stop(server), true)
  assert.equal(startedAt(server.pid), null)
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
  assert.equal(parseArgs(['up', '--', '--dev']).dev, true)
  for (const argv of [[], ['start'], ['up', '--port'], ['up', '--port', '0'], ['up', '--port', '70000'], ['down', '--dev'], ['up', '--prot', '1']]) assert.throws(() => parseArgs(argv), AppError)
})
