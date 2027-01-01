import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  convexRunner, adaptiveLimit, cleanupOrphanDerivedCaches, cleanupOrphanBlobs, cleanupOrphanManifestFiles, describeError, limitForAttempt, listInactiveReleases, mapWithConcurrency, parseOptions, prune,
  pruneRelease, selectPrunable, withRetry,
} from './prune-inactive-releases.mjs'

const now = Date.parse('2026-09-14T18:00:00Z')
const hour = 60 * 60 * 1000
const day = 24 * hour
const policy = { keepPerDistro: 1, minAgeMs: day, now }
const quiet = { log: () => {} }
const noPause = { pause: async () => {}, log: () => {} }
const release = (overrides) => ({
  datasetReleaseId: `r-${overrides.ingestedAt}-${overrides.distro ?? 'debian'}`, locale: 'en', distro: 'debian',
  sealed: true, pruning: false, manifestBasis: 'declared', manifestVerified: true, manifestError: null, ...overrides,
})
const at = (daysAgo) => new Date(now - daysAgo * day).toISOString()

test('parses environment options with safe defaults and rejects unsafe values', () => {
  assert.deepEqual(parseOptions({}, now), {
    apply: false, keepPerDistro: 1, minAgeMs: day, unsealedMinAgeMs: null, sweepOrphans: false, sweepOnly: false, sweep: 'all', startCursor: null, concurrency: 4, now,
  })
  const applied = parseOptions({ BETTERMAN_PRUNE_APPLY: 'true', BETTERMAN_PRUNE_KEEP_PER_DISTRO: '2', BETTERMAN_PRUNE_UNSEALED_MIN_AGE_HOURS: '72' }, now)
  assert.equal(applied.keepPerDistro, 2)
  assert.equal(applied.unsealedMinAgeMs, 72 * hour)
  assert.equal(applied.sweepOrphans, true, 'apply sweeps orphans by default')
  assert.equal(parseOptions({ BETTERMAN_PRUNE_APPLY: 'true', BETTERMAN_PRUNE_SWEEP_ORPHANS: 'false' }, now).sweepOrphans, false)
  assert.equal(parseOptions({ BETTERMAN_PRUNE_SWEEP_ORPHANS: 'true' }, now).sweepOrphans, true)
  // The workflow exports an empty string for "auto"; that must mean unset.
  assert.equal(parseOptions({ BETTERMAN_PRUNE_APPLY: 'true', BETTERMAN_PRUNE_SWEEP_ORPHANS: '' }, now).sweepOrphans, true)
  assert.equal(parseOptions({ BETTERMAN_PRUNE_SWEEP_ORPHANS: '' }, now).sweepOrphans, false)
  assert.throws(() => parseOptions({ BETTERMAN_PRUNE_SWEEP_ORPHANS: 'auto' }, now), /true or false/)
  assert.equal(parseOptions({ BETTERMAN_PRUNE_APPLY: 'yes' }, now).apply, false)
  // A rollback target must always remain and the age floor must be real.
  assert.throws(() => parseOptions({ BETTERMAN_PRUNE_KEEP_PER_DISTRO: '0' }, now), /integer >= 1/)
  assert.throws(() => parseOptions({ BETTERMAN_PRUNE_MIN_AGE_HOURS: '0' }, now), /integer >= 1/)
  for (const bad of ['-1', '1.5', 'abc', '1e3']) {
    assert.throws(() => parseOptions({ BETTERMAN_PRUNE_KEEP_PER_DISTRO: bad }, now), /integer >= 1/)
  }
})

test('never selects unsealed drafts by default and always finishes started prunes', () => {
  const { prune: selected, skipped } = selectPrunable([
    release({ ingestedAt: at(30), sealed: false, manifestVerified: false, datasetReleaseId: 'abandoned' }),
    release({ ingestedAt: at(0.1), datasetReleaseId: 'started', pruning: true, sealed: false }),
  ], policy)
  assert.deepEqual(selected.map((r) => [r.datasetReleaseId, r.reason]), [['started', 'pruning already started']])
  assert.deepEqual(skipped.map((r) => [r.datasetReleaseId, r.reason]), [['abandoned', 'unsealed upload in progress']])
})

test('prunes abandoned incomplete uploads only when the operator sets an unsealed age floor', () => {
  const inactive = [
    release({ ingestedAt: at(30), sealed: false, manifestVerified: false, uploadComplete: false, datasetReleaseId: 'abandoned' }),
    release({ ingestedAt: at(1), sealed: false, manifestVerified: false, uploadComplete: false, datasetReleaseId: 'uploading' }),
    // Fully uploaded but never activated: activation would accept it as-is.
    release({ ingestedAt: at(30), sealed: false, manifestVerified: false, uploadComplete: true, datasetReleaseId: 'ready' }),
  ]
  const result = selectPrunable(inactive, { ...policy, unsealedMinAgeMs: 7 * day })
  assert.deepEqual(result.prune.map((r) => r.datasetReleaseId), ['abandoned'])
  assert.deepEqual(result.skipped.map((r) => [r.datasetReleaseId, r.reason]).sort(), [
    ['ready', 'unsealed but complete; activatable'],
    ['uploading', 'unsealed upload in progress'],
  ])
})

test('applies the age floor only to declared releases that could still activate', () => {
  const result = selectPrunable([
    release({ ingestedAt: at(0.1), datasetReleaseId: 'fresh-verified' }),
    release({ ingestedAt: at(0.1), datasetReleaseId: 'fresh-unverified', manifestVerified: false }),
    release({ ingestedAt: at(0.1), datasetReleaseId: 'fresh-legacy', manifestBasis: 'legacy_unverified_aliases', manifestVerified: false, manifestError: 'LEGACY_ALIAS_EXPECTATION_UNKNOWN' }),
    release({ ingestedAt: at(0.1), datasetReleaseId: 'fresh-failed', manifestVerified: false, manifestError: 'LEGACY_PAGE_COUNT_MISMATCH' }),
    release({ ingestedAt: at(3), datasetReleaseId: 'old-unverified', manifestVerified: false }),
  ], policy)
  assert.deepEqual(result.prune.map((r) => r.datasetReleaseId).sort(), ['fresh-failed', 'fresh-legacy', 'old-unverified'])
  assert.deepEqual(result.skipped.map((r) => r.datasetReleaseId).sort(), ['fresh-unverified', 'fresh-verified'])
  assert.deepEqual(result.retained, [])
  assert.match(result.prune.find((r) => r.datasetReleaseId === 'old-unverified').reason, /without verification/)
})

