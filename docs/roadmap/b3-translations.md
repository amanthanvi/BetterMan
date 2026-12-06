# B3: translated manuals (#395)

First set: German (`de`), French (`fr`), Spanish (`es`), Brazilian Portuguese
(`pt-BR`), Japanese (`ja`) and Russian (`ru`). The codes are the public
`?lang=` values of the language switch (B9, #401). English stays canonical.

Only translations Debian actually ships count: man-pages-l10n's
`manpages-xx` and `manpages-xx-dev` packages, plus any package's own
`usr/share/man/<lang>/` root. Nothing is machine-translated.

## Data model

A translated language is its own dataset release per distro, with
`datasetReleases.locale` set to the language. `activeReleases` is already keyed
by `(stage, locale, distro)`, so a translated page is the same `(name, section)`
inside that language's release and uses the existing
`manPages.by_releaseId_and_name_and_section` lookup. No index was added to
`manPages`. The only schema change is the optional `manPages.documentedVersion`,
the upstream release a translation documents (its `.TH` source field, for
example `GNU tar 1.34`), which the drift note compares with English.

Ingest contract v9 (after #445's v7 and B2's v8) requires the exact version both ways, in `X-BetterMan-Ingest-Contract` on every release-contract request, and adds: release locales are validated against
B9's shared list via `convex/_locales.ts`; `getPromotionSource` and `promoteActiveReleases` take an
optional `locale` (English when absent, one locale per request); stored pages
may carry `documentedVersion`. Derived corpus data, task phrases and generated
text stay English-only, so activating or promoting a translation schedules none
of them.

## Ingestion

`ingestion/ingestion/debian_translations.py` runs the B1 archive pipeline over
the translated roots, with the same integrity guarantees:

- The same pinned trixie `Release` SHA256; Contents and Packages digests come
  from it, and every `.deb` is bound to its Packages SHA256 and size, CDN first
  with the snapshot fallback.
- The same streaming extraction: no installation, links or maintainer scripts,
  confined paths, per-member and total disk limits. Translated roots are kept
  only when a workspace asks for them (`localized_roots`), so English
  workspaces and their receipts are unchanged.
- Roff includes and links stay inside the same language root. A translated
  includer may include only its own root, and a page whose links resolve
  outside it (for example a `de/man1/foo.1.gz` symlink to the English page) is
  recorded as missing, never published under the language.
- The same 2% parse gate, copyright notice for every published package, and
  declared counts verified before activation.

The roots are exactly `de fr es pt_BR ja ru ro pl`. Encoded duplicates
(`fr.UTF-8`, `fr.ISO8859-1`, `de.UTF-8`, `ja.UTF-8`) hold 2–10 pages and are
not read. Within a language, the most-installed package (popcon) owns a route,
then package name, then path; other copies are dropped and listed in the
release manifest (`droppedCopies`). Translated releases have no provider rows.
`.so` stubs and symlinks become aliases inside the language.

The parser finds the localized NAME, SYNOPSIS and SEE ALSO sections by heading
text when the English heading id is absent; mandoc gives non-ASCII headings no
id. The titles were tallied from 250 pages per language. Options are found by
their flag-shaped terms as before; the options heading also accepts the
translated titles.

## Gates

Off by default, mirroring the full-Debian switches:

| Step | Switch |
| --- | --- |
| Ingest (schedule) | repository variable `BETTERMAN_DEBIAN_TRANSLATIONS=1` |
| Ingest (dispatch) | `update-translations` input `debian_translations: true` |
| CLI | `ingest --distro debian --debian-translation <lang>`; refuses stage `prod` |
| Promote | variable `BETTERMAN_DEBIAN_TRANSLATIONS_PROMOTE=1` or input `debian_translations_promote: true` |
| Server hold | `TRANSLATED_PROMOTION_HELD` unless the promote request carries `allowTranslations: true` |

Every translated release ingests to staging. Convex refuses a translated prod
pointer, through activation or promotion, without `allowTranslations`; the
HTTP activate route always sends `false`. Archive-extracted translations also
carry the persisted `deb-extraction` identity, so the full-Debian hold applies
too and promotion needs `debian_full_promote` (or its variable) as well. The
`update-translations` workflow shares the `update-dataset` concurrency group.

## Measurements

Measured 2026-10-30 against the pinned trixie Release. Raw numbers: raw data: git history at b3852923, docs/roadmap/b3-translations-measurements.json.

Contents census (every translated path, including aliases and duplicates):

| Language | Paths | Packages | Archive download |
| --- | ---: | ---: | ---: |
| fr | 3,683 | 197 | 267 MB |
| ja | 3,544 | 73 | 104 MB |
| de | 3,408 | 174 | 401 MB |
| ru | 2,358 | 80 | 179 MB |
| es | 1,347 | 117 | 202 MB |
| pt-BR | 604 | 69 | 173 MB |

Bounded sample: 12 packages per language (the two man-pages-l10n packages
first, then a stable hash order), parsed and published to a loopback Convex
deployment (staging) with `ingestion/scripts/check_debian_translations.py
--local-upload`, then measured with the same per-table footprint as B1. The
projection scales each sample by projected pages over sampled pages.

| Language | Sample pages / aliases | Parse failures | Projected pages | Projected docs | Logical JSON | Files |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| de | 1,702 / 924 | 0 | 2,204 | 36,422 | 17.8 MB | 46.7 MB |
| fr | 1,652 / 1,361 | 0 | 2,017 | 35,243 | 17.1 MB | 42.5 MB |
| ja | 1,809 / 1,336 | 0 | 2,036 | 36,979 | 18.3 MB | 45.7 MB |
| ru | 1,147 / 1,019 | 0 | 1,248 | 20,853 | 12.3 MB | 26.1 MB |
| es | 663 / 432 | 0 | 814 | 10,383 | 7.0 MB | 11.9 MB |
| pt-BR | 284 / 154 | 0 | 391 | 5,400 | 5.0 MB | 5.7 MB |
| **Total** | | | **8,710** | **145,280** | **77.4 MB** | **178.6 MB** |

Against B1's full-Debian English projection (1.55 million documents,
0.762 GB JSON, 1.882 GB files) the six languages add about 9–10% on each axis.
With B1's method (a 10x logical-JSON allowance for indexes and encoding at
$0.20/GB-month, plus files at $0.03/GB-month) that is about **$0.16/month** for
one retained release of all six languages, before included usage and excluding
search, I/O, functions and backups. Retention multiplies it. This is a
planning number, not an invoice.

