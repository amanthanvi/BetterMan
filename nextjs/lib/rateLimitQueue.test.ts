import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { isRateLimited } from './rateLimit'

// The real client over a real socket: ordering and time limits live in how the two fit together.
const LIMIT = 60
const TIMEOUT_MS = 300

type Backend = { calls: number; answer: (bucket: string, res: ServerResponse) => void }

let server: Server
let backend: Backend
let counts: Map<string, number>
let running: Map<string, number>
let mostAtOnce: number

const reply = (res: ServerResponse, value: unknown) => res.end(JSON.stringify({ status: 'success', value, logLines: [] }))
/** Counts like convex/rateLimit.ts and notes how many checks of one bucket overlap. */
const count = (ms: number) => (bucket: string, res: ServerResponse) => {
  const now = (running.get(bucket) ?? 0) + 1
  running.set(bucket, now)
  mostAtOnce = Math.max(mostAtOnce, now)
  setTimeout(() => {
    running.set(bucket, running.get(bucket)! - 1)
    const spent = (counts.get(bucket) ?? 0) + 1
    counts.set(bucket, spent)
    reply(res, { allowed: spent <= LIMIT })
  }, ms)
}
const never = () => {}

// One server for the file: the process-wide client keeps the first address it is given.
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk)).on('end', () => {
      const [{ kind, identifier }] = JSON.parse(body).args
      backend.calls++
      backend.answer(`${kind}:${identifier}`, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})
afterAll(() => new Promise((resolve) => server.close(resolve)))

beforeEach(() => {
  counts = new Map()
  running = new Map()
  mostAtOnce = 0
  backend = { calls: 0, answer: count(1) }
  vi.stubEnv('NEXT_PUBLIC_CONVEX_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  vi.stubEnv('RATE_LIMIT_TAG_KEY', 'key')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  server.closeAllConnections()
})

const check = (client: string, kind: 'search' | 'page' = 'search') =>
  isRateLimited(new Headers({ 'x-vercel-forwarded-for': client }), kind)
/** Runs the 10 s limit in TIMEOUT_MS. Only for checks that never get an answer: a loaded machine can miss it. */
function speedUp() {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout((ms / 10_000) * TIMEOUT_MS))
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

it('answers a client while another client, or its own other limit, is stuck', async () => {
  backend.answer = (bucket, res) => (bucket === 'search:stuck' ? undefined : count(1)(bucket, res))
  let released = false
  const stuck = check('stuck').finally(() => (released = true))
  await vi.waitFor(() => expect(backend.calls).toBe(1))

  expect(await Promise.all([check('reader'), check('other', 'page'), check('stuck', 'page')])).toEqual([false, false, false])
  expect(released).toBe(false)
  server.closeAllConnections()
  expect(await stuck).toBe(true)
})

it('admits exactly the limit from a burst and runs one check per bucket at a time', async () => {
  const [one, two] = await Promise.all(
    ['one', 'two'].map((client) => Promise.all(Array.from({ length: LIMIT + 30 }, () => check(client)))),
  )
  expect([one, two].map((burst) => burst.filter((limited) => !limited).length)).toEqual([LIMIT, LIMIT])
  expect(mostAtOnce).toBe(1)
})

it('refuses a stuck line within one time limit, then serves the same client again', async () => {
  speedUp()
  backend.answer = never
  const start = performance.now()
  const line = Promise.all(Array.from({ length: 8 }, () => check('same')))
  await sleep(TIMEOUT_MS / 2)
  // Arrives while the line is stuck and outlives it, so it gets its own answer once Convex is back.
  const late = check('same')

  expect(await line).toEqual(Array(8).fill(true))
  backend.answer = count(1)
  expect(await late).toBe(false)
  // One time limit after another would take eight.
  expect(performance.now() - start).toBeLessThan(TIMEOUT_MS * 4)
})

it('refuses when the answer starts and then stalls', async () => {
  speedUp()
  backend.answer = (_bucket, res) => void res.write('{"status":')
  expect(await check('half')).toBe(true)
})

it('refuses a failed check without failing the next one in line', async () => {
  backend.answer = (bucket, res) => {
    if (backend.calls > 1) return count(1)(bucket, res)
    res.statusCode = 503
    res.end('down')
  }
  expect(await Promise.all([check('unlucky'), check('unlucky'), check('unlucky')])).toEqual([true, false, false])
})