test('retains the newest verified release per distro and prunes older or unverifiable ones', () => {
  const inactive = [
    release({ ingestedAt: at(13), datasetReleaseId: 'legacy-debian', manifestBasis: 'legacy_unverified_aliases', manifestVerified: false, manifestError: 'LEGACY_ALIAS_EXPECTATION_UNKNOWN' }),
    release({ ingestedAt: at(11), datasetReleaseId: 'legacy-debian-2', manifestBasis: null, manifestVerified: false }),
    release({ ingestedAt: at(5), datasetReleaseId: 'verified-old-debian' }),
    release({ ingestedAt: at(2), datasetReleaseId: 'verified-new-debian' }),
    release({ ingestedAt: at(2), datasetReleaseId: 'verified-arch', distro: 'arch' }),
    release({ ingestedAt: at(4), datasetReleaseId: 'failed-arch', distro: 'arch', manifestVerified: false, manifestError: 'RELEASE_MANIFEST_INCOMPLETE' }),
  ]
  const result = selectPrunable(inactive, policy)
  assert.deepEqual(result.retained.map((r) => r.datasetReleaseId).sort(), ['verified-arch', 'verified-new-debian'])
  assert.deepEqual(result.prune.map((r) => r.datasetReleaseId).sort(), ['failed-arch', 'legacy-debian', 'legacy-debian-2', 'verified-old-debian'])
  assert.match(result.prune.find((r) => r.datasetReleaseId === 'legacy-debian').reason, /LEGACY_ALIAS_EXPECTATION_UNKNOWN/)
  assert.match(result.prune.find((r) => r.datasetReleaseId === 'verified-old-debian').reason, /beyond retention/)
  assert.equal(selectPrunable(inactive, { ...policy, keepPerDistro: 5 }).prune.length, 3)
})

test('prefers server creation time over client ingestedAt for the age floor', () => {
  const backdated = release({ ingestedAt: at(10), createdAt: at(0.1), datasetReleaseId: 'backdated' })
  assert.deepEqual(selectPrunable([backdated], policy).skipped.map((r) => r.datasetReleaseId), ['backdated'])
  const genuine = release({ ingestedAt: at(0.1), createdAt: at(10), datasetReleaseId: 'genuine' })
  assert.deepEqual(selectPrunable([genuine], policy).retained.map((r) => r.datasetReleaseId), ['genuine'])
})

test('rejects malformed preview entries instead of guessing', () => {
  assert.throws(() => selectPrunable([{ sealed: true }], policy), /Invalid inactive release/)
  assert.throws(() => selectPrunable([release({ ingestedAt: at(3), datasetReleaseId: '  ' })], policy), /Invalid inactive release/)
  assert.throws(() => selectPrunable([release({ ingestedAt: 'not a date', datasetReleaseId: 'x' })], policy), /Invalid release time/)
})

test('retries transient failures with shrinking batch limits, then surfaces the last error', async () => {
  let calls = 0
  const result = await withRetry(async (attempt) => { calls += 1; if (attempt < 3) throw new Error('flaky'); return attempt }, { ...noPause, attempts: 4 })
  assert.equal(result, 3)
  assert.equal(calls, 3)
  await assert.rejects(withRetry(async () => { throw new Error('always') }, { ...noPause, attempts: 2 }), /always/)
  assert.deepEqual([1, 2, 3, 4, 9].map((attempt) => limitForAttempt({ start: 100, min: 5 }, attempt)), [100, 50, 25, 12, 5])
})

test('pages through every inactive release and rejects duplicates or missing cursors', async () => {
  const calls = []
  const pages = [
    { inactive: [release({ ingestedAt: at(3), datasetReleaseId: 'a' })], isDone: false, continueCursor: 'c1' },
    { inactive: [release({ ingestedAt: at(3), datasetReleaseId: 'b' })], isDone: true, continueCursor: null },
  ]
  const run = async (name, args) => { calls.push([name, args]); return pages.shift() }
  const result = await listInactiveReleases(run, noPause)
  assert.deepEqual(result.map((r) => r.datasetReleaseId), ['a', 'b'])
  assert.deepEqual(calls.map(([, args]) => args.cursor), [null, 'c1'])
  assert.ok(calls.every(([name, args]) => name === 'maintenance:previewInactiveReleases' && args.limit === 10))

  await assert.rejects(listInactiveReleases(async () => ({ inactive: [release({ ingestedAt: at(3), datasetReleaseId: 'a' })], isDone: false, continueCursor: null }), noPause), /continuation cursor/)
  await assert.rejects(listInactiveReleases(async () => ({ inactive: [release({ ingestedAt: at(3), datasetReleaseId: 'a' })], isDone: false, continueCursor: 'same' }), noPause), /Duplicate release/)
  await assert.rejects(listInactiveReleases(async () => ({}), noPause), /Invalid inactive release preview response/)
})

test('deletes one release in bounded confirmed batches until the release row is gone', async () => {
  const calls = []
  const responses = [
    { datasetReleaseId: 'r', deleted: 100, storageDeletes: 40, deletedByTable: { manPages: 60, manPageLinks: 40 }, deletedRelease: false, hasMore: true },
    { datasetReleaseId: 'r', deleted: 3, storageDeletes: 1, deletedByTable: { manPages: 2, datasetReleases: 1 }, deletedRelease: true, hasMore: false },
  ]
  const run = async (name, args) => { calls.push([name, args]); return responses.shift() }
  const result = await pruneRelease(run, 'r', { ...quiet, retry: noPause })
  assert.deepEqual(result, { datasetReleaseId: 'r', batches: 2, deleted: 103, storageDeletes: 41, deletedByTable: { manPages: 62, manPageLinks: 40, datasetReleases: 1 } })
  assert.deepEqual(calls[0], ['maintenance:deleteInactiveReleaseBatch', { datasetReleaseId: 'r', confirmDatasetReleaseId: 'r', maxDocs: 1000 }])
})

test('shrinks the deletion batch after a failed attempt and keeps the smaller size', async () => {
  const sizes = []
  let batches = 0
  const run = async (name, args) => {
    sizes.push(args.maxDocs)
    if (args.maxDocs > 25) throw new Error('Transaction too large')
    batches += 1
    return { datasetReleaseId: 'r', deleted: 25, deletedByTable: { manPages: 25 }, deletedRelease: batches === 3, hasMore: batches !== 3 }
  }
  await pruneRelease(run, 'r', { ...quiet, retry: noPause })
  // Large batches shrink to a safe size, which later batches retain.
  assert.deepEqual(sizes, [1000, 500, 250, 125, 62, 31, 15, 15, 15])

  const limit = adaptiveLimit({ start: 100, min: 5 })
  assert.equal(limit.forAttempt(1), 100)
  assert.equal(limit.forAttempt(3), 25)
  limit.succeeded()
  assert.equal(limit.current, 25)
  assert.equal(limit.forAttempt(1), 25)
  assert.equal(limit.forAttempt(2), 12)
  assert.equal(limit.forAttempt(9), 5)
})