Quality in the sample: descriptions were found for 98–100% of pages, synopses
for 73–87%. `documentedVersion` was found for 79–97% of pages except Japanese
(15%), whose `.TH` lines usually carry a date instead of a release, so Japanese
drift notes rely mostly on missing options. Two Japanese aliases (`url.7`,
`urn.7`) point at an untranslated page and are not published.

## Serving

The URL scheme is B9's (#401, #475): one `?lang=de|fr|es|pt-BR|ja|ru|ro|pl` drives
both the interface language and the manual's language, English when absent.
B9 owns the list (`nextjs/lib/i18n/locales.ts`; `MAN_LANGUAGES` derives from it),
case normalization, the man URL allowlist redirect and the remembered-language
(`bm-lang`) redirect; this work reads the same parameter and adds no second list
or switch. A German page shows B9's German chrome around the German manual,
and the translation note's strings are in B9's server catalog in every language.

Two robots rules compose. B9's: an English manual viewed with a localized UI is
a duplicate of the English URL, so it is `noindex` with the English canonical.
Translated manuals and English fallbacks follow B9's noindex rule. The canonical
is English only when that English page exists and is indexable under B4's release
tier. hreflang/x-default target only indexable English pages; translated URLs
are never alternate targets or advertised sitemaps.

| Request | Answer |
| --- | --- |
| `/man/tar/1?lang=de`, German release has tar(1) | The German page in German chrome. `lang="de"` marks the manual's own text only (description, synopsis, option descriptions, body); BetterMan's labels carry the UI language. A one-line note names the shipping distro and package, with a link to the English original (through B9's language switch, so a remembered language does not bounce back) only when English has the page itself (an English `.so` alias does not count). The page is `noindex`; its English canonical and English/x-default alternates exist only when English has an indexable page. |
| `/man/gzip/1?lang=de`, German release lacks gzip(1) | The English page with a one-line note that the distro ships no German translation. Canonical English, `noindex`. No redirect. |
| The German read fails, or the proxy could not read the releases | The English page, `private`, with no note: no claim is made without a confirmed miss. |
| `/man/gtar/1?lang=de` (a German `.so` alias) | Redirect to `/man/tar/1?lang=de`. Name-only URLs keep `?lang=` too. |
| `?distro=ubuntu&lang=de` | English Ubuntu with "BetterMan has no Deutsch manuals for Ubuntu yet": no claim about what Ubuntu ships. The same wording shows on Debian until the German release is promoted. |
| `/man/nur-de?lang=de` (name only) | Resolved in German first, then English, and redirected with `?lang=` kept. |
| `/man/tar/1` | Unchanged. No alternates in the HTML. |

**One read.** The proxy's `getInfo` with `locale` returns English and the
language's release in one call (cached per distro and language for a minute,
like English) and keys the edge URL on both: `__bm_release=<english>~de:<german>`,
or `~de:none` when the distro has no German release. A forged
`x-bm-translation-release` header is dropped; the renderer trusts it only beside
the release token. `content.getManByNameAndSection` with `locale` resolves the
language's page or alias, else English with the miss confirmed, in one
read-model query, and returns whether English has the route, whether it is
indexable, and the eligible English alternate. `getRelated` with `locale`
resolves the same way. The data cache stores a translated answer only when the
key's releases gave it: the language's release for its own page, and English
plus the same confirmed miss for the fallback, so a release mismatch renders
privately as it does for English. Name-only English fallbacks additionally name
the translated pointer that confirmed the miss (`translatedReleaseId`, null
when absent). Both data and CDN caches require that pointer to match their key;
the name-resolution data-cache namespace is v2 to discard earlier unproven answers.

