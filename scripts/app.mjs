// Starts and stops this checkout's local app: Convex, seeded data and Next.js.
//
//   pnpm app:up [--dev] [--port N] [--rebuild] [--reseed]
//   pnpm app:status
//   pnpm app:down
//
// `app:up` returns once the app answers, or fails by a deadline and prints the
// end of the log that explains why. The servers keep running after it exits, so
// nothing has to hold a terminal open. Steps whose inputs have not changed are
// skipped, and a second `app:up` with nothing to do only checks health.
//
// By default Next.js runs the production build, which is what `pnpm next:e2e`
// expects. `--dev` runs `next dev` instead.
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { delimiter, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
// The values the CI `e2e` job uses. They only ever reach the local deployment.
const INGEST_SECRET = 'e2e-secret'
const RATE_LIMIT_KEY = 'e2e-rate-limit-key'
const LIMITS = { convex: 180_000, convexEnv: 30_000, seed: 120_000, build: 300_000, next: 60_000, stop: 10_000 }

export class AppError extends Error {}

/** Why this deployment must not be touched, or null for the anonymous local loop. */
export function deploymentProblem(sources) {
  const get = (name) => sources.find((source) => Object.hasOwn(source, name))?.[name] ?? ''
  const deployment = get('CONVEX_DEPLOYMENT')
  if (get('CONVEX_DEPLOY_KEY') || get('CONVEX_DEPLOYMENT_TOKEN') || get('CONVEX_SELF_HOSTED_URL')
    || (deployment && !/^(anonymous|local):/.test(deployment))) {
    return 'a cloud or self-hosted Convex deployment is configured; app:up only runs on the anonymous local loop'
  }
  return null
}

/** When this pid started, or null if it is gone. A reused pid has another start time. */
export function startedAt(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch { return null }
}

export const isRunning = (server) => Boolean(server?.pid && server.startedAt && startedAt(server.pid) === server.startedAt)

function groupExists(pid) {
  try { process.kill(-pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/** Stops a server this script started, with its children. Never signals a reused pid. */
export async function stop(server, limit = LIMITS.stop) {
  if (!server?.pid) return false
  const now = startedAt(server.pid)
  // The leader may be gone while its children live on; the group id cannot be reused until they exit.
  if (now ? now !== server.startedAt : !groupExists(server.pid)) return false
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(-server.pid, signal) } catch { return true }
    for (const end = Date.now() + limit; Date.now() < end;) {
      if (!groupExists(server.pid)) return true
      await sleep(50)
    }
  }
  throw new AppError(`process group ${server.pid} did not stop`)
}

export function tail(file, lines = 25) {
  try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n') } catch { return '' }
}

/** Starts a command in its own process group, writing to `log`, that outlives this process. */
export function start(command, args, { cwd = ROOT, env = process.env, log }) {
  const fd = openSync(log, 'w', 0o600)
  try {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] })
    child.on('error', () => {})
    child.unref()
    return { child, log, server: { pid: child.pid, startedAt: child.pid ? startedAt(child.pid) : null } }
  } finally { closeSync(fd) }
}

/** Resolves when `ready()` is true. Fails at once if the process exits first, or at the deadline. */
export async function waitUntil(what, { child, log }, ready, limit) {
  const failed = (why) => new AppError(`${what} ${why}. End of ${log}:\n${tail(log)}`)
  for (const end = Date.now() + limit; ;) {
    if (await ready()) return
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw failed(`exited (${child.exitCode ?? child.signalCode ?? 'not started'})`)
    if (Date.now() > end) throw failed(`was not ready after ${limit / 1000} s`)
    await sleep(100)
  }
}

/** Runs a command to completion, stopping its whole group at the deadline. */
export async function run(what, command, args, options, limit) {
  const { child, server, log } = start(command, args, options)
  const failed = (why) => new AppError(`${what} ${why}. End of ${log}:\n${tail(log)}`)
  for (const end = Date.now() + limit; child.pid && child.exitCode === null && child.signalCode === null;) {
    if (Date.now() > end) { await stop(server); throw failed(`did not finish in ${limit / 1000} s`) }
    await sleep(50)
  }
  if (child.exitCode !== 0) throw failed(`failed (${child.exitCode ?? child.signalCode ?? 'not started'})`)
}

/** The file's bytes, or null when there is no such file, which can become true at any time during an edit. */
function readIfFile(path) {
  try { return readFileSync(path) } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return null
    throw error
  }
}

