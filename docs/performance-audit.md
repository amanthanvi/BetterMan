# BetterMan performance audit

Measurements began at `402a7410c1eb233e2296e8f98a8eb70a242f7d74` with a clean checkout.
The initial run of `pnpm perf:check` recorded 153 metrics before changes. Budgets,
fixtures and tolerances in the performance gate are unchanged. Measurements
below are local medians on Apple silicon, Node 26.5.0, pnpm 10.34.4, Next 16.4.5,
Chromium 156 and Python 3.14.11. Each trial used the original implementation
or isolated one change by holding the others constant. Counts are
per operation unless otherwise noted. Delays are injected, and gains from
different experiments cannot be added to estimate a production speedup.

## Integrated performance gate

The baseline and the combined code at `ebbb6386` passed all 153 measurements
with the same fixture digest and toolchain. Neither run reported a budget
failure or warning. Both reported the same version drift from the benchmark
pins, Next 16.4.5 vs 16.4.3 and Convex 1.49.0 vs 1.48.0.

The standard manual's HTML shrank from 55,500 to 53,420 bytes. Its compressed
JavaScript grew from 18,951 to 19,169 bytes. The home, search and section
pages added 208–290 compressed JavaScript bytes each. The manual's largest
contentful paint measured 120 → 100 ms in this run. The repeated trials below
give a better estimate of timing. The standard fixtures' request and document
counts were unchanged. The targeted trials exercise larger and colder cases.

In the final stress run, the median gap between first and largest contentful
paint was 0 ms in both 16× CPU runs and with a 650 ms font delay. The same
100 ms gate rejected the deliberately late client-rendered control at 1,204 ms.

## Opening a manual

Search, the palette, section and package lists, and recent or bookmarked pages
now navigate to a manual as a document. App Router links used to request the
HTML twice, first as a server component and then as a document. Turning off
prefetch alone left the second request. Other routes still use the router.

| From | Original | Direct link |
| --- | ---: | ---: |
| Section 1 | 204.5 ms | 109.3 ms |
| Search | 199.9 ms | 108.5 ms |
| Command palette | 198.2 ms | 110.7 ms |
| Package | 198.7 ms | 105.4 ms |
| Recent pages | 186.3 ms | 107.2 ms |
| Search while typing | 199.2 ms | 107.0 ms |

For each row, use seven fresh Chromium contexts at 1366 × 900 with the seeded
production build, block service workers and hold each manual request for 80 ms.
Time the click to document commit. All 42 clicks dropped from two requests to
one. Before the click, section 1 alone had requested ten manuals (50,681 encoded
bytes). None of the six flows prefetched a manual after the change. Without the
delay, search took 28 → 13 ms and section 1 took 29 → 8 ms.

Pending feedback still matters during a real network wait. Browser Stop has no
portable cancellation signal, so the hint can persist until Escape, input, a
new click or page restoration. Retries, modified clicks, keyboard navigation,
back navigation and going offline are covered separately.

## Reader work

Use the same server-rendered manual and production assets in a fresh context
for each trial. Alternate arms nine times per fixture and CPU rate, with fonts
served locally. Inputs are the golden tar and ls pages, the installed ssh manual,
and the large bash and curl sources from `19d20ea1` under
`ingestion/tests/fixtures/roff`. Reader timing begins at navigation. Find
timing covers synchronous work on the first query. CPU throttling at 4× is a
stress case.

| Manual | First contentful paint | Paint at 4× | Blocking time at 4× | Main-thread time at 4× |
| --- | ---: | ---: | ---: | ---: |
| curl | 100 → 56 ms | 380 → 192 ms | 318 → 68 ms | 554 → 492 ms |
| bash | 56 → 52 ms | 180 → 156 ms | 46 → 25 ms | 224 → 216 ms |
| tar | 56 → 48 ms | 216 → 164 ms | 90 → 52 ms | 247 → 253 ms |
| ssh | 48 → 36 ms | 200 → 148 ms | 76 → 36 ms | 233 → 223 ms |
| ls | 36 → 32 ms | 136 → 120 ms | 45 → 23 ms | 165 → 169 ms |

These are the combined reader changes. Blocking time sums the portion of
each observed startup task beyond 50 ms. No layout shift was recorded. The
longest frame after startup on curl at 4× fell from 155 to 43 ms. On bash
the first Find took 14.4 → 7.9 ms at ordinary speed and 38.2 → 19.3 ms at 4×.
The ordinary-speed ls and ssh trials were repeated in isolation.

The JavaScript heap showed no consistent reduction. At 4×, the median
snapshot after startup fell from 3,098 to 2,934 KiB on curl and rose from
2,754 to 2,821 KiB on bash. Those snapshots exclude native DOM memory.