**Search.** `search` takes `locale`. The language's hits come first (at most
`limit − 1` on the first page, marked `locale`, linking to `?lang=`), then
English for every route the translation did not answer; later pages continue
through English by the server's `nextOffset`. English computes its top hit only
when no translated hit can lead. A language without a release, or an unknown
code, searches English unchanged.

Translated URLs remain noindex and add nothing to sitemaps. Translation
sitemap queries, reads, routes, rewrites, and XML generation have been removed.
The sitemap index reads only the existing English releases and concepts.

### Read budget

`perf:check` checks these budget ceilings cold, through the real proxy and renderer:

| Page view | Calls | Documents | Storage reads |
| --- | ---: | ---: | ---: |
| English man page (unchanged) | 4 | 26 | 1 |
| Translated page with its drift note (`manTranslated`) | 4 | 17 | 1 |
| Missing translation, English fallback (`manTranslationFallback`) | 4 | 29 | 1 |

A translated page reads no derived summary or generated brief (both are
English-only), and adds the English route check for its canonical and
English/x-default alternates. It does not read other translation releases. The fallback adds the
language's pointer and a page miss to the English read, in `getInfo`, the read
model and `getRelated`. Translated search adds one pointer, one release and the
language's own search to English's.

## Drift note

A translated page says, in one line, when it lags its English page, and lists
the options English has that it lacks. It is computed after activation, never
per request (`convex/translationDrift.ts`, rules in `convex/_translationDrift.ts`):

- **Older release.** The translation's `documentedVersion` (its `.TH` source
  field, e.g. `GNU tar 1.34`) gives the last dotted release; the English page's
  package version gives its upstream release (`1.35+dfsg-3.1` → `1.35`, epoch,
  Debian revision and repack suffix removed). Compared component-wise; claimed
  only when both are known and the translation's is lower.