/** Hash of the tracked and untracked files under `paths`, by name and content, plus `extra`. */
export function fingerprint(root, paths, extra = []) {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...paths], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const hash = createHash('sha256').update(JSON.stringify(extra))
  for (const file of [...new Set(files.split('\0'))].filter(Boolean).sort()) {
    const content = readIfFile(join(root, file))
    hash.update(`\0${file}\0`).update(content === null ? 'missing' : createHash('sha256').update(content).digest())
  }
  return hash.digest('hex')
}

/**
 * Hash of the settings the web app can read, so a change rebuilds or restarts it. Only the hash is
 * stored. The seed's own settings are left out; `seedKey` has them.
 */
export function settingsKey(env, ...extra) {
  const settings = Object.entries(env).filter(([name]) => /^(NEXT_|VERCEL|SENTRY|BM_|BETTERMAN_|CSP_|CONVEX_|PUBLIC_|RATE_LIMIT_|NODE_ENV$|NODE_OPTIONS$|CI$)/.test(name)
    && !/^BETTERMAN_(E2E_|DATASET_STAGE$)/.test(name))
  return createHash('sha256').update(JSON.stringify([process.version, extra, settings.sort()])).digest('hex')
}

const portBusy = (port) => new Promise((resolve) => {
  const socket = createConnection({ host: '127.0.0.1', port })
  const finish = (busy) => { socket.destroy(); resolve(busy) }
  socket.once('connect', () => finish(true)).once('error', () => finish(false)).setTimeout(1000, () => finish(true))
})

/** The page count the app reports, or 0 while it is not serving seeded data. */
async function servedPages(url) {
  try {
    const response = await fetch(`${url}/api/v1/info`, { signal: AbortSignal.timeout(5000) })
    return response.ok ? (await response.json()).pageCount ?? 0 : 0
  } catch { return 0 }
}

const answers = async (url) => {
  try { return (await fetch(`${url}/robots.txt`, { signal: AbortSignal.timeout(1000) })).ok } catch { return false }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!['up', 'down', 'status'].includes(command)) throw new AppError('Usage: app.mjs up [--dev] [--port N] [--rebuild] [--reseed] | down | status')
  const options = { command, dev: false, rebuild: false, reseed: false, port: 3000 }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (command === 'up' && ['--dev', '--rebuild', '--reseed'].includes(flag)) options[flag.slice(2)] = true
    else if (command === 'up' && flag === '--port' && /^\d+$/.test(rest[i + 1] ?? '') && +rest[i + 1] > 0 && +rest[i + 1] < 65536) options.port = +rest[++i]
    else throw new AppError(`Unknown or incomplete option: ${flag}`)
  }
  return options
}

export class App {
  constructor(root = ROOT) {
    this.root = root
    this.dir = join(root, '.local-app')
    this.stateFile = join(this.dir, 'state.json')
    this.load()
  }
  load() {
    try { this.state = JSON.parse(readFileSync(this.stateFile, 'utf8')) } catch { this.state = {} }
  }
  log(name) { return join(this.dir, `${name}.log`) }
  save(change) {
    Object.assign(this.state, change)
    writeFileSync(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
  }

  /**
   * One app:up or app:down at a time in a checkout. The lock is SQLite's on an empty database: the
   * system drops it when its holder exits for any reason, so there is no stale lock to recover.
   */
  async locked(work) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const lock = new DatabaseSync(join(this.dir, 'lock.sqlite'), { timeout: 0 })
    try {
      try { lock.exec('BEGIN EXCLUSIVE') } catch (error) {
        if (error.errcode !== 5) throw error // SQLITE_BUSY
        throw new AppError('another app:up or app:down is running in this checkout')
      }
      this.load() // The last holder may have changed it since this App was made.
      return await work()
    } finally { lock.close() }
  }

  async down() {
    for (const name of ['next', 'convex']) {
      if (await stop(this.state[name])) console.log(`stopped ${name}`)
      this.save({ [name]: null })
    }
    this.restoreNextEnv()
  }

  // Next rewrites this generated, tracked file. Undo that only when it was clean before.
  restoreNextEnv() {
    if (!this.state.nextEnv) return
    const file = join(this.root, 'nextjs/next-env.d.ts')
    if (readIfFile(file)?.toString() === this.state.nextEnv) execFileSync('git', ['checkout', '--', 'nextjs/next-env.d.ts'], { cwd: this.root })
    this.save({ nextEnv: null })
  }
  watchNextEnv(clean) {
    const file = join(this.root, 'nextjs/next-env.d.ts')
    if (clean && !this.nextEnvClean()) this.save({ nextEnv: readIfFile(file)?.toString() ?? null })
  }
  nextEnvClean() {
    return execFileSync('git', ['status', '--porcelain', '--', 'nextjs/next-env.d.ts'], { cwd: this.root, encoding: 'utf8' }) === ''
  }

