import { api } from '../../convex/_generated/api'
import { getConvexClient } from './convexClient'
import { normalizeDistro, type Distro } from './distro'
import { type TranslatedLang } from './i18n/locales'
import { resolvePublicTranslation } from './i18n/gate'

/**
 * The active dataset release per distro, as the proxy sees it. Man page HTML is
 * cached at the edge under a URL that carries this release, so a promotion
 * changes every cache key within RELEASE_TTL_MS, with no purge. Each server
 * instance asks Convex at most once per distro per TTL; a cached page view costs
 * nothing more. While Convex is slow or failing the key stays on the last release
 * it named, for at most LAST_KNOWN_MAX_AGE_MS.
 */
export type ReleaseInfo = {
  datasetReleaseId: string
  distro: Distro
  pageCount: number
  lastUpdated: string
}

export const RELEASE_TTL_MS = 60_000
/**
 * The oldest answer a view may be keyed on when Convex gives no newer one, and so
 * the longest an instance that cannot read a promotion or a rollback can miss it:
 * ten minutes, as long as the edge keeps a miss (MAN_MISS_CACHE). Past it the
 * release is unknown.
 */
export const LAST_KNOWN_MAX_AGE_MS = 10 * 60_000
/** How long a view waits for a newer answer when it has a last known one. Later views do not wait again. */
export const REFRESH_WAIT_MS = 500
/**
 * How long after it was sent an unanswered read may keep the server up once the
 * views have gone (pendingReads). A read that takes 5 s is as good as down, and at
 * one read per TTL a hung one costs at most 5 s in 60.
 */
export const PENDING_READ_MAX_MS = 5000
/** Forwards the release the cache key used to the renderer, for its footer and data-cache keys. */
export const RELEASE_HEADER = 'x-bm-release'
export const UNKNOWN_RELEASE = 'unknown'
/**
 * Sent beside RELEASE_HEADER. The renderer trusts the release only with this
 * token, so a request that reached it some other way (a matcher gap, a direct
 * hit on the origin) cannot choose a cache key or the footer. The value is a
 * random secret inlined at build into server code only (next.config.ts).
 */
export const RELEASE_TOKEN_HEADER = 'x-bm-release-token'

export function releaseToken(): string {
  const token = process.env.BM_RELEASE_TOKEN
  if (!token) throw new Error('BM_RELEASE_TOKEN is not set')
  return token
}

/** The query parameter the proxy's rewrite adds; it exists only to key the CDN cache. */
export const RELEASE_PARAM = '__bm_release'