- **Missing options.** English option flags minus the translation's, from
  `manPageOptionFlags`. Claimed only when the translation's own options table
  parsed at least one flag, so a parse gap never reads as drift. The note
  lists up to 24 flags, sorted by flag (`--create` before `-c`), and counts the rest.

Rows live in `manPageTranslationDrift`, only for pages that drift, each naming
the English release it compared. `translationDriftBuilds` tracks one build per
translated release in batches of 8 pages (each page reads its English page
and up to 400 option rows per side). Activating or promoting a translation
builds against English at the public stage when the translation is served
there, else at the stage that points at it; activating or promoting English
rebuilds every active translation of that distro. Both tables are release
children, so pruning removes them.

The page read adds the public English pointer, the page's drift row and its
release's build (at most 3 documents) to a translated page, still in 4 calls
(`perf:check` `manTranslated`). A row compared with another English release is
ignored, so after an English promotion the note never shows stale. The note
names the English release it compared with, and an answer whose note names
another English release than the proxy's key is not shared. Until the build
for the current English release finishes (about 275 batches for German), the
page reports `translationDriftPending`: it skips the data cache and the CDN
keeps it for a minute instead of an hour, so the note appears soon after the
build completes. English pages read nothing new.

Japanese `.TH` lines rarely carry a release (15% in the sample), so Japanese
notes are mostly about missing options.

## Before promotion

The owner signs off on measured staging cost first. The lead dispatches
`update-translations` with `debian_translations: true` after merge; inspect
each language's staging release (`maintenance:measureReleaseBatch` per table),
then authorize a promotion-only dispatch for that one language with
`debian_translations_promote`, `debian_full_promote` and the signed-off
`expected_release_id`, which Convex checks as the compare-and-swap expectation. Serving (`?lang=`, search, hreflang) and
the drift note are documented above.

## B3.1 go-live (#510)

Romanian (`ro`, `usr/share/man/ro/`) and Polish (`pl`, `usr/share/man/pl/`)
are supported by ingestion and complete, reviewed UI catalogs. The owner signed
off on both catalogs, the measured staging costs and promotion on 2026-11-10.
This PR makes both languages public; promotion follows merge. No production
promotion or deployment was performed as part of this change.
See [the local rehearsal evidence](b31-ro-pl-evidence.md).

Contract v10 extends the validated locale set; it changes no stored fields,
public query arguments, return shapes or function names. Convex imports `LANGS`
through `_locales.ts`, so the backend **must deploy v10 before the next ingest**.
Deploy backend and v10 ingestion together: the v10 client refuses v9 before
acquisition/writes, and v10 servers reject v9 release-contract POSTs. Pause older
ingestion jobs during this rollout. The previous frontend remains compatible:
its public queries, English defaults and six reviewed catalogs still work against
the expanded backend; `convex:test` exercises existing callers without new
arguments. This is source/local-test evidence, not a cloud compatibility probe.
No deployment or workflow dispatch is part of step 1.

### Measured staging releases (2026-11-10)

Measured with `maintenance:measureReleaseBatch`, using B1's method: 10x logical
JSON at $0.20/GB-month plus files at $0.03/GB-month, per retained release before
included usage, excluding search, I/O, functions and backups. Both releases had
**0 hard failures**. These are measured storage estimates, not invoices.

| Language | Pages | Aliases | Docs | JSON | Files | Estimated monthly storage |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ro | 1,998 | 983 | 33,419 | 15.24 MB | 35.48 MB | about $0.032/month |
| pl | 1,104 | 747 | 20,902 | 9.78 MB | 26.24 MB | about $0.020/month |

Signed-off release IDs for promotion after merge:

- ro: `2026-11-10T11:26:03Z+debian-ro+a662ce5fe254952f3aece17e7d64026f927b39e1+mandoc:host`
- pl: `2026-11-10T11:36:18Z+debian-pl+a662ce5fe254952f3aece17e7d64026f927b39e1+mandoc:host`

The original 9,552 translated pages plus 1,998 Romanian and 1,104 Polish pages
make 12,654 (about 12,600) after promotion, across eight translated languages.
