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

The baseline and the combined code at `da483257` passed all 153 measurements
with the same fixture digest and toolchain. Neither run reported a budget
failure or warning. Both reported the same version drift from the benchmark
pins, Next 16.4.5 vs 16.4.3 and Convex 1.49.0 vs 1.48.0.

The standard manual's HTML shrank from 55,500 to 53,420 bytes. Sharing
storage helpers brought the reader back down from an intermediate 19,169
gzip bytes to 18,940, compared with 18,951 originally. Across all nine
languages the savings were 11–40 bytes. Home, search and section added
149, 126 and 208 gzip bytes respectively. Largest contentful paint was
120 ms for the manual on both builds and went from 76 to 92 ms for home.
An earlier run measured 112 ms on the revised manual. In the final run,
24 metrics fell, four rose and 125 were unchanged. Translated pages and English
fallbacks each dropped from four backend calls to three. Document counts
fell from 17 to 15 and 29 to 25 respectively. The targeted trials exercise
different fixtures, including larger and colder cases.

To check the home result, alternate the two production builds against one
copy of the benchmark's 32-page Debian fixture. Warm each server once, then
use fresh browser contexts and the gate's paint observers. Median home
paint was 36 ms on each build over nine pairs at ordinary speed and 92 ms
on each over 13 pairs at 4×. At 4× the median within-pair difference was
4 ms slower, with individual differences from 84 ms faster to 76 ms slower.
Median main-thread work at 4× rose from 256 to 264 ms and stayed near 59 ms
at ordinary speed. Layout shift matched. The 16 ms gap from the separate
runs did not repeat consistently. We claim no home paint improvement.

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

### Links to sections and searches

App Router links used to prefetch as soon as they came into view. `/section`,
`/search` and `/pkg` have no loading boundary, so each prefetch returned a route
tree and the page's title, 200 to 1,200 bytes with no list or skeleton. The responses are
`private, no-store`, so a CDN cannot absorb them. These links now set
`prefetch={false}`. Links to home keep prefetching because `(site)/loading.tsx`
puts a skeleton in the response, which shows while home loads.

| Fresh view without a click | Original | Without prefetch |
| --- | ---: | ---: |
| Home | 15 | 2 |
| Section page, scrolled to the end | 11 | 2 |
| `/search`, or a search with spelling suggestions | 5 | 2 |
| Package with over 100 manuals, scrolled to the end | 3 | 2 |
| Not found | 6 | 4 |

Counts are requests a server function answers, on a production build with three
fresh profiles each at 1280 and 390 px. This mostly saves server
work. From home, click to list took 186 ms on both builds at 80 ms latency and
4,028 vs 4,027 ms at 2,000 ms (six alternating pairs each). The clicked link
dims after about 40 ms either way. Paint did not change. Prefetches only got in
the way of an early click on a slow link: at 400 ms and 400 kbit/s, switching
sections as soon as the page was interactive took 908 → 714 ms.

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

On the seeded ls page, hold the reader script at 390 × 400 px and scroll
past the long list. The footer stayed in place as the script started in
Chromium, Firefox and WebKit. In three more runs per engine, trigger an
option click, G or a fragment jump as soon as the first list is staged.
All nine targets remained visible after the lists returned to full layout.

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

