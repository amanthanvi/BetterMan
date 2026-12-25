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
//
// Everything it starts is recorded in .local-app/state.json at once, so if `app:up`
// is itself killed, the next `app:up` or `app:down` finds what it left.
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection, createServer } from 'node:net'
import { delimiter, dirname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
// The values the CI `e2e` job uses. They only ever reach the local deployment.
const INGEST_SECRET = 'e2e-secret'
const RATE_LIMIT_KEY = 'e2e-rate-limit-key'
const LIMITS = { convex: 180_000, convexEnv: 30_000, seed: 120_000, build: 300_000, next: 60_000, stop: 10_000 }

// What is pushed to Convex: its folder and the files outside it that it imports.
export const CONVEX_INPUTS = ['convex', 'nextjs/lib/i18n/locales.ts', 'package.json', 'pnpm-lock.yaml']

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

// Fixed zone and language: the dates `ps` prints are compared as text.
const ps = (...args) => execFileSync('ps', args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 })

/** When this pid started, or null if it has ended. A reused pid has another start time. */
export function startedAt(pid) {
  try {
    if (process.platform === 'linux') {
      // Clock ticks since boot. `ps` turns them into a date that moves when the clock is corrected.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return fields[0] === 'Z' ? null : `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${fields[19]}`
    }
    const [state, ...date] = ps('-o', 'stat=', '-o', 'lstart=', '-p', String(pid)).trim().split(/\s+/)
    return date.length && !state.startsWith('Z') ? date.join(' ') : null
  } catch { return null }
}

export const isRunning = (server) => Boolean(server?.pid && server.startedAt && startedAt(server.pid) === server.startedAt)