  /**
   * Identifies what `next build` left behind, or null without a build. `next dev` keeps BUILD_ID but
   * replaces the man page scripts in public/_bm, so both count.
   */
  buildOutput() {
    const scripts = join(this.root, 'nextjs/public/_bm')
    try {
      const hash = createHash('sha256').update(readFileSync(join(this.root, 'nextjs/.next/BUILD_ID')))
      for (const name of readdirSync(scripts).sort()) hash.update(`\0${name}\0`).update(readFileSync(join(scripts, name)))
      return hash.digest('hex')
    } catch { return null }
  }

  status() {
    const { url, mode } = this.state
    return { url: isRunning(this.state.next) ? url : null, mode, convex: isRunning(this.state.convex), next: isRunning(this.state.next) }
  }

  async up({ dev, port, rebuild, reseed }) {
    const rootRequire = createRequire(join(this.root, 'package.json'))
    let convexManifest, nextBin
    try {
      convexManifest = rootRequire.resolve('convex/package.json')
      nextBin = createRequire(join(this.root, 'nextjs/package.json')).resolve('next/dist/bin/next')
    } catch { throw new AppError('dependencies are not installed; run `pnpm install --frozen-lockfile`') }
    const convexBin = join(dirname(convexManifest), JSON.parse(readFileSync(convexManifest, 'utf8')).bin.convex)
    const dotenv = createRequire(convexManifest)('dotenv')
    const envFile = (name) => { try { return dotenv.parse(readFileSync(join(this.root, name))) } catch { return {} } }
    const problem = deploymentProblem([process.env, envFile('.env.local'), envFile('.env')])
    if (problem) throw new AppError(problem)

    const took = {}
    const timed = async (name, work) => { const from = Date.now(); const result = await work(); took[name] = `${((Date.now() - from) / 1000).toFixed(1)} s`; return result }
    const url = `http://127.0.0.1:${port}`
    const mode = dev ? 'dev' : 'production'
    // Children use this Node.js, whatever `node` a login shell would find.
    const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, CONVEX_AGENT_MODE: 'anonymous', NEXT_TELEMETRY_DISABLED: '1' }

    if (!(this.state.url === url && this.state.mode === mode && isRunning(this.state.next))) {
      await stop(this.state.next)
      this.save({ next: null })
      if (await portBusy(port)) throw new AppError(`port ${port} is in use by something app:up did not start; stop it or pass --port`)
    }

    // A running `convex dev` pushes edits by itself, but only its own log says when. Restart it on a change instead.
    const convexKey = fingerprint(this.root, ['convex', 'package.json', 'pnpm-lock.yaml'], [process.version])
    if (!(isRunning(this.state.convex) && this.state.convexKey === convexKey)) {
      await timed('convex', async () => {
        await stop(this.state.convex)
        const started = start(process.execPath, [convexBin, 'dev', '--tail-logs', 'disable'], { cwd: this.root, env, log: this.log('convex') })
        this.save({ convex: started.server, convexKey: null })
        try {
          await waitUntil('Convex', started, () => tail(started.log, 1000).includes('Convex functions ready'), LIMITS.convex)
        } catch (error) { await stop(started.server); this.save({ convex: null }); throw error }
        this.save({ convexKey })
      })
    }

    const local = envFile('.env.local')
    const convexUrl = local.CONVEX_URL || local.VITE_CONVEX_URL
    const siteUrl = local.CONVEX_SITE_URL || local.VITE_CONVEX_SITE_URL
    if (!convexUrl || !siteUrl) throw new AppError('Convex did not write its URLs to .env.local')
    const appEnv = { ...env, ...local, CONVEX_URL: convexUrl, NEXT_PUBLIC_CONVEX_URL: convexUrl, PUBLIC_BASE_URL: url, CONVEX_INGEST_SECRET: INGEST_SECRET, RATE_LIMIT_TAG_KEY: RATE_LIMIT_KEY }

    const stopNext = async () => { await stop(this.state.next); this.save({ next: null }) }

    // Next.js keeps the settings it started with, the Convex URL included.
    const serverKey = settingsKey(appEnv, mode)
    if (this.state.serverKey !== serverKey) await stopNext()