test('grows the deletion batch back after a run of clean batches (#528)', async () => {
  // Re-run 42679888836 hit one transient streak of "too many system
  // operations", then deleted 5 documents a batch for four hours until the job
  // timed out. A single bad streak must not pin the rest of a release there.
  const sizes = []
  let calls = 0
  let batches = 0
  const run = async (name, args) => {
    calls += 1
    sizes.push(args.maxDocs)
    if (calls <= 9) throw new Error('Your request timed out performing too many system operations')
    batches += 1
    return { datasetReleaseId: 'r', deleted: args.maxDocs, deletedByTable: { manPages: args.maxDocs }, deletedRelease: batches === 100, hasMore: batches !== 100 }
  }
  await pruneRelease(run, 'r', { ...quiet, retry: noPause })
  assert.deepEqual(sizes.slice(0, 10), [1000, 500, 250, 125, 62, 31, 15, 7, 5, 5])
  const grown = sizes.slice(10)
  // Ten clean batches at each size, then double, never past the starting size.
  assert.deepEqual([...new Set(grown)], [5, 10, 20, 40, 80, 160, 320, 640, 1000])
  for (const size of [5, 10, 20, 40, 80, 160, 320, 640]) {
    assert.equal(grown.filter((value) => value === size).length, 10, `ten clean batches at ${size} before doubling`)
  }
  assert.equal(Math.max(...sizes), 1000)
  assert.equal(sizes.at(-1), 1000)

  // A batch that needed a retry keeps its smaller size and restarts the count.
  const limit = adaptiveLimit({ start: 100, min: 5 }, { growAfter: 2 })
  limit.forAttempt(1); limit.forAttempt(5); limit.succeeded()
  assert.equal(limit.current, 6)
  limit.forAttempt(1); limit.succeeded()
  limit.forAttempt(1); limit.forAttempt(2); limit.succeeded()
  assert.equal(limit.current, 5)
  limit.forAttempt(1); limit.succeeded()
  assert.equal(limit.current, 5)
  limit.forAttempt(1); limit.succeeded()
  assert.equal(limit.current, 10)
  for (let i = 0; i < 20; i += 1) { limit.forAttempt(1); limit.succeeded() }
  assert.equal(limit.current, 100)
})

test('a size that always fails is retried less and less often', async () => {
  // Data that deterministically fails above 40 documents a batch. Probing the
  // next size every ten batches would fail on ~9% of batches indefinitely;
  // backing off the probe keeps the tax near zero.
  const sizes = []
  let failures = 0
  let batches = 0
  const run = async (name, args) => {
    sizes.push(args.maxDocs)
    if (args.maxDocs > 40) { failures += 1; throw new Error('Your request timed out performing too many system operations') }
    batches += 1
    return { datasetReleaseId: 'r', deleted: 1, deletedByTable: { manPages: 1 }, deletedRelease: batches === 1000, hasMore: batches !== 1000 }
  }
  await pruneRelease(run, 'r', { ...quiet, retry: noPause })
  assert.equal(batches, 1000)
  // Five failures shrink 1000 to 31 once; then probes at 62 fail after 10, 20,
  // 40, 80, 160 and every 320 clean batches.
  assert.ok(failures <= 12, `expected at most 12 failed calls, got ${failures}`)
  assert.ok(sizes.every((size) => size <= 1000 && size >= 31))
})

test('the orphan blob sweep also grows its page size back after a transient failure', async () => {
  const limits = []
  let pages = 0
  const run = async (name, args) => {
    limits.push(args.limit)
    if (limits.length <= 3) throw new Error('Your request timed out performing too many system operations')
    pages += 1
    return { isDone: pages === 60, continueCursor: `c${pages}`, scanned: args.limit, orphans: 0, blobDeletes: 0, chunkDeletes: 0, storageDeletes: 0, oversizedSkipped: 0 }
  }
  await cleanupOrphanBlobs(run, { dryRun: true, ...quiet, retry: noPause })
  assert.deepEqual(limits.slice(0, 4), [250, 125, 62, 31])
  assert.equal(limits.at(-1), 250)
})

// A backend that caps pages at `cap` rows and fails any call that would read more than `heavy` rows.
function sweepBackend({ rows, cap, heavy = Infinity }) {
  const visited = []
  const stats = { calls: 0, visited }
  return { stats, run: async (_, { cursor, limit }) => {
    stats.calls += 1
    const start = cursor === null ? 0 : Number(cursor)
    const end = Math.min(rows, start + Math.min(limit, cap))
    if (end - start > heavy) throw new Error('Too many bytes read in a single function execution')
    for (let row = start; row < end; row += 1) visited.push(row)
    return { scanned: end - start, orphans: 0, deleted: 0, unknownSkipped: 0, isDone: end === rows, continueCursor: String(end) }
  } }
}

test('sweeps finish in few calls, and still visit every row once on a backend with the older caps', async () => {
  const symbols = (run) => cleanupOrphanDerivedCaches(run, { ...quiet, retry: noPause, table: 'manPageSymbols' })
  const blobs = (run) => cleanupOrphanBlobs(run, { ...quiet, retry: noPause })
  for (const [sweep, cap, olderCap, minimum] of [[symbols, 500, 8, 1], [blobs, 250, 100, 5]]) {
    const current = sweepBackend({ rows: 10_000, cap })
    assert.equal((await sweep(current.run)).scanned, 10_000)
    assert.equal(current.stats.calls, 10_000 / cap)
    // An older backend trims the request to its own cap. Data too heavy for
    // anything above the minimum size must still finish within the retries.
    for (const heavy of [Infinity, minimum]) {
      const older = sweepBackend({ rows: 1_000, cap: olderCap, heavy })
      await sweep(older.run)
      assert.deepEqual(older.stats.visited, Array.from({ length: 1_000 }, (_, row) => row))
    }
  }
})

test('stops on stalled, mismatched, or failing deletions', async () => {
  const opts = { ...quiet, retry: { ...noPause, attempts: 1 } }
  await assert.rejects(pruneRelease(async () => ({ datasetReleaseId: 'r', deleted: 0, deletedByTable: {}, deletedRelease: false, hasMore: true }), 'r', opts), /no progress/)
  await assert.rejects(pruneRelease(async () => ({ datasetReleaseId: 'r', deleted: 5, deletedByTable: {}, deletedRelease: false, hasMore: false }), 'r', opts), /stalled/)
  await assert.rejects(pruneRelease(async () => ({ datasetReleaseId: 'other', deleted: 5, deletedByTable: {}, deletedRelease: true, hasMore: false }), 'r', opts), /Invalid deletion response/)
  await assert.rejects(pruneRelease(async () => { throw new Error('REFUSING_TO_DELETE_ACTIVE_RELEASE') }, 'r', opts), /REFUSING_TO_DELETE_ACTIVE_RELEASE/)
})