When Convex hid error messages, an absent Arch release gave a 500 on
package-specific requests. Passing the missing-release code as typed data
restored the Debian alternate manual for HTML, plain text and the share
card. The v1 API returned 404. An unknown package returned 404 on all four
surfaces. The generated-layer candidates and inputs endpoints also kept
their original 404 responses with redaction on and off.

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
The initial mixed-version check passed on a local server that returned
detailed errors. With production-style error redaction, the old web app
worked against either backend, and the revised app worked with the new
functions. The revised HTML page showed Explain as unavailable on old
functions. The v1 endpoint still worked. [Deploy Convex first and roll
the web app back first](runbooks/multi-distro-ops.md#license-manifests-and-rollback).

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

The original page streamed a shell before the list was ready. The revised
page waits for one consistent release and sends the list in its initial
HTML. This delays the first byte. It also makes the packages readable
sooner and lets the server redirect a request if promotions keep changing
the release during pagination.

Compare the original build and the revised build with generated packages
and manifests on loopback. Add 40 ms plus transfer at 50 MB/s to storage
reads. Use five server restarts with empty data caches per build, rotating
the first distribution. Then use nine alternating pairs against the warm
servers. Start a fresh Chromium context each time. Measure list visibility
one animation frame after the first package button has a rectangle. Times
are in milliseconds. Transfer is the encoded HTML body. Fedora and Debian
start with 200 rows. The other three lists show every package.

| Packages | Cold first byte | Cold list visible | Warm list visible | Warm transfer, bytes |
| --- | ---: | ---: | ---: | ---: |
| Arch (3,714) | 6.3 → 96.0 | 394 → 128 | 390 → 46 | 38,706 → 46,254 |
| Fedora (9,970) | 8.0 → 137.3 | 349 → 171 | 343 → 43 | 42,138 → 41,076 |
| Alpine (2,600) | 6.5 → 78.9 | 390 → 110 | 377 → 42 | 30,126 → 35,106 |
| Ubuntu (220) | 6.7 → 56.0 | 349 → 84 | 341 → 32 | 34,687 → 33,673 |
| Debian (17,323) | 6.7 → 49.9 | 344 → 80 | 362 → 50 | 60,076 → 59,184 |

The original warm Debian list took 68 ms once and 358–364 ms in the other
eight trials. The revised list took 49–53 ms. Treat list visibility as a
browser estimate. A rectangle can precede the browser's recorded paint
by a frame. On cold Arch the original shell painted at 32 ms and the
populated page at 132 ms. The cold load event came later on all five
distributions, from 111 to 145 ms on Arch and from 142 to 193 ms on Fedora.

### Rendering and interaction

- The interactive label lives inside its native button. The earlier label
  overlay exposed duplicate text in Chromium and Firefox. One compact
  script-free label per row keeps names, versions and warnings available
  without showing inactive controls. The manifest still opens. Typing
  before hydration and reading without scripts worked on all five lists.
  In a separate test, escaped versions in the script-free label caused
  React to replace the filter in 12 of 15 delayed-start trials. Accepting
  the browser's raw text only inside `noscript` preserved early input in
  all 15 trials across Chromium, Firefox and WebKit.
  On a real local Arch fixture, disabled items stayed disabled and a
  warning-only notice remained selectable. Axe found no violations in the
  tested light and dark views. Long names and versions wrapped within
  a 720 px print layout in Chromium and Firefox. Text extracted from
  Chromium PDFs matched the full labels with scripts enabled and disabled.
  The script-free labels add 7.5 kB of encoded Arch HTML and 5.0 kB on
  Alpine even though the decoded Arch HTML fell from 1.76 to 0.90 MB.
- Browser layout can skip groups of 100 rows. Earlier trials found that
  per-row containment roughly doubled task time. Keeping the first group
  and the final two at full height fixed a 121 px shortfall at the bottom.
  The Arch page went from 22,695 to 15,303 elements. At 4× CPU slowdown,
  the list appeared in 582 → 126 ms. Startup main-thread work fell from
  590 to 343 ms and blocking time from 195 to 15 ms.
- In the same nine Arch pairs, narrowing to the five matches for
  `0371` took 26 → 21 ms at ordinary speed and
  53 → 24 ms at 4×. Clearing the filter to restore 3,714 rows
  took 97 → 30 ms and 346 → 62 ms respectively.
  These timings run from input to the second animation frame. Main-thread
  work for clearing, including the following 350 ms, was
  95 → 18 ms and 347 → 57 ms.
- Seven more Arch pairs per CPU rate simulated 4 Mbps down, 1 Mbps up and
  45 ms latency in Chromium. Including same-origin assets, encoded bytes
  went from 301,119 to 309,826 at ordinary speed.
  The list appeared in 520 → 457 ms at ordinary speed and 827 → 499 ms at
  4×. The load event came slightly later at ordinary speed, 701 → 714 ms.
- At 390 and 1,366 px, Chromium, Firefox and WebKit reached the last row
  within 1 px and supported keyboard selection and filtering. Very large
  jumps in Firefox can take another frame to hit-test. With two frames per
  jump, all three engines found rows in order at 81 positions. The Firefox
  check also covered 481 smaller steps per width. Hits on a 1 px divider
  found consecutive rows two pixels to either side.

### Cold storage and release changes

The manifest URL is immutable. Cache the warning names and any small
manifest already needed inline. In the warm browser runs the original
server fetched 45 manifests across 54 visits. The revised server fetched
none. Each cold restart still needed four downloads for five distributions.
Debian did not need the detached file to render the list.

Over 33 requests in an isolated API trial, the server fetched the
2,430,953-byte Fedora manifest once instead of 33 times. Median warm
response time fell from 11.88 to 6.32 ms. HTML and API routes can have
separate entries. Across three releases, both routes reused their six
entries after a server restart. Aging those entries by two hours caused
six background downloads with hourly revalidation and zero with the
immutable cache.

A trial that stored warning names during ingestion avoided the first
download on large Arch, Alpine and Fedora releases. The benefit was limited
to a cold cache on a rarely visited route. We removed the extra public
query and storage format. New URLs, eviction or a different cache region
can still require a download. The [release smoke check](runbooks/multi-distro-ops.md#license-manifests-and-rollback)
warms both surfaces and checks the active ID.

All 15 synthetic API pairs matched on status, cache policy and body bytes.
With a 905,153-byte detached manifest on local Convex, both versions of
the web app returned identical API lists, notices and expected 404s on
both backend versions. Redacting server messages hid the old release
signals. The revised functions pass the two known codes as typed error
data. A separate redacted-response fixture verified recovery after a
single promotion, an HTTP 307 for HTML and 503 for JSON after three
changes, and Debian fallback for HTML with an API 404 on a missing release.

## Archive processing

Cache and SQLite timings measure elapsed time. Translation timings measure
process CPU time. A full distribution rebuild also spends time on downloads,
decompression, mandoc and uploads.

| Workload | Original | Revised |
| --- | ---: | ---: |
| One eviction, 2,000 cached packages | 9.96 ms | 3.57 ms |
| Write 600 prepared pages to SQLite | 146.27 ms | 67.77 ms |
| Replay those 600 pages | 95.12 ms | 73.77 ms |
| SQLite file | 12.02 MiB | 10.02 MiB |
| Worker transfer for 28 different pages | 423,945 B | 320,456 B |
| Resolve translated sources, 224 paths | 408.18 ms CPU | 208.17 ms CPU |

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

**Deferred after review.** A scanner trial reduced CPU from 212 to 118 ms
for 320 installed manuals over 13 pairs. HTML parsing fell from 1,789 to
1,395 ms for 512 manuals over nine pairs. Changing either file changes the
option-extractor fingerprint, which would suppress first-observed version
marks for one release. Both files now match the original. The release-scale
measurements below exclude these experiments.

### Release-scale verification

Use a local sink that serializes the real publisher's batches. Compare page,
alias, package and license hashes and the option-extractor fingerprint.
Normalize only generated IDs and times in release declarations and check
the one intentional Alpine mirror change separately. These trials omit
network upload, remote writes and activation.

- All 447 eligible macOS manuals parsed. Over nine alternating pairs after
  a warm-up, median elapsed time went from 2.111 to 2.045 s and process
  plus child CPU from 6.316 to 6.202 s. The clearest gain on this small
  corpus was the spool size, down from 13,041,664 to 10,047,488 bytes.
- The complete Romanian Debian translation produced 1,998 pages, 983 aliases
  and 29 notices. With four pairs using the same verified archive cache,
  median elapsed time went from 12.97 to 12.59 s and CPU from 30.75 to
  29.73 s. Each run avoided exactly one source resolution per page,
  falling from 5,991 to 3,993. The two revisions produced identical rows.
- Two full Alpine pairs ran offline in opposite orders on the same 4,532
  verified APKs and pinned SPDX archive. Use a fresh extraction workspace,
  four parse workers and four local serialization workers per run. Elapsed
  time fell from 449.94 to 398.46 s and from 603.89 to 507.76 s. Median
  CPU fell from 921.10 to 860.75 s and the SQLite spool shrank from
  1,046,581,248 to 804,601,856 bytes. These runs shared the Mac with other
  local work. Both orders showed a gain, with limited evidence for its
  exact size. Median peak resident memory reported by `getrusage` fell
  by 20 MB for the parent and rose by 52 MB for the child-process counter.
  The peaks need not coincide, so they do not establish a total memory gain.
- All four runs agreed on 43,129 page rows (41,920 canonical), 16,945
  canonical aliases, 4,498 license records and 24 command-owner checks.
  The same 90 parse rejections and 27 missing sources fell within the 2%
  gate. A [separate fallback rehearsal](roadmap/b2-alpine-evidence.md#pinned-indexes-and-apks-native-integrity-chain)
  recovered 62 uncached APKs including the six missing from the initial
  sample. The CDN supplied one and the new fallback supplied 61. Every row
  digest matched, including the extractor version. The declaration differed
  only in the fallback URL, release ID and timestamp. The offline timings
  exclude network recovery.
- Holding a rejected catalog's traceback open reproduced a locked ownership
  index on retry. Explicitly closing the SQLite connection now permits the
  retry while the exception is still live. The full ingestion suite emitted
  no resource warning.

## Decisions by pass

Discovery stopped at five passes. The table records what survived independent
review of benefit, compatibility, maintenance cost and simpler alternatives.
Follow-up validation removed speculative reads, preserved option history,
checked mixed versions and reduced reader storage work.

| Pass | Verified work | Discarded or deferred |
| --- | --- | --- |
| 1 | Navigation, reader markup, Find, composer, prefix reads, eviction and spool | Incremental Explain byte counts saved under 2 ms on unusually long input. Extending block wrappers changed margins and scroll positions. |
| 2 | License manifest reuse and fewer package elements | A stored warning index only helped cold misses and added a public query. Batching index lookups saved 55 ms on a monthly path. Additional option CSS saved 1–4 ms and added bytes to every page. |
| 3 | Initial license HTML with early typing support, idle date formatting, narrower list layout | Permanent list containment shifted deep jumps by up to 8,515 px. Revealing everything together caused a 193 ms frame. Prefetch and rate-limit shortcuts risked incorrect data or excess work. |
| 4 | Package and translated reads, translation bodies, flag writes | Parser and scanner changes would suppress first-observed marks. Speculative provider lookups wasted reads on redirects. Bookmark formatting did not advance paint. Parallel blob storage pushed a memory proxy to 62.6 MiB against a 64 MiB limit. Larger backfill batches hit transaction limits. A budgeted variant complicated rollback and overcounted progress after resumption. |
| 5 | Explain portability reuse | Parallel database reads saved about 0.1 ms for the first hit and no repeatable time on flag search. Changing stored document encoding saved under 2 ms per large cold read and required migration. |

### Remaining opportunities

- Revisit the scanner and parser when a semantic parser change already
  requires a new option-extractor version. Keep the fingerprint check.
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
