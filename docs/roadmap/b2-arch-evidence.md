# B2 Arch archive extraction

Arch family of #394. Full extraction is gated off by default, and production
promotion still requires owner sign-off. B2 introduced ingest contract v8 for
all four families; the current version is in `convex/ingestContract.ts` and
`ingestion/ingestion/convex_client.py`. The measurement history is in git
history at 19d20ea1, docs/roadmap/b2-arch-evidence.md.

## Pinned inputs and verification

`ingestion/data/arch-20261001.json` pins the Arch Linux Archive for **2026-10-01**,
x86_64, official **core, extra and multilib**, excluding testing repositories.
Each repository's files database is bound to a SHA256 and byte count:

- core: `4956529120674a9f445677bd424067fe730a95f1683d35aa5bfbc41d0201b36a`
- extra: `efb2b35884936fea654fb5e3dd04128db13ac4a5a4b08f9b6a5969ee6a642b59`
- multilib: `73689608ac767214019d974c2832a3ad800ffc6a6f612e7f2906385b484d0c3c`

The lock's `releaseSha256` identifies that canonical index-set descriptor,
not an invented upstream Release file. Each desc/files pair selects the exact
name/version, archive filename, compressed size, SHA256, dependencies, provides,
package base and declared licenses. Duplicate/missing fields, duplicate package
identities and noncontiguous/incomplete metadata fail closed. English public and
OpenJDK manual paths select **3,714 packages / 18,459,361,278 archive bytes**.
There are **70,994 indexed English routes / 71,802 source rows**.

Files databases and packages try `https://geo.mirror.pkgbuild.com` first, then
the pinned date/repository URL at `archive.archlinux.org`. Both legs and cache
reuse require the same pinned SHA256 and size. Any integrity/size/HTTP/transport
error switches to the archive; telemetry records fixed reason tags without URLs
or response text. Current CDN metadata that differs from the pin falls back too. Python 3.14 streams the zstd/xz tar payload through
the shared selective reader. `.INSTALL`, packaged binaries and other scripts
never execute. Only manual/license data is retained; links are references in
SQLite, never filesystem links. The B1 parser, store-only includes/aliases,
provider election, upload bounds and release gates are reused. Package-set owners
must belong to the pinned Arch dependency/provider graph after the actual election.
All **28** representative command owners pass; unrelated providers remain separate.
Popularity provenance explicitly labels the pinned Debian exact-name proxy.

The two `sourceTargets` entries in `ingestion/data/arch-20261001.json` repair
four upstream `texlive-doc` Memoize `.so` stubs whose paths carry an erroneous
`man1/doc/` component; arbitrary nested includes remain rejected.

## Oversized packages and disk

Four selected archives exceed Debian's 1 GiB budget: CUDA **2.612 GB**, Intel
oneAPI **2.210 GB**, ROCm LLVM **1.442 GB**, and texlive-doc **3.290 GB**. Arch has a
fixed **4 GiB/archive ceiling**. Normal packages use two workers; oversized packages
run afterward with **one worker**, so large compressed files cannot overlap.
The retained cache remains **2 GiB after each completion**: a larger archive is
evicted once its verified documentation has a resumable receipt. Retained sources
remain capped at **4 GiB**, per-document sources at **16 MiB**, and a **512 MiB
free-space reserve** plus absolute workflow deadline remain enforced.

Metadata pairs are bounded and streamed. Full archive binaries/PDFs are traversed
as compressed streams, not installed or written to disk. The tar reader still
must traverse unrelated data, so large bundle extraction time matters even when
only a few manuals survive.

## Notices, gates and owner boundary

Arch package-base siblings supply notices when appropriate. Declared SPDX texts
can be read from the verified `licenses` archive, never the host filesystem.
grep/make/procps-ng declare legacy GPL/GPL3 labels, which
`ingestion/data/license-expression-aliases.json` expands to canonical `GPL-*` SPDX
IDs, resolved from the verified `licenses` package first and the pinned SPDX
License List second; a package with no matching identifier gets a labelled "No
license text is available for this package." record. No expression is presented
as notice text. The family reuses Fedora's complete stored-notice path
and 7 MiB encoded notice ceiling, checked before creating a release.

All controls default off: `--arch-full`, cron `BETTERMAN_ARCH_FULL=1`, or manual
`arch_full: true` select full extraction. Cron variables do not authorize manual
imports. Sample mode keeps the curated path, and full imports refuse prod.
Promotion independently requires `arch_full_promote: true` or
`BETTERMAN_ARCH_FULL_PROMOTE=1`, plus `promote`. Both prod-pointer writers hold
persisted **`arch-pkg-extraction`** in the pointer transaction. Sibling authorization
cannot lift it; HTTP activation always forces it off. Index tiers and inspected-ID
CAS remain mandatory.

Staging measurement spend is approved (estimated $1.5-2/month per retained full
release). Production approval is a separate owner decision.