test('sweeps orphan blobs across every page and honours dry run', async () => {
  const calls = []
  const pages = [
    { isDone: false, continueCursor: 'n', scanned: 50, orphans: 2, blobDeletes: 0, chunkDeletes: 0, storageDeletes: 0, oversizedSkipped: 0 },
    { isDone: true, continueCursor: null, scanned: 7, orphans: 1, blobDeletes: 0, chunkDeletes: 0, storageDeletes: 0, oversizedSkipped: 1 },
  ]
  const run = async (name, args) => { calls.push([name, args]); return pages.shift() }
  const totals = await cleanupOrphanBlobs(run, { dryRun: true, ...quiet, retry: noPause })
  assert.deepEqual(totals, { scanned: 57, orphans: 3, blobDeletes: 0, chunkDeletes: 0, storageDeletes: 0, oversizedSkipped: 1, pages: 2 })
  assert.ok(calls.every(([name, args]) => name === 'maintenance:cleanupOrphanContentBlobsBatch' && args.dryRun === true))
  // The first page ended early at 50 rows, so the second asks for twice that.
  assert.deepEqual(calls.map(([, args]) => args.limit), [250, 100])
  await assert.rejects(cleanupOrphanBlobs(async () => ({ isDone: false, scanned: 1 }), { dryRun: true, ...quiet, retry: noPause }), /continuation cursor/)
})

test('a sweep asks for about twice what fitted after a page ends early, and grows back on full pages', async () => {
  // Three large rows fill a page; from row 60 on, rows are small and every page is full.
  const total = 60 + 20_000
  const limits = []
  let at = 0
  const run = async (_name, { limit }) => {
    limits.push(limit)
    const scanned = Math.min(at < 60 ? 3 : limit, total - at)
    at += scanned
    return { isDone: at === total, continueCursor: String(at), scanned, orphans: 0, deleted: 0, unknownSkipped: 0 }
  }
  const totals = await cleanupOrphanDerivedCaches(run, { table: 'derivedSignatureCache', dryRun: true, ...quiet, retry: noPause })
  assert.equal(totals.scanned, total)
  assert.deepEqual(limits.slice(0, 3), [500, 6, 6])
  assert.ok(limits.slice(1, 20).every(limit => limit <= 12), `asked for ${Math.max(...limits.slice(1, 20))} rows where 3 fit`)
  assert.equal(Math.max(...limits.slice(20)), 500)
})

test('bounded concurrency preserves order and stops handing out work after a failure', async () => {
  let active = 0
  let peak = 0
  const result = await mapWithConcurrency([30, 10, 20, 5], 2, async (ms) => {
    active += 1; peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, ms))
    active -= 1
    return ms * 2
  })
  assert.deepEqual(result, [60, 20, 40, 10])
  assert.equal(peak, 2)

  const started = []
  await assert.rejects(mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item) => {
    started.push(item)
    await new Promise((resolve) => setTimeout(resolve, 5))
    if (item === 1) throw new Error('boom')
  }), /boom/)
  // Items 1 and 2 were in flight; nothing else may start once 1 fails.
  assert.deepEqual(started, [1, 2])
  // A thrown null still aborts the run.
  await assert.rejects(mapWithConcurrency([1, 2], 1, async () => { throw null }), (error) => error === null)
})

test('exhausted release retries are logged, later releases and sweeps finish, then pruning fails', async () => {
  const calls = []
  const logs = []
  const run = async (name, args) => {
    calls.push([name, args])
    if (name === 'maintenance:previewInactiveReleases') return { inactive: ['broken', 'later', 'also-broken'].map(datasetReleaseId =>
      release({ datasetReleaseId, ingestedAt: at(20), pruning: true })), isDone: true }
    if (name === 'maintenance:deleteInactiveReleaseBatch') {
      if (args.datasetReleaseId !== 'later') throw new Error('system operations timeout')
      return { datasetReleaseId: 'later', deleted: 1, deletedRelease: true, hasMore: false }
    }
    return { scanned: 0, orphans: 0, deleted: 0, isDone: true }
  }
  await assert.rejects(prune(run, parseOptions({ BETTERMAN_PRUNE_APPLY: 'true', BETTERMAN_PRUNE_CONCURRENCY: '1' }, now), {
    log: line => logs.push(JSON.parse(line)), retry: noPause,
  }), /Failed to prune 2 release\(s\): broken, also-broken/)
  assert.deepEqual(calls.filter(([name, args]) => name === 'maintenance:deleteInactiveReleaseBatch' && args.datasetReleaseId === 'broken')
    .map(([, args]) => args.maxDocs), [1000, 500, 250, 125, 62, 31, 15, 7, 5, 5])
  assert.deepEqual(logs.filter(row => row.event === 'prune_release_failed'), [
    { event: 'prune_release_failed', datasetReleaseId: 'broken', error: 'system operations timeout' },
    { event: 'prune_release_failed', datasetReleaseId: 'also-broken', error: 'system operations timeout' },
  ])
  assert.deepEqual(logs.filter(row => row.event === 'prune_release').map(row => row.datasetReleaseId), ['later'])
  for (const name of ['cleanupOrphanContentBlobsBatch', 'cleanupOrphanManifestFilesBatch', 'cleanupOrphanDerivedCachesBatch']) {
    assert.ok(calls.some(([called]) => called === `maintenance:${name}`))
  }
})

