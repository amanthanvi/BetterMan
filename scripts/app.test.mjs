import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { App, AppError, CONVEX_INPUTS, deploymentProblem, fingerprint, finish, isRunning, parseArgs, settingsKey, start, startedAt, stop, waitUntil } from './app.mjs'

// A checkout whose Convex, Next.js and seed are small scripts that append what they did to `calls`.
const FILES = {
  'package.json': '{}', 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '', '.gitignore': 'node_modules\n.local-app\n.env.local\n.next\n_bm\ncalls\npages\nfail-*\nslow-*\nbuild-pid\nbackend-pid\nhelper-pid\n.convex\nconvex-env*\nmoved-from\nnext-env\n',
  'convex/schema.ts': '1', 'nextjs/lib/i18n/locales.ts': '1', 'nextjs/package.json': '{}', 'nextjs/page.tsx': '1', 'nextjs/e2e/home.spec.ts': '1', 'nextjs/next-env.d.ts': 'committed\n',
  'node_modules/dotenv/index.js': `exports.parse = (text) => Object.fromEntries(String(text).split('\\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)))`,
  'node_modules/convex/package.json': '{"name":"convex","bin":{"convex":"cli.js"}}',
  'node_modules/convex/cli.js': `
    const fs = require('fs'); const [command] = process.argv.slice(2)
    fs.appendFileSync('calls', 'convex ' + command + '\\n')
    if (command === 'env') { // Like Convex, it refuses a change that overlaps another.
      try { fs.mkdirSync('convex-env-busy') } catch { console.log('503 OptimisticConcurrencyControlFailure'); process.exit(1) }
      setTimeout(() => { fs.appendFileSync('convex-env', process.argv.slice(4).join('=') + '\\n'); fs.rmdirSync('convex-env-busy'); process.exit(0) }, 100)
      return
    }
    if (fs.existsSync('fail-race')) { fs.rmSync('fail-race'); console.log('✖ BadAdminKey: The provided admin key was invalid for this instance'); process.exit(1) }
    if (fs.existsSync('fail-push')) { console.log(fs.readFileSync('fail-push', 'utf8') + ' failed\\nconvex/packages.ts:1 is wrong'); setInterval(() => {}, 1000); return }
    if (fs.existsSync('fail-convex')) { console.log('schema is wrong'); process.exit(3) }
    const backend = require('child_process').spawn(process.execPath, ['-e', "require('http').createServer((q, r) => r.end()).listen(0, '127.0.0.1', function () { console.log(this.address().port) })"], { stdio: ['ignore', 'pipe', 'ignore'] })
    fs.writeFileSync('backend-pid', String(backend.pid))
    backend.stdout.once('data', (port) => {
      const saved = '.convex/local/default/config.json'
      fs.mkdirSync('.convex/local/default', { recursive: true })
      const config = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved)) : { adminKey: 'new' }
      fs.writeFileSync('moved-from', JSON.stringify(config.ports ?? null))
      fs.writeFileSync(saved, JSON.stringify({ ...config, ports: { cloud: +port, site: 1 } }))
      if (!fs.existsSync('.env.local')) fs.writeFileSync('.env.local', 'CONVEX_DEPLOYMENT=anonymous:x\\n')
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
    if (command === 'build' && fs.existsSync('../slow-build')) { fs.writeFileSync('next-env.d.ts', 'half done\\n'); fs.writeFileSync('../build-pid', String(process.pid)); setInterval(() => {}, 1000); return }
    if (command === 'build') {
      if (fs.existsSync('../fail-build')) { console.log('type error in page.tsx'); process.exit(1) }
      fs.mkdirSync('.next', { recursive: true }); fs.writeFileSync('.next/BUILD_ID', String(Math.random())); scripts(['man.0123456789abcdef.js']); fs.writeFileSync('next-env.d.ts', 'rewritten\\n'); process.exit(0)
    }
    fs.writeFileSync('../next-env', process.env.CONVEX_URL + ' ' + process.env.NEXT_PUBLIC_CONVEX_URL)
    const key = () => fs.readFileSync('../convex-env', 'utf8').trim().split('\\n').filter((line) => line.startsWith('RATE_LIMIT_TAG_KEY=')).at(-1).split('=')[1]
    const slow = (req) => req.url.includes('info') && fs.existsSync('../slow-info') ? 1500 : 0
    require('http').createServer((req, res) => setTimeout(() => { if (req.url.includes('search') && key() !== process.env.RATE_LIMIT_TAG_KEY) res.statusCode = 429; res.end(JSON.stringify({ pageCount: fs.existsSync('../pages') ? 15 : 0 })) }, slow(req))).listen(port, '127.0.0.1', () => console.log('Ready in 1ms'))`,
  'scripts/seed-convex-e2e.mjs': `import fs from 'node:fs'; fs.appendFileSync('calls', 'seed\\n'); fs.writeFileSync('pages', process.env.CONVEX_HTTP_URL)`,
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

const CONVEX = ['convex dev'], SEED = ['convex env', 'convex env', 'seed']
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (what, done) => { for (let i = 0; i < 200; i++) { if (await done()) return; await sleep(50) } assert.fail(`timed out: ${what}`) }
const text = async (stream) => { let all = ''; for await (const part of stream) all += part; return all }

// Each has its own checkout and mostly waits on processes. Four at a time: the CI runner has 4 vCPUs.
describe('app', { concurrency: 4 }, () => {
  test('up starts everything, a second up does nothing, and down leaves nothing running', async (t) => {
    const c = await checkout(t)
    const first = await c.up()
    assert.equal(first.pages, 15)
    assert.deepEqual(c.calls(), [...CONVEX, ...SEED, 'next build', 'next start'].sort())
    const { convex, next } = c.state()
    assert.deepEqual((await c.up()).took, {})
    assert.deepEqual(c.calls(), [])
    assert.deepEqual([c.state().convex, c.state().next], [convex, next], 'the same servers keep running')
    await c.down()
    // This process is their parent here, so an ended server answers signals until Node.js collects it.
    for (const server of [convex, next]) await until('its children are stopped too', () => !alive(-server.pid))
    assert.deepEqual(await c.status(), { url: null, mode: 'production', convex: false, next: false })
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
    assert.deepEqual(c.calls(), [...CONVEX, ...SEED, 'next build', 'next start'].sort(), 'its functions store the seeded data')
    writeFileSync(join(c.root, 'nextjs/.next/BUILD_ID'), 'someone else built this')
    await c.up()
    assert.deepEqual(c.calls(), ['next build', 'next start'], 'a build made outside app:up is not trusted')
    rmSync(join(c.root, 'pages'))
    await c.up()
    assert.deepEqual(c.calls(), [...SEED, 'next start'].sort(), 'lost data is seeded again, and Next.js drops what it cached')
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
    assert.equal((await c.status()).convex, true, 'Convex stays up for the retry')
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
    const failing = start(process.execPath, ['-e', 'console.log("✖ failed\\n- Collecting errors"); setTimeout(() => console.log("line 7 is wrong"), 900); setInterval(() => {}, 1000)'], { log })
  await assert.rejects(waitUntil('Convex', failing, () => false, 20_000, { quiet: 300 }), /reported an error[\s\S]*line 7 is wrong/)
  await stop(failing.server)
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
    await c.down()
    await until('the build is stopped', () => !alive(killed.pid))
    assert.equal(c.git('status', '--porcelain', 'nextjs'), '', 'what the killed build had written is undone')
    await interruptedBuild('SIGKILL')
    rmSync(join(c.root, 'slow-build')); c.calls()
    await c.up()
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

  test('an error Convex only prints is reported long before the deadline', async (t) => {
    const c = await checkout(t)
    for (const mark of ['✖', '✘ [ERROR]']) { // Convex's own, and esbuild's for syntax and imports.
      writeFileSync(join(c.root, 'fail-push'), mark)
      const from = Date.now()
      await assert.rejects(c.up(), /Convex reported an error[\s\S]*convex\/packages\.ts:1 is wrong/)
      assert.ok(Date.now() - from < 20_000)
      assert.equal((await c.status()).convex, false)
    }
  })

  test('losing the Convex port to a checkout that started at the same moment is tried again', async (t) => {
    const c = await checkout(t)
    writeFileSync(join(c.root, 'fail-race'), '')
    assert.equal((await c.up()).pages, 15)
    assert.equal(c.calls().filter((call) => call === 'convex dev').length, 2)
  })

  test('a busy port does not cost the server that is running', async (t) => {
    const c = await checkout(t)
    await c.up()
    const other = createServer().listen(0, '127.0.0.1')
    await once(other, 'listening')
    t.after(() => other.close())
    await assert.rejects(c.up({ port: other.address().port }), /is in use/)
    assert.equal((await c.status()).next, true)
  })

  test('two checkouts racing for one port never share a server', async (t) => {
    const [a, b] = [await checkout(t), await checkout(t)]
    b.options.port = a.options.port
    const results = await Promise.allSettled([a.up(), b.up()])
    const winners = [a, b].filter((c, i) => results[i].status === 'fulfilled')
    assert.equal(winners.length, 1, results.map((x) => x.reason?.message ?? 'up').join('\n---\n'))
    assert.match(results.find((x) => x.status === 'rejected').reason.message, /port \d+ (is in use|was taken)|Next\.js exited/)
    assert.equal((await winners[0].status()).next, true)
    assert.equal((await (winners[0] === a ? b : a).status()).next, false)
  })

  test('addresses left in .env.local are never used', async (t) => {
    const c = await checkout(t)
    writeFileSync(join(c.root, '.env.local'), ['CONVEX_URL', 'NEXT_PUBLIC_CONVEX_URL', 'CONVEX_SITE_URL', 'VITE_CONVEX_URL', 'VITE_CONVEX_SITE_URL'].map((name) => `${name}=https://production.example`).join('\n'))
    await c.up()
    for (const file of ['pages', 'next-env']) assert.match(readFileSync(join(c.root, file), 'utf8'), /^http:\/\/127\.0\.0\.1:\d+( http:\/\/127\.0\.0\.1:\d+)?$/)
  })

  test('a key changed by hand is put back', async (t) => {
    const c = await checkout(t)
    await c.up(); c.calls()
    appendFileSync(join(c.root, 'convex-env'), 'RATE_LIMIT_TAG_KEY=dev\n')
    await c.up()
    assert.deepEqual(c.calls(), ['convex env', 'convex env'])
    await c.up()
    assert.deepEqual(c.calls(), [])
  })

  test('a copied checkout does not control the servers of the original', async (t) => {
    const [original, copy] = [await checkout(t), await checkout(t)]
    await original.up()
    mkdirSync(join(copy.root, '.local-app'))
    copyFileSync(join(original.root, '.local-app/state.json'), join(copy.root, '.local-app/state.json'))
    await copy.down()
    assert.deepEqual([(await original.status()).convex, (await original.status()).next], [true, true])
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
    // What Convex found when it started.
    const moved = JSON.parse(readFileSync(join(c.root, 'moved-from'), 'utf8'))
    assert.ok(moved.cloud > 0 && moved.cloud !== port && moved.site !== port + 1)
    const { adminKey, deploymentName } = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual([adminKey, deploymentName], ['ours', 'anonymous-agent'])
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
  assert.deepEqual(c.calls(), [...SEED, 'next dev'].sort())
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

test('children are stopped after their parent is gone, but only where they were started', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bm-app-orphan-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const orphan = async () => {
    const { child, server } = start(process.execPath, ['-e', "console.log(require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid); process.exit()"], { cwd: dir, log: join(dir, 'log') })
    if (child.exitCode === null) await once(child, 'exit')
    return { server, pid: +readFileSync(join(dir, 'log'), 'utf8') }
  }
  const { server, pid } = await orphan()
  // The same group number, recorded for a server of another folder: the number has been given out again.
  assert.equal(await stop({ ...server, cwd: join(dir, 'elsewhere') }), false)
  assert.equal(alive(pid), true)
  assert.equal(await stop(server), true)
  await until('the child is stopped', () => !alive(pid))
})

test('every file Convex imports from outside its folder restarts it', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const outside = readdirSync(join(root, 'convex')).filter((name) => /^[^.]+\.ts$/.test(name))
    .flatMap((name) => [...readFileSync(join(root, 'convex', name), 'utf8').matchAll(/from ["']\.\.\/([^"']+)["']/g)].map(([, path]) => `${path}.ts`))
  assert.deepEqual([...new Set(outside)].filter((path) => !CONVEX_INPUTS.includes(path)), [])
  assert.ok(outside.length > 0)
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
