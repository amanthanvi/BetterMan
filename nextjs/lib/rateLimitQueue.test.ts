import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const LIMIT = 60

let isRateLimited: typeof import('./rateLimit').isRateLimited

beforeEach(async () => {
  // A fresh module per test, so no line or client carries over from the one before.
  vi.resetModules()
  vi.stubEnv('NEXT_PUBLIC_CONVEX_URL', 'http://127.0.0.1:9')
  vi.stubEnv('RATE_LIMIT_TAG_KEY', 'key')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  ;({ isRateLimited } = await import('./rateLimit'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

// The real limiter and Convex client. Only the clock and the network are stand-ins, so a busy
// machine cannot change a result.
describe('on a controlled clock', () => {
  type Request = { at: number; client?: string; kind?: 'search' | 'page' }

  let calls: number
  let givenUp: number
  let mostAtOnce: number
  /** Milliseconds until Convex answers a call for this bucket, or an HTTP error. */
  let answer: (bucket: string) => number | 'error'

  beforeEach(() => {
    calls = givenUp = mostAtOnce = 0
    answer = () => 50
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    const spent = new Map<string, number>()
    const open = new Map<string, number>()
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      const [{ kind, identifier }] = JSON.parse(init.body as string).args
      const bucket = `${kind}:${identifier}`
      const wait = answer(bucket)
      calls++
      if (wait === 'error') return Promise.resolve(new Response('down', { status: 503 }))
      open.set(bucket, (open.get(bucket) ?? 0) + 1)
      mostAtOnce = Math.max(mostAtOnce, open.get(bucket)!)
      return new Promise<Response>((resolve, reject) => {
        let waiting = true
        const close = () => {
          waiting = false
          open.set(bucket, open.get(bucket)! - 1)
        }
        init.signal?.addEventListener('abort', () => {
          if (!waiting) return
          close()
          givenUp++
          reject(init.signal!.reason)
        })
        if (wait === Infinity) return
        setTimeout(() => {
          if (!waiting) return
          close()
          const count = (spent.get(bucket) ?? 0) + 1
          spent.set(bucket, count)
          resolve(Response.json({ status: 'success', value: { allowed: count <= LIMIT }, logLines: [] }))
        }, wait)
      })
    })
  })

  /** Sends each request at its time and returns the outcomes in the same order; one still waiting 30 s after the last is missing. */
  async function send(requests: Request[]) {
    const start = performance.now()
    const outcomes: { limited: boolean; waited: number }[] = []
    requests.forEach(({ at, client = 'same', kind = 'search' }, i) => {
      setTimeout(() => {
        void isRateLimited(new Headers({ 'x-vercel-forwarded-for': client }), kind).then((limited) => {
          outcomes[i] = { limited, waited: performance.now() - start - at }
        })
      }, at)
    })
    await vi.advanceTimersByTimeAsync(requests.at(-1)!.at + 30_000)
    return outcomes
  }
  const every = (gap: number, seconds: number) => Array.from({ length: (seconds * 1000) / gap }, (_, i) => ({ at: i * gap }))
  const limited = (outcomes: { limited: boolean }[]) => Array.from(outcomes, (outcome) => outcome?.limited)

  it('answers a client while another client, or its own other limit, is stuck', async () => {
    answer = (bucket) => (bucket === 'search:stuck' ? Infinity : 50)
    const outcomes = await send([
      { at: 0, client: 'stuck' },
      { at: 1, client: 'reader' },
      { at: 1, client: 'other', kind: 'page' },
      { at: 1, client: 'stuck', kind: 'page' },
    ])

    expect(limited(outcomes)).toEqual([true, false, false, false])
    expect(Math.max(...outcomes.slice(1).map(({ waited }) => waited))).toBeLessThan(100)
  })

  it('admits exactly the limit from a burst and runs one check per bucket at a time', async () => {
    const burst = Array.from({ length: LIMIT + 30 }, () => ({ at: 0 }))
    const outcomes = await send([...burst, ...burst.map(({ at }) => ({ at, client: 'two' }))])

    const admitted = [...Array(LIMIT).fill(false), ...Array(30).fill(true)]
    expect(limited(outcomes)).toEqual([...admitted, ...admitted])
    // Every check was sent: none was refused for waiting, so the refusals above are the limit's own.
    expect(calls).toBe(2 * burst.length)
    expect(mostAtOnce).toBe(1)
  })

  it.each([
    { gap: 1_000, ms: 2_000 },
    { gap: 1_000, ms: 6_000 },
    { gap: 2_000, ms: 9_000 },
  ])('keeps serving a request every $gap ms when a check takes $ms ms', async ({ gap, ms }) => {
    answer = () => ms
    const requests = every(gap, 60)
    const outcomes = await send(requests)

    // Every check that is sent gets its answer, and the line never stops moving.
    expect(givenUp).toBe(0)
    const served = limited(outcomes).filter((refused, i) => refused === false && requests[i]!.at >= 15_000)
    expect(served.length).toBeGreaterThanOrEqual(Math.floor(45_000 / ms) - 1)
  })

  it('refuses a stuck line together, then serves the same client again', async () => {
    let stuck = true
    setTimeout(() => (stuck = false), 9_000)
    answer = () => (stuck ? Infinity : 50)
    const outcomes = await send([...Array.from({ length: 8 }, () => ({ at: 0 })), { at: 7_000 }])

    expect(limited(outcomes)).toEqual([...Array(8).fill(true), false])
    // One call for the whole stuck line, not one timeout after another.
    expect(calls).toBe(2)
  })

  it('refuses everyone within 15 s while Convex never answers', async () => {
    answer = () => Infinity
    const outcomes = await send(every(500, 40))

    expect(limited(outcomes)).toEqual(Array(80).fill(true))
    expect(Math.max(...outcomes.map(({ waited }) => waited))).toBeLessThanOrEqual(15_000)
  })

  it('refuses a failed check without failing the next one in line', async () => {
    answer = () => (calls === 0 ? 'error' : 50)
    expect(limited(await send([{ at: 0 }, { at: 0 }, { at: 0 }]))).toEqual([true, false, false])
  })
})

it('gives up on an answer that starts and then stalls, over a real connection', async () => {
  const server = createServer((_req, res) => void res.write('{"status":'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  vi.stubEnv('NEXT_PUBLIC_CONVEX_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(200))
  try {
    expect(await isRateLimited(new Headers(), 'search')).toBe(true)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