/** What `work` gives, or `fallback` once it has taken `ms`. */
export async function within<T, F>(work: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** One read's result for its TTL, and the last answer Convex gave. `undefined` is "no answer"; `null` is an answer. */
type Lookup<T> = {
  at: number
  value: Promise<T | undefined>
  answered?: { at: number; value: T }
  /** Set until the read answers; settles then, or at PENDING_READ_MAX_MS. */
  pending?: Promise<unknown>
}

/**
 * One Convex read per key per TTL, failed or not: an outage must not turn every
 * view into a Convex call. While that read is slow, hung or failed, views get the
 * last answer; a slow one takes over as soon as it lands.
 */
function lookup<T>(lookups: Map<string, Lookup<T>>, key: string, now: number, read: () => Promise<T>): Promise<T | undefined> {
  const hit = lookups.get(key)
  if (hit && now - hit.at < RELEASE_TTL_MS) return hit.value
  // It may serve until this read's TTL ends, so its age is counted to then.
  const last = hit?.answered && now + RELEASE_TTL_MS - hit.answered.at <= LAST_KNOWN_MAX_AGE_MS ? hit.answered : undefined
  const answer = read().then(
    (value) => {
      entry.answered = { at: now, value }
      entry.value = Promise.resolve(value)
      return value
    },
    () => last?.value,
  ).finally(() => { entry.pending = undefined })
  const entry: Lookup<T> = {
    at: now,
    value: last ? within(answer, REFRESH_WAIT_MS, last.value) : answer,
    answered: last,
    pending: within(answer, PENDING_READ_MAX_MS, undefined),
  }
  lookups.set(key, entry)
  return entry.value
}

const releases = new Map<string, Lookup<ReleaseInfo | null>>()

/** Null when the distro has no active release. */
function releaseInfo(info: Omit<ReleaseInfo, 'distro'>, distro: Distro): ReleaseInfo | null {
  if (info.datasetReleaseId === 'uninitialized') return null
  return { datasetReleaseId: info.datasetReleaseId, distro, pageCount: info.pageCount, lastUpdated: info.lastUpdated }
}

async function readRelease(distro: Distro): Promise<ReleaseInfo | null> {
  return releaseInfo(await getConvexClient().query(api.queries.getInfo, { distro }), distro)
}

function cachedRelease(distro: Distro, now: number): Promise<ReleaseInfo | null | undefined> {
  return lookup(releases, distro, now, () => readRelease(distro))
}

/** The release that serves `distro`: Debian's when the distro has none, since the pages fall back to Debian. */
export async function servingRelease(distro: Distro, now = Date.now()): Promise<ReleaseInfo | null> {
  const own = await cachedRelease(distro, now)
  if (own || distro === 'debian') return own ?? null
  return await cachedRelease('debian', now) ?? null
}

/**
 * A translated page (`?lang=`, #395) also depends on that language's release,
 * and falls back to English when the language lacks the page, so its cache key
 * carries both. `datasetReleaseId` is null when the distro has no release in
 * that language; `known` is false when the lookup failed or timed out.
 */
export type TranslationInfo = { lang: TranslatedLang; datasetReleaseId: string | null; known: boolean }

export const TRANSLATION_HEADER = 'x-bm-translation-release'

type Releases = { release: ReleaseInfo | null; translation: string | null }

const both = new Map<string, Lookup<Releases>>()

async function readReleases(distro: Distro, lang: TranslatedLang): Promise<Releases> {
  // One query answers both: English, and the language's release (or null).
  const info = await getConvexClient().query(api.queries.getInfo, { distro, locale: lang })
  return { release: releaseInfo(info, distro), translation: info.translation?.datasetReleaseId ?? null }
}

/**
 * `?lang=` (#395): the serving English release and the language's release for
 * `distro` in one Convex read, cached like servingRelease. Undefined when
 * neither the read nor a recent one answered: the page then renders unkeyed and
 * makes no translation claim.
 */
export async function servingReleases(distro: Distro, lang: TranslatedLang, now = Date.now()): Promise<Releases | undefined> {
  const own = await lookup(both, `${distro}:${lang}`, now, () => readReleases(distro, lang))
  if (!own || own.release || distro === 'debian') return own
  // Debian's release keeps its own age and its own failures; stored in the pair, it would outlive its bound.
  return { ...own, release: await cachedRelease('debian', now) ?? null }
}

/**
 * The reads behind this view's release that Convex has not answered yet. A
 * serverless instance can be paused once the response is sent, which would lose
 * their answers, so the proxy hands them to `waitUntil`. Debian's read may start
 * only once the distro's own has answered, so it is looked up after that one.
 */
export function pendingReads(distro: Distro, lang: TranslatedLang | null): Promise<unknown> | undefined {
  const own = (lang ? both.get(`${distro}:${lang}`) : releases.get(distro))?.pending
  const debian = () => releases.get('debian')?.pending
  return own ? own.then(debian) : debian()
}

/** The part of the cache key a translation adds after the English release. */
export function translationKey(info: TranslationInfo): string {
  return `~${info.lang}:${info.known ? info.datasetReleaseId ?? 'none' : UNKNOWN_RELEASE}`
}

/** The translation the proxy forwarded beside a trusted release header; null without `?lang=` or trust. */
export function trustedTranslation(headers: Record<string, HeaderValue>): TranslationInfo | null {
  if (trustedProxyRelease(headers) === undefined) return null
  const raw = [headers[TRANSLATION_HEADER]].flat()[0]
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<TranslationInfo>
    const lang = resolvePublicTranslation(parsed.lang)
    if (!lang || typeof parsed.known !== 'boolean') return null
    const id = typeof parsed.datasetReleaseId === 'string' && parsed.datasetReleaseId ? parsed.datasetReleaseId : null
    return { lang, datasetReleaseId: parsed.known ? id : null, known: parsed.known }
  } catch {
    return null
  }
}

export function encodeReleaseHeader(info: ReleaseInfo): string {
  return JSON.stringify(info)
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** Whether a request header carries this build's secret, which only the proxy knows. */
export function isProxyToken(token: string | null | undefined): boolean {
  return Boolean(token && process.env.BM_RELEASE_TOKEN && constantTimeEqual(token, process.env.BM_RELEASE_TOKEN))
}

type HeaderValue = string | string[] | undefined | null

/** Undefined means untrusted, null means the proxy could not resolve a release. */
export function trustedProxyRelease(headers: Record<string, HeaderValue>): ReleaseInfo | null | undefined {
  const token = [headers[RELEASE_TOKEN_HEADER]].flat()[0]
  if (!isProxyToken(token)) return undefined
  if (headers[RELEASE_HEADER] === UNKNOWN_RELEASE) return null
  return decodeReleaseHeader(headers[RELEASE_HEADER]) ?? undefined
}

/** The release the proxy forwarded, or null when unknown or untrusted. */
export function trustedRelease(headers: Record<string, HeaderValue>): ReleaseInfo | null {
  return trustedProxyRelease(headers) ?? null
}

/** Anything malformed reads as unknown. */
export function decodeReleaseHeader(value: HeaderValue): ReleaseInfo | null {
  const raw = Array.isArray(value) ? value[0] : value
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<ReleaseInfo>
    const distro = normalizeDistro(parsed.distro)
    if (!distro || typeof parsed.datasetReleaseId !== 'string' || !parsed.datasetReleaseId) return null
    if (typeof parsed.pageCount !== 'number' || !Number.isFinite(parsed.pageCount) || typeof parsed.lastUpdated !== 'string') return null
    return { datasetReleaseId: parsed.datasetReleaseId, distro, pageCount: parsed.pageCount, lastUpdated: parsed.lastUpdated }
  } catch {
    return null
  }
}

/** Test seam: forget cached releases. */
export function resetReleaseCache() {
  releases.clear()
  both.clear()
}