test('dry run never deletes or sweeps, apply deletes only the selected releases then sweeps', async () => {
  const inactive = [
    release({ ingestedAt: at(12), datasetReleaseId: 'legacy', manifestBasis: 'legacy_unverified_aliases', manifestVerified: false, manifestError: 'LEGACY_ALIAS_EXPECTATION_UNKNOWN' }),
    release({ ingestedAt: at(2), datasetReleaseId: 'keep' }),
    release({ ingestedAt: at(0.2), datasetReleaseId: 'fresh' }),
  ]
  const runner = () => {
    const calls = []
    const run = async (name, args) => {
      calls.push([name, args])
      if (name === 'maintenance:previewInactiveReleases') return { inactive, isDone: true, continueCursor: null }
      if (name === 'maintenance:deleteInactiveReleaseBatch') return { datasetReleaseId: args.datasetReleaseId, deleted: 1, storageDeletes: 0, deletedByTable: { datasetReleases: 1 }, deletedRelease: true, hasMore: false }
      return { isDone: true, continueCursor: null, scanned: 0, orphans: 0, blobDeletes: 0, chunkDeletes: 0, storageDeletes: 0, oversizedSkipped: 0 }
    }
    return { run, calls }
  }
  const dry = runner()
  const dryResult = await prune(dry.run, { ...parseOptions({}, now), concurrency: 2 }, { ...quiet, retry: noPause })
  assert.equal(dryResult.selection.prune.length, 1)
  assert.equal(dryResult.orphans, null)
  assert.equal(dryResult.manifestFiles, null)
  assert.deepEqual([...new Set(dry.calls.map(([name]) => name))], ['maintenance:previewInactiveReleases'])

  const preview = runner()
  await prune(preview.run, { ...parseOptions({ BETTERMAN_PRUNE_SWEEP_ORPHANS: 'true' }, now), concurrency: 2 }, { ...quiet, retry: noPause })
  assert.ok(preview.calls.some(([name, args]) => name === 'maintenance:cleanupOrphanContentBlobsBatch' && args.dryRun === true))
  assert.ok(!preview.calls.some(([name]) => name === 'maintenance:deleteInactiveReleaseBatch'))

  const wet = runner()
  const logged = []
  const wetResult = await prune(wet.run, { ...parseOptions({ BETTERMAN_PRUNE_APPLY: 'true', BETTERMAN_PRUNE_SWEEP_ORPHANS: '' }, now), concurrency: 2 }, { log: (line) => logged.push(JSON.parse(line)), retry: noPause })
  const deletions = wet.calls.filter(([name]) => name === 'maintenance:deleteInactiveReleaseBatch')
  assert.deepEqual(deletions.map(([, args]) => args.datasetReleaseId), ['legacy'])
  assert.equal(wetResult.pruned.length, 1)
  assert.ok(wet.calls.some(([name, args]) => name === 'maintenance:cleanupOrphanContentBlobsBatch' && args.dryRun === false), 'apply with the workflow default sweeps')
  assert.ok(wet.calls.some(([name, args]) => name === 'maintenance:cleanupOrphanManifestFilesBatch' && args.dryRun === false))
  const plan = logged.find((entry) => entry.event === 'prune_plan')
  assert.ok(plan.prune.every((entry) => typeof entry.createdAt === 'string' && !('ingestedAt' in entry)))
  assert.equal(logged.filter((entry) => entry.event === 'prune_release').length, 1)
})

test('surfaces provider stderr in failures and redacts deploy keys', () => {
  const error = Object.assign(new Error('Command failed'), {
    code: 1,
    stderr: 'spinner\n✖ Error: [Request ID: abc] Server Error\nUncaught Error: REFUSING_TO_DELETE_ACTIVE_RELEASE\n  at handler\n',
  })
  const described = describeError(error)
  assert.match(described, /^exit 1: /)
  assert.match(described, /REFUSING_TO_DELETE_ACTIVE_RELEASE/)
  assert.equal(describeError(new Error('plain')), 'plain')
  assert.equal(describeError(Object.assign(new Error('x'), { code: 1, stderr: 'set CONVEX_DEPLOY_KEY prod:happy-animal-123|eyJ2MiI6ImFiYyJ9 now' })),
    'exit 1: set CONVEX_DEPLOY_KEY prod:<redacted> now')
  assert.equal(describeError(Object.assign(new Error('x'), { code: 1, stderr: 'key project:team:name|tok.en~with*odd chars' })),
    'exit 1: key project:<redacted> chars')
})

const readRepositoryFile = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('pruning is wired as a manual, dry-run-default workflow that cannot overlap ingestion', () => {
  const pkg = JSON.parse(readRepositoryFile('package.json'))
  assert.equal(pkg.scripts['convex:prune-releases'], 'node scripts/prune-inactive-releases.mjs')
  const workflow = readRepositoryFile('.github/workflows/prune-releases.yml')
  assert.match(workflow, /^on:\n  workflow_dispatch:\n/m)
  assert.doesNotMatch(workflow, /^\s+schedule:|^\s+push:|^\s+pull_request:/m)
  assert.match(workflow, /apply:\n(?:.*\n){1,4}?\s+default: false/)
  assert.match(workflow, /concurrency:\n  group: update-dataset\n  cancel-in-progress: false/)
  assert.match(workflow, /environment: production/)
  assert.match(workflow, /BETTERMAN_PRUNE_APPLY: \$\{\{ inputs\.apply && 'true' \|\| 'false' \}\}/)
  assert.doesNotMatch(workflow, /continue-on-error:/)
  // Trusted tooling is verified before the deploy key is exposed.
  const steps = workflow.split('\n      - ').slice(1)
  const provenance = steps.findIndex((step) => step.includes('deps:provenance'))
  const secret = steps.findIndex((step) => step.includes('CONVEX_DEPLOY_KEY'))
  assert.ok(provenance >= 0 && secret > provenance, 'provenance gate must precede deploy-key exposure')
})


test('manifest orphan sweep traverses pages and fails on stalled cursors', async () => {
  const calls = []
  const pages = [
    { scanned: 100, orphans: 2, storageDeletes: 0, isDone: false, continueCursor: 'next' },
    { scanned: 2, orphans: 1, storageDeletes: 0, isDone: true, continueCursor: '' },
  ]
  const result = await cleanupOrphanManifestFiles(async (name, args) => { calls.push([name, args]); return pages.shift() }, { dryRun: true, ...quiet, retry: noPause })
  assert.deepEqual(result, { scanned: 102, orphans: 3, storageDeletes: 0 })
  assert.ok(calls.every(([name, args]) => name === 'maintenance:cleanupOrphanManifestFilesBatch' && args.dryRun && args.limit === 100))
  assert.equal(calls[1][1].cursor, 'next')
  await assert.rejects(cleanupOrphanManifestFiles(async () => ({ scanned: 1, isDone: false, continueCursor: null }), { ...quiet, retry: noPause }), /did not advance/)
})


test('dry-run manifest file diagnostics include id, age and size, capped across pages', async () => {
  const logs = []
  let page = 0
  const run = async () => {
    page++
    return { scanned: 70, orphans: 70, storageDeletes: 0, isDone: page === 2, continueCursor: 'next',
      files: Array.from({ length: 70 }, (_, i) => ({ storageId: `file-${page}-${i}`, ageMs: 86400001, size: 42 })) }
  }
  assert.deepEqual(await cleanupOrphanManifestFiles(run, { dryRun: true, retry: noPause, log: line => logs.push(JSON.parse(line)) }),
    { scanned: 140, orphans: 140, storageDeletes: 0 })
  const files = logs.filter(row => row.event === 'manifest_orphan_preview')
  assert.equal(files.length, 100)
  assert.deepEqual(files[0], { event: 'manifest_orphan_preview', storageId: 'file-1-0', ageMs: 86400001, size: 42 })
  assert.deepEqual(logs.at(-1), { event: 'manifest_orphan_preview_truncated', omitted: 40, maxFiles: 100 })
})

