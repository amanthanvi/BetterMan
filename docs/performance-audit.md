# BetterMan performance audit

Measurements began at `402a7410c1eb233e2296e8f98a8eb70a242f7d74` with a clean checkout.
The initial run of `pnpm perf:check` recorded 153 metrics before changes. Budgets,
fixtures and tolerances in the performance gate are unchanged. Measurements
below are local medians on a physical Mac with an Apple M5 Max, Node 26.5.0, pnpm 10.34.4, Next 16.4.5,
Chromium 156 and Python 3.14.11. Each trial used the original implementation
or isolated one change by holding the others constant. Counts are
per operation unless otherwise noted. Delays are injected, and gains from
different experiments cannot be added to estimate a production speedup.

Production Web Analytics for seven complete UTC days, December 13–19, 2026,
showed that manuals accounted for most recorded pageviews. Package listings
were next. The license list saw little traffic. This supports prioritizing
the reader. The sample includes automated activity and misses visits without
a beacon. It cannot establish human usage, cache hit rates or user latency.
The Mac supplies hardware timings. The iOS simulator supplies interaction
and layout evidence.

## Integrated performance gate

The baseline and the combined code at `15f4fccb` passed all 153 measurements
with the same fixture digest and toolchain. Neither run reported a budget
failure or warning. Both reported the same version drift from the benchmark
pins, Next 16.4.5 vs 16.4.3 and Convex 1.49.0 vs 1.48.0.

The standard manual's HTML shrank from 55,500 to 53,420 bytes. Sharing
storage helpers brought the reader back down from an intermediate 19,169
gzip bytes to 18,940, compared with 18,951 originally. Across all nine
languages the savings were 11–40 bytes. Home, search and section added
149, 126 and 208 gzip bytes respectively. The manual's largest
contentful paint measured 120 → 104 ms in this run. The repeated trials below
give a better estimate of timing. In the gate, translated pages and English
fallbacks each dropped from four backend calls to three. Document counts
fell from 17 to 15 and 29 to 25 respectively. The targeted trials exercise
different fixtures, including larger and colder cases.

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

After consolidating storage reads, another nine pairs per manual at 4×
measured curl paint at 392 → 216 ms and bash at 184 → 156 ms. Match counts
were unchanged and layout shift was zero. A replay of 360 storage operations
matched the original. For 240 bookmark toggles on a full list, storage reads
fell from 480 to 240 and median elapsed time from 19.39 to 10.49 ms per batch.

A separate 90-run comparison measured live memory after garbage collection
at 4×. Sum the JavaScript, Blink and backing storage counters from Chromium's
`Runtime.getHeapUsage` per run, then take the median. These counters exclude
other process and GPU memory. JavaScript alone was mixed, including an
increase of 22 KiB on bash, while the sum fell for all five manuals.

| Manual | Original KiB | Revised KiB |
| --- | ---: | ---: |
| curl | 22,137 | 19,723 |
| bash | 9,356 | 8,014 |
| tar | 7,908 | 7,402 |
| ssh | 6,452 | 6,148 |
| ls | 4,472 | 4,313 |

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
removal. Text, IDs and print heights matched.

An iOS 26.5 simulator running Safari verified bookmark persistence through
refresh, removal, Find and the `ls` option fragment. The test replayed
production HTML and assets on loopback because the production policy
upgrades HTTP subresources to HTTPS. On a 270-option fixture, a swipe
settled before the 38-second script delay ended. The 740 × 1,290 pixel
reading area was identical before and after the script arrived. This checks
interaction and scroll position. Hardware latency and mobile TLS were outside
the replay.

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
The added delay isolates dependencies between reads. A short sample of
server invocations included automated traffic and missed cache hits. It
cannot establish how often readers encounter each cold path.

| Request | Loopback | With delay | Documents read |
| --- | ---: | ---: | ---: |
| Package, first 100 pages | 9.4 → 8.4 ms | 58 → 59 ms | 204 → 102 |
| German translation | 10.3 → 7.6 ms | 111 → 62 ms | 14 → 12 |
| French, translated release lacks page | 12.1 → 9.3 ms | 121 → 65 ms | 26 → 22 |
| Brazilian Portuguese, no release | 11.6 → 8.8 ms | 119 → 64 ms | 24 → 21 |
| Translated alias | 6.5 → 5.9 ms | 59 → 59 ms | 4 → 4 |
| Translated miss | 17.4 → 14.6 ms | 171 → 168 ms | 13 → 13 |