    const seedKey = fingerprint(this.root, ['scripts/seed-convex-e2e.mjs'], [local.CONVEX_DEPLOYMENT, appEnv.BETTERMAN_E2E_UNSCORED === '1'])
    const seed = () => timed('seed', async () => {
      this.save({ seedKey: null })
      await Promise.all([['CONVEX_INGEST_SECRET', INGEST_SECRET], ['RATE_LIMIT_TAG_KEY', RATE_LIMIT_KEY]].map(([name, value]) =>
        run(`setting ${name}`, process.execPath, [convexBin, 'env', 'set', name, value], { cwd: this.root, env, log: this.log(`env-${name}`) }, LIMITS.convexEnv)))
      await run('seeding', process.execPath, ['scripts/seed-convex-e2e.mjs'], {
        cwd: this.root, log: this.log('seed'), env: { ...appEnv, CONVEX_HTTP_URL: siteUrl, BETTERMAN_E2E_SEED: '1', BETTERMAN_DATASET_STAGE: 'prod' },
      }, LIMITS.seed)
      // Pages of the old seed must not outlive it in Next's memory or on its disk.
      await stopNext()
      for (const cache of ['cache', 'dev/cache']) rmSync(join(this.root, 'nextjs/.next', cache, 'fetch-cache'), { recursive: true, force: true })
      this.save({ seedKey })
    })

    // Next.js reads nothing from Convex while it builds, so seeding can overlap it.
    const buildKey = fingerprint(this.root, ['nextjs', 'convex', 'scripts', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', ':!nextjs/e2e', ':!nextjs/next-env.d.ts', ':!scripts/app*'], [settingsKey(appEnv)])
    const output = this.buildOutput()
    const built = this.state.buildKey === buildKey && output !== null && output === this.state.buildOutput
    const clean = this.nextEnvClean()
    const build = () => timed('build', async () => {
      await stopNext()
      this.save({ buildKey: null })
      try {
        await run('next build', process.execPath, [nextBin, 'build'], { cwd: join(this.root, 'nextjs'), env: appEnv, log: this.log('build') }, LIMITS.build)
      } finally { this.watchNextEnv(clean) }
      this.save({ buildKey, buildOutput: this.buildOutput() })
    })
    const results = await Promise.allSettled([
      ...(reseed || this.state.seedKey !== seedKey ? [seed()] : []),
      ...(!dev && (rebuild || !built) ? [build()] : []),
    ])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason

    const serve = async () => {
      if (isRunning(this.state.next) && await answers(url)) return
      await stopNext()
      await timed('next', async () => {
        const started = start(process.execPath, [nextBin, dev ? 'dev' : 'start', '-H', '127.0.0.1', '-p', String(port)], { cwd: join(this.root, 'nextjs'), env: appEnv, log: this.log('next') })
        this.save({ next: started.server, url, mode, serverKey })
        try {
          await waitUntil('Next.js', started, () => answers(url), LIMITS.next)
        } catch (error) { await stopNext(); throw error }
        this.watchNextEnv(clean)
      })
    }
    await serve()

    // The recorded seed can outlive the data, for example after the local deployment is deleted.
    let pages = await servedPages(url)
    if (!pages) { await seed(); await serve(); pages = await servedPages(url) }
    if (!pages) throw new AppError(`${url}/api/v1/info reports no pages after seeding. End of ${this.log('next')}:\n${tail(this.log('next'))}`)
    return { url, mode, pages, took }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const app = new App()
  if (options.command === 'status') {
    const status = app.status()
    console.log(JSON.stringify(status))
    if (!status.convex || !status.next) process.exitCode = 1
    return
  }
  await app.locked(async () => {
    if (options.command === 'down') return app.down()
    const from = Date.now()
    const { url, mode, pages, took } = await app.up(options)
    const steps = Object.entries(took).map(([name, time]) => `${name} ${time}`).join(', ')
    console.log(`${url} is up (${mode}, ${pages} pages) in ${((Date.now() - from) / 1000).toFixed(1)} s${steps ? `: ${steps}` : '; nothing had changed'}`)
    console.log(`Logs: ${app.dir}  Stop: pnpm app:down${mode === 'production' ? `  Test: E2E_BASE_URL=${url} pnpm next:e2e` : ''}`)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) {
    if (!(error instanceof AppError)) throw error
    console.error(error.message)
    process.exitCode = 1
  }
}