test('skips visible durable pins even when leases expired or pruning already started', () => {
  const result = selectPrunable([
    release({ datasetReleaseId: 'required', ingestedAt: at(30), derivedPins: { required: true, pendingRefs: 0, readyRows: 0, pinned: true } }),
    release({ datasetReleaseId: 'pending', ingestedAt: at(30), derivedPins: { required: false, pendingRefs: 1, readyRows: 0, pinned: true } }),
    release({ datasetReleaseId: 'ready', ingestedAt: at(30), pruning: true, derivedPins: { required: false, pendingRefs: 0, readyRows: 2, pinned: true } }),
  ], policy)
  assert.equal(result.prune.length, 0)
  assert.equal(result.retained.length, 0)
  assert.equal(result.skipped.length, 3)
  assert.ok(result.skipped.every((r) => /derived dependencies pinned/.test(r.reason)))
})

test('a pin acquired after preview is skipped without retry and does not abort either orphan sweep', async () => {
  const calls = []
  const logs = []
  const run = async (name, args) => {
    calls.push([name, args])
    if (name === 'maintenance:previewInactiveReleases') return { inactive: [
      release({ datasetReleaseId: 'pinned-race', ingestedAt: at(20), manifestError: 'old-invalid' }),
      release({ datasetReleaseId: 'remove', ingestedAt: at(20), manifestError: 'old-invalid' }),
      release({ datasetReleaseId: 'pinned-preview', ingestedAt: at(20), derivedPins: { required: false, pendingRefs: 0, readyRows: 1, pinned: true } }),
    ], isDone: true }
    if (name === 'maintenance:deleteInactiveReleaseBatch') {
      if (args.datasetReleaseId === 'pinned-race') throw Object.assign(new Error('Command failed'), { stderr: 'Server Error: RELEASE_DERIVED_BUILD_IN_PROGRESS' })
      return { datasetReleaseId: args.datasetReleaseId, deleted: 1, storageDeletes: 0, deletedByTable: { datasetReleases: 1 }, deletedRelease: true, hasMore: false }
    }
    return { scanned: 0, orphans: 0, deleted: 0, isDone: true }
  }
  const result = await prune(run, parseOptions({ BETTERMAN_PRUNE_APPLY: 'true' }, now), { log: (line) => logs.push(JSON.parse(line)), retry: noPause })
  assert.deepEqual(result.pruned.map((r) => r.datasetReleaseId), ['remove'])
  assert.equal(result.selection.skipped.length, 2)
  assert.equal(calls.filter(([name, args]) => name === 'maintenance:deleteInactiveReleaseBatch' && args.datasetReleaseId === 'pinned-race').length, 1)
  assert.ok(!calls.some(([name, args]) => name === 'maintenance:deleteInactiveReleaseBatch' && args.datasetReleaseId === 'pinned-preview'))
  assert.ok(calls.some(([name]) => name === 'maintenance:cleanupOrphanContentBlobsBatch'))
  assert.ok(calls.some(([name]) => name === 'maintenance:cleanupOrphanManifestFilesBatch'))
  assert.deepEqual(calls.filter(([name]) => name === 'maintenance:cleanupOrphanDerivedCachesBatch').map(([, args]) => args.table), ['derivedSignatureCache', 'derivedLegacySignatures', 'manPageSymbols'])
  assert.ok(logs.some((entry) => entry.event === 'prune_skipped' && entry.datasetReleaseId === 'pinned-race'))
  assert.ok(!logs.some((entry) => entry.event === 'retry'))
})

for (const [table, sweep] of [
  ['manPageContentBlobs', cleanupOrphanBlobs], ['_storage', cleanupOrphanManifestFiles],
  ['manPageSymbols', (run, opts) => cleanupOrphanDerivedCaches(run, { ...opts, table: 'manPageSymbols' })],
]) {
  test(`${table} logs checkpoints, completion and failure with resumable cursors`, async () => {
    const logs = []
    let calls = 0
    const opts = { dryRun: true, startCursor: 'resume', retry: { ...noPause, attempts: 1 }, log: line => logs.push(JSON.parse(line)) }
    await sweep(async (_, args) => {
      assert.equal(args.cursor, calls === 0 ? 'resume' : `c${calls}`)
      calls++
      return { scanned: 1, orphans: 1, deleted: 0, isDone: calls === 51, continueCursor: `c${calls}` }
    }, opts)
    assert.ok(logs.some(e => e.event === 'sweep_progress' && e.table === table && e.pages === 50 && e.cursor === 'c50' && e.scanned === 50 && e.deleted === 0))
    assert.ok(logs.some(e => e.event === 'sweep_done' && e.table === table && e.pages === 51))
    logs.length = 0
    await assert.rejects(sweep(async () => { throw new Error('stop') }, opts), /stop/)
    assert.ok(logs.some(e => e.event === 'sweep_failed' && e.table === table && e.cursor === 'resume'))
  })
}

test('sweep-only selects one table, resumes it and never previews or deletes releases', async () => {
  const options = parseOptions({ BETTERMAN_PRUNE_SWEEP_ONLY: 'true', BETTERMAN_PRUNE_SWEEP: 'manPageSymbols', BETTERMAN_PRUNE_START_CURSOR: 'saved' }, now)
  const calls = []
  await prune(async (name, args) => {
    calls.push([name, args])
    return { scanned: 0, isDone: true }
  }, options, quiet)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'maintenance:cleanupOrphanDerivedCachesBatch')
  assert.deepEqual(calls[0][1], { table: 'manPageSymbols', cursor: 'saved', limit: 500, dryRun: true })
  assert.throws(() => parseOptions({ BETTERMAN_PRUNE_START_CURSOR: 'saved' }), /single sweep/)
  assert.throws(() => parseOptions({ BETTERMAN_PRUNE_SWEEP: 'typo' }), /Invalid sweep/)
})

// ci_contracts runs `pnpm ops:test` without installing packages; the fake-client test below covers the wiring there.
const sdkInstalled = await import('convex/browser').then(() => true, () => false)