- Removing plain text spans took bash from 21,863 to 11,279 elements. On its own
  it cut the first Find for “shell” from 39.7 to 27.8 ms at 4×. Traversing
  siblings directly on the original markup took 24.2 ms. All 690 matches remain.
- With lighter markup held constant, six interleaved rounds on curl at 4×
  measured 356 ms to first paint without list staging, 200 ms for 10+ items,
  252 ms for 20+ and 202 ms using a 2,000 px height threshold. On tar those
  figures were 194, 168, 184 and 186 ms. The 10-item rule costs about 5 ms
  of extra total work on tar. It gives the browser the first frame, then
  reveals one list per frame. A jump finishes the remaining lists together.
- The footer shows the dataset date immediately. Deferring relative time
  formatting brought reader readiness forward by 14–18 ms at 4×. It saved about
  4 ms at native speed, with little effect on total CPU. A short page may show
  the text change after paint.
- One guard avoids resetting every command button. On curl, toggling the
  composer fell from 811 DOM mutations to 4 and from 1.6 to 0.6 ms. With
  3,009 synthetic options it fell from 12.3 to 2.2 ms.

List staging runs only on a new visit with JavaScript and no
fragment. Reload, Back and fragment loads use full list layout. Print stays
independent. If the reader has scrolled while the script downloads, the
first animation frame restores the full lists. Across 12 delayed-script
checks the same text remained visible and the anchor moved at most 2 px.
At 390 and 1366 px, Chromium, Firefox and Playwright WebKit matched
the control on 48 restoration checks. Another 72 checks covered deep links,
Find, the G key and scrolling to the end. None showed jumps on the way back.
On mobile Chromium one ssh paragraph wrapped a line shorter after span
removal. Text, IDs and print heights matched. Playwright WebKit does not cover Safari hardware.

## Search and backend reads

On a cache miss, prefix search uses distinct ranked pages and the extra result needed
for pagination. When they fill the window, no description can outrank them.
Symbol lookups still run. A cold query against the performance fixture extended
with 40 prefix matches, 30 other pages and exact symbols read 43 → 19 documents
in the palette, 44 → 20 on the home page and 54 → 30 in full search. Sparse
queries still use descriptions. Independent replay found no output differences
in 17,500 cases including aliases, duplicates, language fallback and cap windows.

For the following tests, use the production Next server against a local
Convex test fixture. Give each cold request a new lookup key for the same
fixture page. Take nine samples after a warm-up. Measure time to the first byte
over loopback, then with 45 ms of extra latency per Next-to-Convex call.
The added delay isolates dependencies between reads. Production latency and traffic
shares are unknown.

| Request | Loopback | With delay | Documents read |
| --- | ---: | ---: | ---: |
| Package, first 100 pages | 9.4 → 9.0 ms | 58 → 59 ms | 204 → 102 |
| Alternate provider | 11.8 → 9.9 ms | 168 → 106 ms | 11 → 11 |
| German translation | 10.3 → 8.7 ms | 111 → 61 ms | 14 → 14 |
| French, translated release lacks page | 12.1 → 10.6 ms | 121 → 64 ms | 26 → 26 |
| Brazilian Portuguese, no release | 11.6 → 9.7 ms | 119 → 63 ms | 24 → 24 |

- Metadata can share the request's first package page. The two calls already
  overlapped. The benefit is fewer reads. Later pages keep both calls so
  metadata still uses the first version when a package spans versions.
- Alternate providers must pass the existing proof before either expensive
  lookup starts. Invented selectors still stop at one query and two documents.
- Translated pages can read related links in parallel. The cache keys use both
  release IDs. An English fallback must prove the miss came from the expected
  language release. Mixed or unproven results remain private. Cold translated
  aliases and misses spend an extra query and three documents on links they
  discard. They can finish before the links return. A repeat of a translated
  page made no backend calls in either build.
- The 200 matched request pairs had the same main content after excluding an
  empty React loading marker. Status, redirects, cache headers, descriptions
  and robots metadata also matched. Differences of a few milliseconds on
  loopback are inconclusive. The isolated provider trial showed 10.8 → 10.9 ms
  locally and 152 → 108 ms with delay.

### Explaining a command

The same fixture included compact availability summaries for the manuals.
The HTML page reads those in the explanation transaction. The JSON endpoint
retains its own 66-document ceiling. The HTML query adds at most four summary
lookups. Each reads at most one document on valid data. A duplicate can cause
a second read. In that case only that manual loses its cells. A rate-limit
check still runs first. Neither response may be cached.

| Command | Backend calls | Documents | Loopback | With delay |
| --- | ---: | ---: | ---: | ---: |
| Archive example | 3 → 2 | 12 → 9 | 11.4 → 9.6 ms | 163 → 110 ms |
| Find and remove pipeline | 5 → 2 | 24 → 15 | 14.2 → 9.8 ms | 169 → 115 ms |
| Four manuals with flags | 6 → 2 | 28 → 16 | 13.7 → 10.1 ms | 171 → 115 ms |
| Git subcommand | 3 → 2 | 11 → 8 | 10.0 → 8.7 ms | 158 → 111 ms |
| No options | 2 → 2 | 3 → 3 | 7.2 → 7.9 ms | 110 → 107 ms |