- Metadata can share the request's first package page. The two calls already
  overlapped. The benefit is fewer reads. Later pages keep both calls so
  metadata still uses the first version when a package spans versions.
- Translated canonical pages read related links in the transaction that resolved
  the page. A speculative lookup cost three extra reads on aliases and misses,
  so it was dropped. Older backends and special providers still load links
  separately. The cache keys use both release IDs. An English fallback must
  prove the miss came from the expected language release. Mixed or unproven
  results remain private. Warm translated pages made no backend calls.
- Across 200 matched requests, status, redirects, cache headers, descriptions
  and robots metadata matched the original. All 200 main bodies matched the
  previous reader build with the lighter markup. Differences of a few
  milliseconds on loopback are inconclusive.

### Why package redirects wait for the page lookup

Two packages can share a route while one provides a manual and the other
redirects. Fetching related links as soon as the package was verified cut
time to first byte on the alternate page from 164 to 111 ms with the same
45 ms delay. Redirects discarded those links. The final code waits for a
confirmed page on package-specific requests. Ordinary English requests
still read the page and links together.

| Cold request | Original document reads | Speculative | Final |
| --- | ---: | ---: | ---: |
| Alias-only route, `acosf(3)` from `other-doc` | 7 | 9 | 7 |
| Redirect on a route that also has a real manual | 6 | 10 | 6 |
| Alternate manual | 11 | 11 | 11 |
| Unknown provider | 2 | 2 | 2 |

The comparison covered 100 primary requests per build, including the
ordinary English control and warm-ups, plus 20 separate warm-cache probes.
Across the primary requests, final document counts, status, redirects,
cache headers, descriptions and robots metadata matched the original.
Main HTML matched the revised reader in every case.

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
describes page order and limits. During a mixed release the HTML page uses
the original queries only if Convex reports the new function is missing.
Timeouts, limits and other errors do not trigger a second explanation.
All four combinations of original and revised Next and Convex builds
preserved explanation sections, cells, translations and redirects on the
seeded local releases.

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
After a warm-up, the original and route-only trials used nine fresh contexts
against a warm server. The final trials used 11 alternating pairs against
the script-free implementation at `8d9f837d`. For each
cold case use five server restarts. Timings are in milliseconds at ordinary
CPU speed. Package counts describe the full synthetic releases. Fedora and
Debian show the first 200 rows initially. The other three show the full
list. The “Route alone” column isolates sending the list in the initial HTML.
The warm trials used cached manifests. The revised cold trials used the
warning index where available.

| Packages | Warm original | Route alone | Warm combined | Cold original | Cold combined |
| --- | ---: | ---: | ---: | ---: | ---: |
| Arch (3,714) | 383 | 179 | 44 | 385 | 57 |
| Fedora (9,970) | 342 | 138 | 41 | 343 | 57 |
| Alpine (2,600) | 368 | 150 | 39 | 369 | 50 |
| Ubuntu (220) | 340 | 72 | 31 | 343 | 84 |
| Debian (17,323) | 63 | 47 | 49 | 342 | 82 |

For new large Arch, Fedora and Alpine manifests, ingestion records only the
warning names needed by the list. Isolating this change with five cold
restarts per distribution removed one manifest download on each of those
paths. This trial isolated the warning index before adding the text list
for readers with JavaScript turned off.
First byte and list appearance are distinct milestones.

| Cold request | Original shell, first byte | Initial HTML, first byte | Indexed HTML, first byte | List visible, initial → indexed |
| --- | ---: | ---: | ---: | ---: |
| Arch | 6.4 ms | 100.5 ms | 29.0 ms | 183.4 → 104.9 ms |
| Fedora | 6.1 ms | 139.1 ms | 29.5 ms | 174.6 → 68.3 ms |
| Alpine | 5.9 ms | 80.7 ms | 23.0 ms | 153.7 → 86.6 ms |

- Moving the route outside the home loading boundary puts the list in the
  initial HTML, also making it readable without JavaScript. The filter picks
  up typing before hydration. The original shell hid the list without
  JavaScript. The server now waits for a consistent release before sending
  headers so it can still return a real HTTP 307 during repeated promotions.
  The final Arch page sent its first byte in 28.1 ms. At 4× the warm Arch
  list appeared in 119 ms instead of 567 ms, with the load event at 204 ms
  versus 205 ms. Remote storage and edge caches can change the timings.