test('runner wires one admin client with a fresh timeout per call and validates its settings', async () => {
  await assert.rejects(convexRunner({}), /CONVEX_DEPLOY_KEY/)
  await assert.rejects(convexRunner({ CONVEX_DEPLOY_KEY: 'prod:example|test-only' }), /CONVEX_URL/)
  const made = []
  class Client {
    constructor(url, options) { this.url = url; this.options = options; this.calls = []; this.signals = []; made.push(this) }
    setAdminAuth(key) { this.key = key }

    async function(name, componentPath, args) { this.calls.push([name, componentPath, args]); await this.options.fetch('https://example.convex.cloud', {}); return { ok: name } }
  }
  const run = await convexRunner({ CONVEX_URL: 'https://example.convex.cloud', CONVEX_DEPLOY_KEY: 'prod:example|test-only' }, { Client, fetch: async (_, init) => { made[0].signals.push(init.signal) } })
  assert.deepEqual(await run('maintenance:a', { x: 1 }), { ok: 'maintenance:a' })
  await run('maintenance:b', {})
  assert.equal(made.length, 1)
  assert.equal(made[0].url, 'https://example.convex.cloud')
  assert.equal(made[0].options.logger, false)
  assert.equal(made[0].key, 'prod:example|test-only')
  assert.deepEqual(made[0].calls, [['maintenance:a', undefined, { x: 1 }], ['maintenance:b', undefined, {}]])
  assert.equal(made[0].signals.length, 2)
  assert.ok(made[0].signals.every((signal) => signal instanceof AbortSignal))
  assert.notEqual(made[0].signals[0], made[0].signals[1])
})

test('persistent admin client calls internal functions without spawning CLI processes', { skip: sdkInstalled ? false : 'convex package not installed' }, async () => {
  const requests = []
  const run = await convexRunner({ CONVEX_URL: 'https://example.convex.cloud', CONVEX_DEPLOY_KEY: 'prod:example|test-only' }, {
    fetch: async (url, init) => {
      requests.push({ url, ...init, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ status: 'success', value: { scanned: 100 }, logLines: ['must not be printed'] }))
    },
  })
  assert.deepEqual(await run('maintenance:cleanupOrphanContentBlobsBatch', { cursor: 'saved', limit: 100, dryRun: true }), { scanned: 100 })
  await run('maintenance:previewInactiveReleases', { cursor: null })
  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, 'https://example.convex.cloud/api/function')
  assert.equal(requests[0].headers.Authorization, 'Convex prod:example|test-only')
  assert.equal(requests[0].body.path, 'maintenance:cleanupOrphanContentBlobsBatch')
  assert.deepEqual(requests[0].body.args, { cursor: 'saved', limit: 100, dryRun: true })
  assert.ok(requests[0].signal instanceof AbortSignal)
  assert.notEqual(requests[0].signal, requests[1].signal)
})

test('all sweeps request server maxima and reject a repeated cursor', async () => {
  for (const [sweep, maxima] of [[cleanupOrphanBlobs, [250]], [cleanupOrphanManifestFiles, [100]], [cleanupOrphanDerivedCaches, [500, 8, 500]]]) {
    const limits = []
    await sweep(async (_, args) => { limits.push(args.limit); return { scanned: 0, isDone: true } }, quiet)
    assert.deepEqual(limits, maxima)
    await assert.rejects(sweep(async () => ({ scanned: 1, isDone: false, continueCursor: 'same' }), { ...quiet, startCursor: 'same' }), /did not advance/)
  }
})

test('workflow exposes safe sweep selection and checkpoint inputs with protected URL', () => {
  const workflow = readRepositoryFile('.github/workflows/prune-releases.yml')
  assert.match(workflow, /sweep_only:\n(?:.*\n){1,3}\s+default: false/)
  assert.match(workflow, /sweep:\n(?:.*\n){1,3}\s+default: all/)
  assert.match(workflow, /start_cursor:/)
  assert.match(workflow, /CONVEX_URL: \$\{\{ vars\.CONVEX_URL \}\}/)
  for (const input of ['SWEEP_ONLY', 'SWEEP', 'START_CURSOR']) assert.ok(workflow.includes(`BETTERMAN_PRUNE_${input}:`))
})

for (const apply of [false, true]) for (const [sweep, names] of [
  ['all', ['cleanupOrphanContentBlobsBatch', 'cleanupOrphanManifestFilesBatch', ...Array(3).fill('cleanupOrphanDerivedCachesBatch')]],
  ['blobs', ['cleanupOrphanContentBlobsBatch']], ['manifests', ['cleanupOrphanManifestFilesBatch']],
  ...['derivedSignatureCache', 'derivedLegacySignatures', 'manPageSymbols'].map(table => [table, ['cleanupOrphanDerivedCachesBatch']]),
]) test(`sweep-only ${sweep} apply=${apply} calls exactly the selected tables`, async () => {
  const calls = []
  const options = parseOptions({ BETTERMAN_PRUNE_APPLY: String(apply), BETTERMAN_PRUNE_SWEEP_ONLY: 'true', BETTERMAN_PRUNE_SWEEP: sweep,
    ...(sweep !== 'all' ? { BETTERMAN_PRUNE_START_CURSOR: 'saved' } : {}) })
  await prune(async (name, args) => { calls.push([name, args]); return { scanned: 0, isDone: true } }, options, quiet)
  assert.deepEqual(calls.map(([name]) => name), names.map(name => `maintenance:${name}`))
  assert.ok(calls.every(([, args]) => args.dryRun === !apply && args.cursor === (sweep === 'all' ? null : 'saved')))
  if (names[0] === 'cleanupOrphanDerivedCachesBatch') assert.equal(calls[0][1].table, sweep)
})

test('rejects ignored, unsafe and empty resume inputs', () => {
  for (const env of [
    { BETTERMAN_PRUNE_SWEEP_ONLY: 'true', BETTERMAN_PRUNE_SWEEP_ORPHANS: 'false' },
    { BETTERMAN_PRUNE_SWEEP: 'blobs' },
    { BETTERMAN_PRUNE_APPLY: 'true', BETTERMAN_PRUNE_SWEEP: 'blobs' },
    ...['saved', 'null', '', '   '].map(cursor => ({ BETTERMAN_PRUNE_SWEEP: 'blobs', BETTERMAN_PRUNE_START_CURSOR: cursor })),
    ...['null', '', '   '].map(cursor => ({ BETTERMAN_PRUNE_SWEEP_ONLY: 'true', BETTERMAN_PRUNE_SWEEP: 'blobs', BETTERMAN_PRUNE_START_CURSOR: cursor })),
  ]) assert.throws(() => parseOptions(env), /sweep|cursor/i)
})