All 100 pairs of explanation sections matched byte for byte, including the
warm-ups. The calls include the limiter. The document counts come from the
fixture's database instrumentation. In a separate check on the seeded local
Convex server, median time to first byte for `tar -c` fell from 13.86 to
10.09 ms. Plain `tar` also fell from 10.09 to 8.63 ms. Each had 11 timed
requests after a warm-up. All 24 section pairs matched. Treat differences
this small as noisy. Invalid summaries drop the affected cells while
preserving definitions. [The contract](explain-contract.md)
describes page order and limits. The release workflow updates Convex before
Next. Keep that order for the new page query and fallback release IDs.

### Updating the flag index

A flag keeps its top 16 candidates. If the new page misses the cutoff, the
same objects can remain in exactly the same order. Checking length and identity
skips an unnecessary patch without serializing both arrays. Rank changes or
withdrawals still update the row. Removing the length test left a withdrawn
last candidate in the index.

| Synthetic backfill | Document writes | MiB written |
| --- | ---: | ---: |
| 240 pages sharing common flags | 2,461 → 814 | 17.25 → 3.79 |
| 400 mixed pages | 1,781 → 1,526 | 28.07 → 24.46 |
| 96 pages with many spellings | 4,729 → 2,089 | 170.07 → 64.49 |

These are Convex test-runtime transaction counters at four pages per batch.
Final state digests matched for all three completed cases. Actual savings
depend on the distribution of shared flags. Peak transaction size did not
improve. A synthetic input with roughly 26 spellings per option still exceeds
the read limit in both versions. Production billing was not measured.

## License list

Test with a production build and a local fixture of generated package and
manifest records. Add 40 ms plus transfer at 50 MB/s to storage reads. A
visible list is measured one animation frame after list rows have rectangles.
After a warm-up, use nine fresh contexts against a warm server. For each
cold case use five server restarts. Timings are in milliseconds at ordinary
CPU speed. Package counts describe the full synthetic releases. Fedora and
Debian show the first 200 rows initially. The other three show the full
list. The “Route alone” column isolates sending the list in the initial HTML.

| Packages | Warm original | Route alone | Warm combined | Cold original | Cold combined |
| --- | ---: | ---: | ---: | ---: | ---: |
| Arch (3,714) | 383 | 179 | 98 | 385 | 182 |
| Fedora (9,970) | 342 | 138 | 39 | 343 | 171 |
| Alpine (2,600) | 368 | 150 | 66 | 369 | 154 |
| Ubuntu (220) | 340 | 72 | 28 | 343 | 86 |
| Debian (17,323) | 63 | 47 | 46 | 342 | 82 |

- Moving the route outside the home loading boundary puts the list in the
  initial HTML, also making it readable without JavaScript. The filter picks
  up typing before hydration. There is a tradeoff. Arch cold time to first
  byte rose from 6 to 98 ms. At 4× its warm list appeared at 224 instead of
  567 ms, but the load event moved from 205 to 385 ms. Slow storage can
  narrow the gain. Vercel's remote cache can have different timing from
  the local server.
- A detached manifest has an immutable URL. Cache only warning names and any
  small manifest already needed inline. Over 33 requests the server fetched the Fedora
  manifest (2,430,953 bytes) once instead of 33 times. Median warm API time on
  loopback fell from 11.88 to 6.32 ms. All four measured API responses matched
  byte for byte. A different URL starts a new entry.
- Removing two elements per package took Arch from 22,695 to 15,267 elements.
  In seven 4× trials with only the row edit, task time fell from 678 to
  549 ms. Clearing the filter took 339 → 305 ms of elapsed time and
  339 → 306 ms of main-thread work. Paginated releases keep the existing
  200-row initial window. Screenshots matched at 390
  and 1,366 px, as did 180 edge-case layout comparisons. The truncated name
  relies on the button's flex layout.

## Archive processing

Cache and SQLite timings measure elapsed time. Translation, scanning and
HTML parsing timings measure process CPU time. A full distribution rebuild
also spends time on downloads, decompression, mandoc and uploads.

| Workload | Original | Revised |
| --- | ---: | ---: |
| One eviction, 2,000 cached packages | 9.96 ms | 3.57 ms |
| Write 600 prepared pages to SQLite | 146.27 ms | 67.77 ms |
| Replay those 600 pages | 95.12 ms | 73.77 ms |
| SQLite file | 12.02 MiB | 10.02 MiB |
| Worker transfer for 28 different pages | 423,945 B | 320,456 B |
| Resolve translated sources, 224 paths | 408.18 ms CPU | 208.17 ms CPU |
| Check roff syntax, 320 installed manuals | 212.36 ms CPU | 118.14 ms CPU |
| Parse mandoc HTML, 512 installed manuals | 1,789.44 ms CPU | 1,395.36 ms CPU |