- With scripts off, the initial list shows names, versions and warnings.
  The manifest opens normally. Filtering, selection and pagination are hidden.
  The first script-free version added 11,383 compressed bytes on Arch.
  The final version uses one set of labels with native buttons. The buttons
  disappear when scripting is off. Keeping repeated row styles in the
  route's stylesheet reduced decoded HTML from 1,585,329 to 779,272 bytes.
  All five distributions sent less HTML with both gzip and Brotli.
- The index is optional and capped at 4,096 names and 64 KiB of JSON.
  Existing releases and over-limit indexes use the cached download. All
  165 matched API responses agreed after normalizing the test origin.
  All five distributions worked without scripts and retained early typing.
  A 905,153-byte manifest on local Convex also preserved selectable notices,
  disabled rows and the v1 responses across mixed versions. The detached
  row uses its existing JSON field for an array. The original functions
  and schema could be restored unchanged with indexed data still active.
  The [rollback test](runbooks/multi-distro-ops.md#license-manifests-and-rollback)
  also replayed the original release declaration successfully.
- A detached manifest has an immutable URL. Cache only warning names and any
  small manifest already needed inline. Over 33 requests the server fetched the Fedora
  manifest (2,430,953 bytes) once instead of 33 times. Median warm API time on
  loopback fell from 11.88 to 6.32 ms. All four measured API responses matched
  byte for byte. A different URL starts a new entry. In a separate production
  build, the HTML and API routes had distinct entries. On three unindexed
  releases, each route downloaded its file once. Both versions reused the
  six entries after a server restart. Aging just those entries by two hours
  caused six background downloads with hourly revalidation and zero with
  the immutable cache. Eviction can still cause a cold read.
- Removing two elements per package took Arch from 22,695 to 15,267 elements
  in the initial experiment. In seven 4× trials, task time fell from 678 to
  549 ms. Clearing the filter took 339 → 305 ms of elapsed time and
  339 → 306 ms of main-thread work. Paginated releases keep the existing
  200-row initial window. Screenshots matched at 390
  and 1,366 px, as did 180 edge-case layout comparisons.

### Keeping one accessible license list

These paired measurements isolate the final list changes against the
two-list implementation. Times are in milliseconds. Transfer is the
browser's encoded HTML size. The 200-row Fedora window shows the cost
on shorter lists.

| Fixture | Transfer, bytes | Visible on Mac | Visible at 4× | Main-thread time at 4× | Blocking at 4× |
| --- | ---: | ---: | ---: | ---: | ---: |
| Arch | 48,354 → 33,497 | 105.9 → 43.6 | 241 → 119 | 681 → 371 | 158 → 13 |
| Alpine | 36,799 → 26,030 | 72.0 → 39.3 | 236 → 181 | 558 → 344 | 117 → 10 |
| Fedora | 41,382 → 40,061 | 39.9 → 41.0 | 174 → 174 | 290 → 291 | 6 → 6 |

Seven more pairs per distribution used 4 Mbps down, 1 Mbps up and 45 ms
latency in Chromium. Counting the document and same-origin assets together,
including 750 extra bytes of CSS, the median encoded size on Arch fell from
311,141 to 297,023 bytes. The list appeared in 489 → 452 ms at ordinary
speed and 608 → 482 ms at 4×. Alpine saved 10,029 bytes at ordinary speed.
The three shorter lists saved 369–575 bytes each. Layout shift matched
the control for every distribution.

The smaller HTML alone delayed paint on a throttled CPU. Applying
`content-visibility` to every row roughly doubled Arch task time. Instead
the browser can defer layout for groups of 100. Keeping the first group and
the final two at full height fixed a 121 px shortfall when scrolling to
the end in Firefox and WebKit. At 390 and 1,366 px the three engines reached
the last row within 1 px, and keyboard selection and filtering worked.
Enabled Chromium screenshots matched the earlier version byte for byte.

In seven alternating pairs, clearing a five-match filter to restore all
3,714 Arch rows took 92 → 23 ms from input to the second animation frame
and 322 → 53 ms at 4×. Main-thread work through the next 350 ms fell from
98 → 27 ms and 341 → 62 ms. Narrowing the list was mixed, 15 → 27 ms at
ordinary speed and 33 → 20 ms at 4×.

Jumping more than two list heights per frame in Firefox sometimes reached
a group before its rows were available to hit testing. The next frame
resolved them. At both widths all three engines found rows in order at 81
positions with two frames per jump. Firefox also found a row on every
frame at 481 smaller steps through the full list.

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

### Release-scale verification

Use a local sink that serializes the real publisher's batches. Compare
declarations, package and license data, aliases and every page after excluding
generated IDs, timestamps and the parser source fingerprint. The payloads
matched. As on other parser upgrades, the fingerprint change suppresses
first-observed version marks across the version boundary. These trials omit
network upload, remote writes and activation.

- All 447 eligible macOS manuals parsed. Over nine alternating pairs the
  median elapsed time fell from 2.051 to 1.837 s and process plus child CPU
  from 6.143 to 5.631 s. The spool fell from 13,041,664 to 10,047,488 bytes.
- The complete Romanian Debian translation produced 1,998 pages, 983 aliases
  and 29 notices. Source resolutions fell from 5,991 to 3,993. The single
  warm pair took 11.94 → 11.42 s, too little evidence for a timing estimate.
- Two full Alpine pairs ran offline in opposite orders on the same 4,532
  verified APKs and pinned SPDX archive. Use a fresh extraction workspace,
  four parse workers and four local serialization workers per run. Elapsed
  time fell from 463.10 to 350.68 s and from 478.07 to 354.14 s. Median
  CPU fell from 833.35 to 675.75 s and the SQLite spool shrank from
  1,046,581,248 to 804,601,856 bytes. These runs shared the Mac with other
  local work. Both orders showed a gain, with limited evidence for its
  exact size.
- All four runs agreed on 43,129 page rows (41,920 canonical), 16,945
  canonical aliases, 4,498 license records and 24 command-owner checks.
  The same 90 parse rejections and 27 missing sources fell within the 2%
  gate. A [separate fallback rehearsal](roadmap/b2-alpine-evidence.md#pinned-indexes-and-apks-native-integrity-chain)
  recovered 62 uncached APKs including the six missing from the initial
  sample. The declaration differed only in the fallback URL, release ID
  and timestamp. The offline timings exclude network recovery.
- Holding a rejected catalog's traceback open reproduced a locked ownership
  index on retry. Explicitly closing the SQLite connection now permits the
  retry while the exception is still live. The full ingestion suite emitted
  no resource warning.

## Decisions by pass

Each retained change had an independent review of its measured benefit,
compatibility, maintenance cost and simpler alternatives. Discovery stopped
at five passes. A pass can include work reviewed or committed later.
Follow-up validation replaced speculative translation reads, bounded license
warnings, checked mixed versions and reduced reader storage work.

| Pass | Verified work | Discarded or deferred |
| --- | --- | --- |
| 1 | Navigation, reader markup, Find, composer, prefix reads, eviction and spool | Incremental Explain byte counts saved under 2 ms on unusually long input. Extending block wrappers changed margins and scroll positions. |
| 2 | License manifest reuse, fewer package elements and parser guards | Batching index lookups saved 55 ms on a monthly path. Additional option CSS saved 1–4 ms and added bytes to every page. |
| 3 | Initial license HTML with early typing support, idle date formatting, narrower list layout | Permanent list containment shifted deep jumps by up to 8,515 px. Revealing everything together caused a 193 ms frame. Prefetch and rate-limit shortcuts risked incorrect data or excess work. |
| 4 | Package and translated reads, parser and scanner loops, translation bodies, flag writes | Speculative provider lookups wasted reads on redirects. Bookmark formatting did not advance paint. Parallel blob storage pushed a memory proxy to 62.6 MiB against a 64 MiB limit. Larger backfill batches hit transaction limits. A budgeted variant complicated rollback and overcounted progress after resumption. |
| 5 | Explain portability reuse | Parallel database reads saved about 0.1 ms for the first hit and no repeatable time on flag search. Changing stored document encoding saved under 2 ms per large cold read and required migration. |

### Remaining opportunities

- Measure cold provider and language request shares, backend latency and
  alias/miss rates before estimating aggregate traffic savings. The search
  concurrency trials used a real local Convex backend, seven runs of 151
  samples per case and a 15-page seed. Maximum result fan-out remains untested.
- Measure flag backfill job sizes and frequency before revisiting batching.
  A safe design needs exact progress on pause, restart and rollback.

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