function groupAnswers(pid) {
  try { process.kill(-pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

/** The processes in this group that have not ended. Where nothing collects them, ended ones answer signals for good. */
const members = (group) => ps('-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=').split('\n').map((line) => line.trim().split(/\s+/))
  .filter(([, pgid, state]) => +pgid === group && !state.startsWith('Z')).map(([pid]) => +pid)

function workingDirectory(pid) {
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/cwd`)
    return /^n(.*)$/m.exec(execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1] ?? null
  } catch { return null }
}

/**
 * Whether this is still what was started. Its first process can end before its children, and then the group's
 * number proves nothing: it may since have been given out again. So all that is left has to run where it did.
 */
function isOurs(server) {
  const now = startedAt(server.pid)
  if (now) return now === server.startedAt
  if (!server.cwd || !groupAnswers(server.pid)) return false
  try {
    const left = members(server.pid)
    return left.length > 0 && left.every((pid) => `${workingDirectory(pid)}${sep}`.startsWith(`${server.cwd}${sep}`))
  } catch { return false }
}

/** Stops a server this script started, with its children. Never signals a reused pid. */
export async function stop(server, { limit = LIMITS.stop, signals = ['SIGTERM', 'SIGKILL'] } = {}) {
  if (!server?.pid || !isOurs(server)) return false
  for (const signal of signals) {
    try { process.kill(-server.pid, signal) } catch { return true }
    for (const from = Date.now(); Date.now() < from + limit; await sleep(50)) {
      if (!groupAnswers(server.pid)) return true
      // Not sooner: a process shows as a zombie while its last threads still hold its port.
      if (Date.now() > from + 1000) { try { if (!members(server.pid).length) return true } catch { /* Keep waiting. */ } }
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
    return { child, log, server: { pid: child.pid, startedAt: child.pid ? startedAt(child.pid) : null, cwd: realpathSync(cwd) } }
  } finally { closeSync(fd) }
}

/**
 * Resolves when `ready(log)` is true. Fails at once if the process exits, at the deadline, or when it reports an
 * error and then goes quiet: `convex dev` waits for an edit after a failed push instead of exiting.
 */
export async function waitUntil(what, { child, log }, ready, limit, { quiet = 5000 } = {}) {
  const failed = (why) => new AppError(`${what} ${why}. End of ${log}:\n${tail(log)}`)
  let last = '', since = Date.now()
  for (const end = Date.now() + limit; ;) {
    const text = tail(log, 1000)
    if (text !== last) { last = text; since = Date.now() }
    const isReady = await ready(text)
    // Checked after `ready`: something else may be answering in the place of a process that has ended.
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw failed(`exited (${child.exitCode ?? child.signalCode ?? 'not started'})`)
    if (isReady) return
    // Convex marks errors with ✖ and esbuild with ✘. A last line like `- Collecting TypeScript errors` means that the details are still coming.
    if (/[✖✘]/.test(text) && Date.now() > since + (/(^|\n)- [^\n]*$/.test(text) ? 12 * quiet : quiet)) throw failed('reported an error')
    if (Date.now() > end) throw failed(`was not ready after ${limit / 1000} s`)
    await sleep(100)
  }
}

/** Waits for a started command to succeed, stopping its whole group at the deadline. */
export async function finish(what, { child, server, log }, limit) {
  const failed = (why) => new AppError(`${what} ${why}. End of ${log}:\n${tail(log)}`)
  for (const end = Date.now() + limit; child.pid && child.exitCode === null && child.signalCode === null;) {
    if (Date.now() > end) { await stop(server); throw failed(`did not finish in ${limit / 1000} s`) }
    await sleep(50)
  }
  if (child.exitCode !== 0) throw failed(`failed (${child.exitCode ?? child.signalCode ?? 'not started'})`)
}

// Replaced whole: a run killed halfway through a write must not lose track of the servers or the deployment.
function replaceFile(file, text) {
  writeFileSync(`${file}.new`, text, { mode: 0o600 })
  renameSync(`${file}.new`, file)
}

const hashOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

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
  return hashOf(process.version, extra, settings.sort())
}

const portBusy = (port) => new Promise((resolve) => {
  const socket = createConnection({ host: '127.0.0.1', port })
  const finish = (busy) => { socket.destroy(); resolve(busy) }
  socket.once('connect', () => finish(true)).once('error', () => finish(false)).setTimeout(1000, () => finish(true))
})

const answers = async (url, timeout = 1000) => {
  try { return (await fetch(url, { signal: AbortSignal.timeout(timeout) })).ok } catch { return false }
}

const freePorts = async (count) => {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => resolve(server))
  })))
  const ports = servers.map((server) => server.address().port)
  await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve) })))
  return ports
}

/** The page count the app reports, or 0 when it has no data. Waits out a slow machine, which is not lost data. */
async function servedPages(url, limit = LIMITS.next) {
  for (const end = Date.now() + limit; ;) {
    try {
      const response = await fetch(`${url}/api/v1/info`, { signal: AbortSignal.timeout(limit) })
      return response.ok ? (await response.json()).pageCount ?? 0 : 0
    } catch {
      if (Date.now() > end) throw new AppError(`${url}/api/v1/info did not answer in ${limit / 1000} s`)
      await sleep(100)
    }
  }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!['up', 'down', 'status'].includes(command)) throw new AppError('Usage: app.mjs up [--dev] [--port N] [--rebuild] [--reseed] | down | status')
  const options = { command, dev: false, rebuild: false, reseed: false, port: 3000 }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (flag === '--' && i === 0) continue // pnpm passes it on.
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
    this.convexFile = join(root, '.convex/local/default/config.json')
    this.load()
  }
  load() {
    try { this.state = JSON.parse(readFileSync(this.stateFile, 'utf8')) } catch { this.state = {} }
    // A copied checkout brings this file along, but the servers in it belong to the original.
    if (this.state.root !== this.root) this.state = { root: this.root }
  }
  convexConfig() {
    try { return JSON.parse(readFileSync(this.convexFile, 'utf8')) } catch { return null }
  }
  log(name) { return join(this.dir, `${name}.log`) }
  save(change) {
    Object.assign(this.state, change)
    replaceFile(this.stateFile, `${JSON.stringify(this.state, null, 2)}\n`)
  }

  /** Runs a build or seed step to its end, recorded so that it can be stopped if this process dies first. */
  async run(what, args, options, limit) {
    const started = start(process.execPath, args, options)
    this.save({ tasks: [...this.state.tasks ?? [], started.server] })
    try { await finish(what, started, limit) } finally {
      this.save({ tasks: this.state.tasks.filter((task) => task.pid !== started.server.pid) })
    }
  }
  async stopTasks() {
    for (const task of this.state.tasks ?? []) await stop(task)
    this.save({ tasks: [] })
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
      await this.stopTasks() // Left by a run that was killed: a second build would fight the first.
      return await work()
    } finally { lock.close() }
  }

  async down() {
    if (await this.stopNext()) console.log('stopped next')
    if (await stop(this.state.convex)) console.log('stopped convex')
    this.save({ convex: null })
    this.restoreNextEnv()
  }

  async stopNext() {
    // Asked to stop, `next dev` starts a detached process that reports telemetry. That one loads next.config.ts,
    // which empties public/_bm and watches the man page script for good. It has nothing to save, so do not ask.
    const stopped = await stop(this.state.next, this.state.mode === 'dev' ? { signals: ['SIGKILL'] } : {})
    this.save({ next: null })
    return stopped
  }

  /**
   * Every checkout's anonymous deployment has the same name. When another checkout's backend is on the port this
   * one used last, Convex takes it for its own and refuses to start, so move this one to free ports. Its own
   * backend, started without app:up, has to stop instead: two must not open one database.
   */
  async moveConvexPorts() {
    const config = this.convexConfig() // None yet for a new deployment, which finds its own.
    const port = config?.ports?.cloud
    if (!port || !(await portBusy(port))) return
    let own = false
    try {
      own = (await fetch(`http://127.0.0.1:${port}/api/check_admin_key`, { headers: { Authorization: `Convex ${config.adminKey}` }, signal: AbortSignal.timeout(10_000) })).ok
    } catch (error) {
      if (error.name === 'TimeoutError') throw new AppError(`port ${port}, where this checkout's Convex ran last, is in use by something that does not answer`)
      // It does not speak HTTP, so it is not Convex.
    }
    if (own) throw new AppError(`this checkout's Convex is already running on port ${port}, but app:up did not start it; stop it first (probably \`pnpm next:dev\`)`)
    const [cloud, site] = await freePorts(2)
    replaceFile(this.convexFile, JSON.stringify({ ...config, ports: { ...config.ports, cloud, site } }))
  }

  // Next rewrites this generated, tracked file. `nextEnv` is what it wrote, or true while it may be writing: then a
  // killed run leaves a file that is known to be Next's. It is only set when nobody else had changed the file.
  nextEnvIsNexts() {
    return this.state.nextEnv === true || (Boolean(this.state.nextEnv) && readIfFile(join(this.root, 'nextjs/next-env.d.ts'))?.toString() === this.state.nextEnv)
  }
  nextEnvIsCommitted() {
    return execFileSync('git', ['status', '--porcelain', '--', 'nextjs/next-env.d.ts'], { cwd: this.root, encoding: 'utf8' }) === ''
  }
  async whileNextWrites(work) {
    const free = this.nextEnvIsNexts() || this.nextEnvIsCommitted()
    this.save({ nextEnv: free ? true : null })
    try { return await work() } finally {
      if (free) this.save({ nextEnv: this.nextEnvIsCommitted() ? null : readIfFile(join(this.root, 'nextjs/next-env.d.ts'))?.toString() ?? null })
    }
  }
  restoreNextEnv() {
    if (this.nextEnvIsNexts()) execFileSync('git', ['checkout', '--', 'nextjs/next-env.d.ts'], { cwd: this.root })
    this.save({ nextEnv: null })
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

  async status() {
    const { url, mode, convexUrl } = this.state
    const next = isRunning(this.state.next) && await answers(`${url}/robots.txt`, 10_000)
    return { url: next ? url : null, mode, convex: isRunning(this.state.convex) && await answers(`${convexUrl}/version`, 10_000), next }
  }

  async up({ dev, port, rebuild, reseed }) {
    if (process.platform === 'win32') throw new AppError('app:up runs on Linux and macOS')
    if (process.env.BETTERMAN_HEAVY_ACTIVE) throw new AppError('run app:up without `pnpm heavy`, which stops everything a command leaves running')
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
    const timed = async (name, work) => { console.log(`${name}…`); const from = Date.now(); const result = await work(); took[name] = `${((Date.now() - from) / 1000).toFixed(1)} s`; return result }
    const url = `http://127.0.0.1:${port}`
    const mode = dev ? 'dev' : 'production'
    // Children use this Node.js, whatever `node` a login shell would find.
    const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, CONVEX_AGENT_MODE: 'anonymous', NEXT_TELEMETRY_DISABLED: '1' }

    if (!isRunning(this.state.next)) await this.stopNext() // Its children can outlive it.
    const reuse = this.state.next && this.state.url === url
    if (!reuse && await portBusy(port)) throw new AppError(`port ${port} is in use by something app:up did not start; stop it or pass --port`)
    if (!reuse || this.state.mode !== mode) await this.stopNext()

    // What `pnpm install` last put in place, which can trail the committed lockfile.
    const installed = hashOf(String(readIfFile(join(this.root, 'node_modules/.pnpm/lock.yaml'))))

    // A running `convex dev` pushes edits by itself, but only its own log says when. Restart it on a change instead.
    const convexKey = fingerprint(this.root, CONVEX_INPUTS, [process.version, installed])
    if (!(isRunning(this.state.convex) && this.state.convexKey === convexKey && await answers(`${this.state.convexUrl}/version`, 10_000))) {
      await timed('convex', async () => {
        await this.stopNext() // It caches what Convex told it.
        await stop(this.state.convex)
        for (let again = true; ; again = false) {
          await this.moveConvexPorts()
          const started = start(process.execPath, [convexBin, 'dev', '--tail-logs', 'disable'], { cwd: this.root, env, log: this.log('convex') })
          this.save({ convex: started.server, convexKey: null })
          try {
            await waitUntil('Convex', started, (log) => log.includes('Convex functions ready'), LIMITS.convex)
            break
          } catch (error) {
            await stop(started.server); this.save({ convex: null })
            // Another checkout that started at the same moment got the port. It is taken now, so the next try moves.
            if (!again || !/BadAdminKey|local backend .*running on/.test(error.message)) throw error
          }
        }
        this.save({ convexKey })
      })
    }

    const local = envFile('.env.local')
    // Not the URLs in .env.local, which can be left over from another deployment, even a remote one.
    const ports = this.convexConfig()?.ports
    if (!ports?.cloud || !ports.site) throw new AppError(`Convex did not record its ports in ${this.convexFile}`)
    const [convexUrl, siteUrl] = [ports.cloud, ports.site].map((at) => `http://127.0.0.1:${at}`)
    this.save({ convexUrl })
    const appEnv = { ...env, ...local, CONVEX_URL: convexUrl, NEXT_PUBLIC_CONVEX_URL: convexUrl, VITE_CONVEX_URL: convexUrl, CONVEX_SITE_URL: siteUrl, VITE_CONVEX_SITE_URL: siteUrl, PUBLIC_BASE_URL: url, CONVEX_INGEST_SECRET: INGEST_SECRET, RATE_LIMIT_TAG_KEY: RATE_LIMIT_KEY }

    // Next.js keeps what it started with: these settings, the Convex URL, its own .env files and the installed packages.
    const nextFiles = ['.env', '.env.local', ...['production', 'development'].flatMap((name) => [`.env.${name}`, `.env.${name}.local`])]
      .map((name) => String(readIfFile(join(this.root, 'nextjs', name))))
    const settings = settingsKey(appEnv, installed, hashOf(nextFiles))
    const serverKey = hashOf(settings, mode)
    if (this.state.serverKey !== serverKey) await this.stopNext()

    const setConvexEnv = async () => {
      // One after the other: Convex rejects overlapping changes to these.
      for (const [name, value] of [['CONVEX_INGEST_SECRET', INGEST_SECRET], ['RATE_LIMIT_TAG_KEY', RATE_LIMIT_KEY]]) {
        await this.run(`setting ${name}`, [convexBin, 'env', 'set', name, value], { cwd: this.root, env, log: this.log(`env-${name}`) }, LIMITS.convexEnv)
      }
    }
    // The functions in convex/ store the data, so they decide what it looks like as much as the seed does.
    const seedKey = fingerprint(this.root, ['scripts/seed-convex-e2e.mjs', ...CONVEX_INPUTS], [local.CONVEX_DEPLOYMENT, appEnv.BETTERMAN_E2E_UNSCORED === '1'])
    const seed = () => timed('seed', async () => {
      this.save({ seedKey: null })
      await setConvexEnv()
      await this.run('seeding', ['scripts/seed-convex-e2e.mjs'], {
        cwd: this.root, log: this.log('seed'), env: { ...appEnv, CONVEX_HTTP_URL: siteUrl, BETTERMAN_E2E_SEED: '1', BETTERMAN_DATASET_STAGE: 'prod' },
      }, LIMITS.seed)
      await this.stopNext() // It caches what the old seed held.
      this.save({ seedKey })
    })

    // Next.js reads nothing from Convex while it builds, so seeding can overlap it.
    const buildKey = fingerprint(this.root, ['nextjs', 'convex', 'scripts', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', ':!nextjs/e2e', ':!nextjs/next-env.d.ts', ':!scripts/app*'], [settings])
    const output = this.buildOutput()
    const built = this.state.buildKey === buildKey && output !== null && output === this.state.buildOutput
    const build = () => timed('build', async () => {
      await this.stopNext()
      this.save({ buildKey: null })
      await this.whileNextWrites(() => this.run('next build', [nextBin, 'build'], { cwd: join(this.root, 'nextjs'), env: appEnv, log: this.log('build') }, LIMITS.build))
      this.save({ buildKey, buildOutput: this.buildOutput() })
    })
    const results = await Promise.allSettled([
      ...(reseed || this.state.seedKey !== seedKey ? [seed()] : []),
      ...(!dev && (rebuild || !built) ? [build()] : []),
    ])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason

    const serve = async () => {
      if (isRunning(this.state.next) && await answers(`${url}/robots.txt`, 10_000)) return
      await this.stopNext()
      if (await portBusy(port)) throw new AppError(`port ${port} was taken while the app was starting; stop what holds it or pass --port`)
      // Next.js keeps fetched data on disk across restarts and builds, so it would hide an edited query or a new seed.
      for (const cache of ['cache', 'dev/cache']) rmSync(join(this.root, 'nextjs/.next', cache, 'fetch-cache'), { recursive: true, force: true })
      await timed('next', () => this.whileNextWrites(async () => {
        const started = start(process.execPath, [nextBin, dev ? 'dev' : 'start', '-H', '127.0.0.1', '-p', String(port)], { cwd: join(this.root, 'nextjs'), env: appEnv, log: this.log('next') })
        this.save({ next: started.server, url, mode, serverKey })
        try {
          // Its own word first: another server on this port would answer too.
          await waitUntil('Next.js', started, (log) => log.includes('Ready in') && answers(`${url}/robots.txt`), LIMITS.next)
        } catch (error) { await this.stopNext(); throw error }
      }))
    }
    await serve()

    // The recorded seed can outlive the data, for example after the local deployment is deleted.
    let pages = await servedPages(url)
    if (!pages) { await seed(); await serve(); pages = await servedPages(url) }
    if (!pages) throw new AppError(`${url}/api/v1/info reports no pages after seeding. End of ${this.log('next')}:\n${tail(this.log('next'))}`)

    // Search refuses everyone when Convex holds another key, for example one set by hand for `pnpm next:dev`.
    const limited = async () => { try { return (await fetch(`${url}/api/v1/search?q=tar&limit=1`, { signal: AbortSignal.timeout(LIMITS.next) })).status === 429 } catch { return false } }
    if (await limited()) {
      await timed('env', setConvexEnv)
      if (await limited()) console.log('Search is answering 429: the local rate limit is used up for now, probably by a test run.')
    }
    return { url, mode, pages, took }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const app = new App()
  if (options.command === 'status') {
    const status = await app.status()
    console.log(JSON.stringify(status))
    if (!status.convex || !status.next) process.exitCode = 1
    return
  }
  await app.locked(async () => {
    if (options.command === 'down') return app.down()
    for (const [signal, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) {
      process.once(signal, () => {
        for (const task of app.state.tasks ?? []) { try { process.kill(-task.pid, 'SIGTERM') } catch { /* It just ended. */ } }
        console.error('interrupted; `pnpm app:up` continues from here and `pnpm app:down` stops what is running')
        process.exit(128 + number)
      })
    }
    const from = Date.now()
    const { url, mode, pages, took } = await app.up(options)
    const steps = Object.entries(took).map(([name, time]) => `${name} ${time}`).join(', ')
    console.log(`${url} is up (${mode}, ${pages} pages) in ${((Date.now() - from) / 1000).toFixed(1)} s${steps ? `: ${steps}` : '; nothing had changed'}`)
    console.log(`Logs: ${app.dir}  Stop: pnpm app:down${mode === 'production' ? `  Test: E2E_BASE_URL=${url} pnpm next:e2e` : ''}`)
  })
}

// Not a comparison with argv[1], which is false through a symlink and would do nothing, successfully.
if (import.meta.main) {
  try { await main() } catch (error) {
    if (!(error instanceof AppError)) throw error
    console.error(error.message)
    process.exitCode = 1
  }
}