- Eviction keeps the lock, in-flight protection and age order. One scan with
  directory entries beat the simpler one-pass glob (4.81 ms). Use 35 individual
  evictions, keeping the oldest entry in flight. Over 20 checks on that cache
  the median fell from 198 to 69 ms. Independent randomized replay covered 400
  caches.
- For the spool, cycle 28 non-alias golden pages through 600 writes and replay
  nine times. A shallow mapping alone took 79.25 ms to write. Bounding worker
  text alone took 131.20 ms. The serialized upload digests matched. Keep 241
  normalized characters for a 240-character snippet. Cutting at 240 lost a
  boundary space when the description was empty. Independent rechecks covered
  over 660,000 snippet cases.
- For translations, alternate eight pairs using seven German source bodies
  repeated at 32 distinct sets of paths in one archive. The last resolution
  already returned the checked body, including a same-route alias target.
  The independent replay used 655 routes and reduced resolutions from
  1,369 to 774 with identical output. The English pipeline can acquire
  another provider between passes and keeps its reread.
- For the scanner compare process CPU over 13 pairs without a resolver. Also
  compare returned bytes, failures and include order with the resolver enabled.
  Guards for request strings and single syntax states alone captured 57% of
  the saving. The full change also avoids rebuilding controls and escape byte
  strings on every line.
- For HTML parsing alternate nine rounds on the same input. The literal guards
  alone took 1,681 ms for 512 manuals. Testing siblings before costly option
  checks, inspecting direct children for nested tags and comparing heading IDs
  directly brought that to 1,395 ms. The historical pair took 220 → 176 ms.
  Serialized results matched across 1,554 examples, plus 1,044 manuals in an
  independent replay.

## Decisions by pass

Each retained change had an independent review of its measured benefit,
compatibility, maintenance cost and simpler alternatives. Discovery stopped
at five passes. A pass can include work reviewed or committed later.

| Pass | Verified work | Discarded or deferred |
| --- | --- | --- |
| 1 | Navigation, reader markup, Find, composer, prefix reads, eviction and spool | Incremental Explain byte counts saved under 2 ms on unusually long input. Extending block wrappers changed margins and scroll positions. |
| 2 | License manifest reuse, fewer package elements and parser guards | Batching index lookups saved 55 ms on a monthly path. Additional option CSS saved 1–4 ms and added bytes to every page. |
| 3 | Initial license HTML with early typing support, idle date formatting, narrower list layout | Permanent list containment shifted deep jumps by up to 8,515 px. Revealing everything together caused a 193 ms frame. Prefetch and rate-limit shortcuts risked incorrect data or excess work. |
| 4 | Package and translated reads, provider proof, parser and scanner loops, translation bodies, flag writes | Bookmark formatting did not advance paint. Parallel blob storage pushed a memory proxy to 62.6 MiB against a 64 MiB limit. Larger backfill batches hit transaction limits. A budgeted variant complicated rollback and overcounted progress after resumption. |
| 5 | Explain portability reuse | Parallel database reads saved about 0.1 ms for the first hit and no repeatable time on flag search. Changing stored document encoding saved under 2 ms per large cold read and required migration. |

### Remaining opportunities

- Measure cold provider and language request shares, backend latency and
  alias/miss rates before estimating aggregate traffic savings. The search
  concurrency trials used a real local Convex backend, seven runs of 151
  samples per case and a 15-page seed. Maximum result fan-out remains untested.
- Measure flag backfill job sizes and frequency before revisiting batching.
  A safe design needs exact progress on pause, restart and rollback.
- Check slow-device scrolling and early interaction on real phones. Local
  browser engines and CPU throttling cover only a subset of those conditions.

## Rechecking

Start from a clean checkout with the [project toolchain](../AGENTS.md).
Keep a copy of `.perf-results/measurements.json` from each revision. Run
`pnpm perf:check` on the base and `pnpm perf:check --stress` on the change.
The stress run adds two 16× CPU trials, delayed fonts and a deliberately late
client-rendered control. Use the same tool versions on both sides.

Run `pnpm next:lint`, `pnpm next:grammar`, `pnpm next:test`,
`pnpm convex:typecheck`, `pnpm convex:test`, `pnpm ingest:lint`,
`pnpm ingest:test` and `pnpm ops:test`. The
[local verification instructions](../.agents/skills/verify-betterman/SKILL.md)
cover the seeded production build and browser suite. The performance gate
uses different fixtures from the larger targeted trials above.