for (const sweep of [cleanupOrphanBlobs, cleanupOrphanManifestFiles, cleanupOrphanDerivedCaches]) test(`${sweep.name} defaults to safe dry run`, async () => {
  for (const dryRun of [undefined, true, false]) {
    await sweep(async (_, args) => { assert.equal(args.dryRun, dryRun !== false); return { scanned: 0, isDone: true } }, { ...quiet, retry: noPause, dryRun })
  }
})

for (const key of ['prod:example|fake\nsecret', 'fake-no-prefix-secret', 'prod:example|fake\0secret']) test(`invalid deploy key case ${JSON.stringify(key)} is rejected and redacted`, async () => {
  class Client { constructor() { assert.fail('must validate before constructing client') } }
  await assert.rejects(convexRunner({ CONVEX_URL: 'https://example.convex.cloud', CONVEX_DEPLOY_KEY: key }, { Client }), error => {
    assert.ok(!error.message.includes(key)); return /deploy.key.*format/i.test(error.message)
  })
  assert.ok(!describeError(new Error(`header ${key}`)).includes(key))
  const logs = []
  await assert.rejects(withRetry(async () => { throw new Error(`header ${key}`) }, { attempts: 2, pause: async () => {}, log: line => logs.push(JSON.parse(line)) }))
  assert.ok(logs.every(row => !row.error.includes(key)))
})

test('rejects deployment hostname mismatch before constructing client', async () => {
  await assert.rejects(convexRunner({ CONVEX_URL: 'https://other.convex.cloud', CONVEX_DEPLOY_KEY: 'prod:example|fake' }, {
    Client: class { constructor() { assert.fail('must validate hostname first') } },
  }), /deployment.*match/i)
})

test('describes timeout, network causes and HTML briefly', () => {
  assert.equal(describeError(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'The operation was aborted due to timeout')
  assert.match(describeError(new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) })), /fetch failed.*ECONNRESET/)
  const html = describeError(new Error(`Bad Gateway: <!DOCTYPE html><html>${'private upstream page '.repeat(1000)}</html>`))
  assert.ok(html.length < 600)
  assert.doesNotMatch(html, /<html>|private upstream/)
})

test('summary names only the work performed', async () => {
  const { formatSummary } = await import('./prune-inactive-releases.mjs')
  for (const sweep of ['blobs', 'manifests', 'manPageSymbols']) {
    const options = parseOptions({ BETTERMAN_PRUNE_SWEEP_ONLY: 'true', BETTERMAN_PRUNE_SWEEP: sweep })
    const result = await prune(async () => ({ scanned: 0, orphans: 0, deleted: 0, isDone: true }), options, quiet)
    const message = formatSummary(result, options)
    assert.match(message, /release.*not checked/i)
    assert.doesNotMatch(message, /would be pruned|sweep skipped/)
    assert.match(message, sweep === 'blobs' ? /Content blobs/ : sweep === 'manifests' ? /Manifest files/ : /Derived caches/)
  }
})

for (const realSDK of [false, true]) for (const scenario of ['502', '560', 'timeout', '401']) {
  test(`${realSDK ? 'SDK' : 'injected Client'} ${scenario} errors preserve retry and failure semantics`, { skip: realSDK && !sdkInstalled ? 'convex package not installed' : false }, async () => {
    let calls = 0
    const signals = []
    const logs = []
    class Client {
      constructor(_, options) { this.fetch = options.fetch }
      setAdminAuth() {}
      async function() {
        const response = await this.fetch('https://example.convex.cloud', {})
        if (!response.ok) {
          if (response.status === 560) throw new Error((await response.json()).errorMessage)
          throw new Error(await response.text())
        }
        return (await response.json()).value
      }
    }
    const run = await convexRunner({ CONVEX_URL: 'https://example.convex.cloud', CONVEX_DEPLOY_KEY: 'prod:example|synthetic' }, {
      ...(realSDK ? {} : { Client }),
      fetch: async (_, init) => {
        calls++; signals.push(init.signal)
        if (scenario === 'timeout') throw new DOMException('request timeout', 'TimeoutError')
        if (scenario === '560') return new Response(JSON.stringify({ status: 'error', errorMessage: 'RELEASE_DERIVED_BUILD_IN_PROGRESS' }), { status: 560 })
        if (scenario === '401') return new Response('Unauthorized', { status: 401 })
        return calls === 1 ? new Response('<html>Bad Gateway</html>', { status: 502 })
          : new Response(JSON.stringify({ status: 'success', value: { scanned: 0, isDone: true } }))
      },
    })
    const operation = cleanupOrphanBlobs(run, { retry: { attempts: 3, pause: async () => {} }, log: line => logs.push(JSON.parse(line)) })
    if (scenario === '502') { await operation; assert.equal(calls, 2); assert.ok(logs.some(row => row.event === 'sweep_done')) }
    else { await assert.rejects(operation); assert.equal(calls, scenario === '560' ? 1 : 3); assert.ok(logs.some(row => row.event === 'sweep_failed')) }
    assert.equal(new Set(signals).size, calls)
    assert.ok(signals.every(signal => signal instanceof AbortSignal))
    assert.equal(logs.filter(row => row.event === 'retry').length, scenario === '560' ? 0 : scenario === '502' ? 1 : 2)
  })
}

test('CLI exits nonzero after 401 retries and emits sweep_failed', { skip: !sdkInstalled ? 'convex package not installed' : false }, async () => {
  const { spawnSync } = await import('node:child_process')
  const preload = `import timers from 'node:timers/promises'; import { syncBuiltinESMExports } from 'node:module'; timers.setTimeout = async () => {}; syncBuiltinESMExports(); globalThis.fetch = async () => new Response('Unauthorized', { status: 401 });`
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/prune-inactive-releases.mjs'], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, CONVEX_URL: 'https://example.convex.cloud', CONVEX_DEPLOY_KEY: 'prod:example|synthetic', BETTERMAN_PRUNE_SWEEP_ONLY: 'true', BETTERMAN_PRUNE_SWEEP: 'blobs', BETTERMAN_PRUNE_START_CURSOR: undefined },
  })
  assert.equal(result.status, 1)
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(events.filter(row => row.event === 'retry').length, 9)
  assert.ok(events.some(row => row.event === 'sweep_failed' && /Unauthorized/.test(row.error)))
  assert.match(result.stderr, /Release pruning failed: Unauthorized/)
})


test('workflow unsets an omitted cursor before calling the strict driver', () => {
  const workflow = readRepositoryFile('.github/workflows/prune-releases.yml')
  assert.match(workflow, /if \[ -z "\$BETTERMAN_PRUNE_START_CURSOR" \]; then unset BETTERMAN_PRUNE_START_CURSOR; fi\n\s+pnpm convex:prune-releases/)
})
