# B2 Alpine archive extraction

Alpine family of #394. The shipped extractor reads Alpine's native APK format and
is gated off by default. Production promotion still requires owner sign-off.
The measurement history is in git history at 19d20ea1,
docs/roadmap/b2-alpine-evidence.md.

## Pinned indexes and APK's native integrity chain

`ingestion/data/alpine-v3.23.json` pins **Alpine 3.23 main/community, x86_64/noarch**.
The complete APKINDEX snapshots are committed, so metadata never silently floats:

- main (2026-11-09), 523,557 bytes: `3638a3a176d7e01359e0daafba4dbcd7636ec5ea018a2c2676c75e5c3ecab915`
- community (2026-11-09), 2,383,409 bytes: `7200ccfa6297716d2301cee85dffa297bab54122d762fc773d6908fafd7357e9`

`releaseSha256` hashes the canonical index-set descriptor, not an invented upstream
Release file. Each bundled index is checked for its exact SHA256 and size before
parsing. Five multi-version .NET names have explicit version elections in the
lock; unexpected duplicates or unavailable pinned versions fail closed.

APKINDEX v2 **does not advertise a whole-archive SHA256**. Its `C:Q1...` is SHA1 of
the exact **compressed control gzip member**. The implementation verifies that
native checksum, checks `.PKGINFO` name/version/architecture, then verifies the
control section's **SHA256 `datahash` over the complete compressed data member**.
It also computes and records the observed whole-archive SHA256 for provenance,
but does not mislabel that observed digest as a checksum published by APKINDEX.
The manifest records the control checksum and data SHA256 separately. This uses
Alpine's native legacy SHA1 control identity, not B1's SHA256 algorithm for the
entire archive; owner review should retain that distinction before promotion.

Format references: upstream [APK v2 specification](https://github.com/alpinelinux/apk-tools/blob/master/doc/apk-v2.5.scd)
and [package/index metadata](https://github.com/alpinelinux/apk-tools/blob/master/doc/apk-package.5.scd).
The signature member is structurally bounded, but the trusted input is the
SHA256-pinned index and its native control/data checksum chain; this reader does
not claim to perform RSA key verification.

Control expansion is capped at 16 MiB, signature expansion at 1 MiB. Only after
all native checks pass does the shared tar reader see the data section. Hooks,
triggers and packaged executables never run. No filesystem links are created.
All retained paths, includes and symlink references use B1's safe store. A corrupt
CDN body falls back to the second Alpine mirror and repeats all checks; cached
archives are reverified too. The User-Agent contains no personal information.

Each completed checkpoint binds the pinned native identity to its observed whole
SHA256, data SHA256 and verified data offset. Resume restores that proof before
accepting extracted receipts; an absent/mismatched native identity forces a fresh
verified extraction. No unknown digest can enter the published package manifest.

**Availability** — Alpine removes older APKs from its versioned repositories.
Acquisition requires verified bytes from the cache or either mirror. If none can
supply a pin, it stops before release creation. The monthly import first fills the
cache from our own [retained copy](#retained-copy), so an upstream removal does not
stop it while that copy exists.

On 2026-12-20 the CDN and the previous fallback both returned 404 for 61
locked APKs. The [Alpine-listed](https://mirrors.alpinelinux.org/)
`alpine.mirror.net.za` fallback served the original two indexes and every
missing file. A fresh publisher rehearsal started with 4,470 cached inputs
and fetched 62. The CDN supplied one and the fallback supplied 61. All 4,532
archives matched the native checks and committed whole-file SHA256s.
Only the fallback URL changed in the lock. Its file hash selects a new
extraction workspace. The index-set digest and package pins are unchanged.

Keep the verified APK cache after a full run. To repeat a rehearsal with
these inputs, set `BETTERMAN_ALPINE_CACHE_DIR` to an absolute path to a copy
of that cache. Start with a fresh work directory and copy the pinned
`spdx-license-list-data.tar.gz` there for an offline run. The publisher
checks the archives again. See the [full comparison](../performance-audit.md#release-scale-verification).

## Retained copy

On 2026-12-25 the CDN returned 404 for 63 of the 4,532 pinned APKs. Of the 105
mirrors Alpine lists, only the lock's fallback and one other still served all 63,
and the fallback had already deleted packages from the October lock. Every mirror
can therefore drop a pin.

`.github/workflows/alpine-archives.yml` keeps the full verified set (4,532 files,
about 1.75 GB) as the `alpine-archives` workflow artifact, for 90 days. It has no
secrets and never contacts Convex. Each run on `main` restores the newest copy,
checks every file against `packageSha256`, fills gaps from the mirrors, removes files
the lock no longer pins, and uploads the set. It then rehearses the full import in a
network namespace without interfaces, so a package missing from the copy fails the
rehearsal. It runs twice a month and whenever the lock or the workflow changes on
`main`; pull requests that touch either run the same checks without replacing the copy.

`update-docs.yml` restores the copy before the Alpine import. A failed restore only
means the mirrors are asked instead. The copy disappears if no run succeeds for 90
days; `gh workflow run alpine-archives.yml` recreates it while the mirrors still
serve the pins.

## Pin refresh

The current index files are `alpine-v3.23-{main,community}-20261109.tar.gz`, with the
sizes and hashes listed above, fetched over HTTPS from
`<mirror>/<main|community>/x86_64/APKINDEX.tar.gz` on both mirrors used for the November refresh
(byte-identical). Hashing the canonical `repositories` array (`json.dumps(...,
sort_keys=True, separators=(",", ":"))`) gives `releaseSha256`
`619682f92ab56d43c0b8241c1f30445ea87147ce6f214598aee7351323bd8873`.

Refresh procedure (an explicit reviewed change, never runtime recovery):

1. Fetch both repository indexes over HTTPS, compare mirror bytes, verify each
   index's `.SIGN.RSA.*` signature against Alpine's x86_64 signing key from aports
   (`openssl dgst -sha1 -verify <key> -signature <sig> <second gzip stream>`), and
   record the new sizes/SHA256s and index-set descriptor hash. For the 2026-11-09
   refresh, both `alpine-v3.23-{main,community}-20261109.tar.gz` verify against
   `alpine-devel@lists.alpinelinux.org-6165ee59.rsa.pub` (key SHA256 prefix
   `207e4696d3c05f7c`). Inspect duplicate package
   identities and update only superseded explicit version elections.
2. In the isolated candidate checkout, bootstrap the new index set through the
   existing native Q1 control checksum, identity/size and SHA256 datahash verifier.
   A previous whole-file map must be replaced as part of this reviewed refresh,
   never silently ignored by a running importer.
3. Run `pnpm ingest:full-benchmark --distro alpine --full --workdir <fresh-dir>`.
   It also fails when the release's declared page, alias, provider or license counts
   differ from the rows the publisher sent, the counts activation verifies.
   This runs the actual `publish_workspace` implementation with a local sink,
   keeping command ownership, the 2% parse gate, the 8 MiB page gate, complete
   license preflight and serialization. It saves `release.json` (including the
   complete release manifest), `report.json` and `alpine-package-sha256.json`.
   No Convex client is constructed; no upload or activation happens. Alongside the unresolved and
   dynamic roff-include rejections, expect four other parse failures, all inside
   the 2% gate: `salt(7)` in `salt-doc` and in
   `salt-lts-doc` and `txr(1)` in `txr-doc` exceed the 8 MiB stored-page guard, and
   `got(1)` hits host mandoc's `tag_put` assertion.
4. Check the export's `releaseSha256`, every acquired package's native proof and
   exact filename, then commit the **complete** exported `packageSha256` map into
   the lock. Replay from a fresh workspace with that final lock, reusing only
   archives that pass both native verification and the committed whole-file pins.

Unlike Debian/Ubuntu's timestamped snapshots, Arch's dated archive, and Fedora's
release tree plus archive fallback, these two Alpine hosts mirror a mutable
versioned repository. Fixed pins demonstrably decayed within ten days here. The
[retained copy](#retained-copy) covers that decay with the **verified full acquired
set** (including notice/include dependencies). Neither an updated mutable index nor
new package bytes can enter ingestion automatically. A permanent public mirror would
still need owner approval.

## Selection and command attribution

Select all `-doc` packages plus `man-pages` and `man-pages-posix`, alongside the
curated runtime pass. This is the APKINDEX/doc-subpackage candidate set: some doc
archives contain HTML/PDF rather than English manuals. **4,498 candidate archives /
1,640,117,279 bytes**; the largest is ghc-doc at **88,908,708 bytes**, below the
1 GiB/archive ceiling. Shared limits remain two workers, 2 GiB retained archive
cache, 4 GiB retained sources, 16 MiB/document and a 512 MiB free-disk reserve,
with the absolute workflow budget enforced.

Alpine docs are not ordinary runtime dependencies. A documentation owner qualifies
only when its pinned origin and version match an allowed runtime dependency/
provider and its `install_if` names `docs`. This proves the doc companion rather
than accepting a guessed `-doc` suffix. All **24** curated command owners pass
against the finalized canonical/alias map, including tar-doc, openssh-doc,
apache2-doc and procps-ng-doc. Unrelated providers cannot satisfy the gate.
The pinned Debian exact-name popcon counts are explicitly labelled as a proxy.

Notices come from verified package/origin siblings or exact SPDX texts in the
verified `spdx-licenses-text` archive; the host filesystem is never consulted.
Missing standalone text stays explicitly declared absent. The family reuses the
complete stored-notice path and 7 MiB encoded preflight ceiling from Fedora.

## Gates and owner boundary

All controls default off: CLI `--alpine-full`, cron `BETTERMAN_ALPINE_FULL=1`,
or manual `alpine_full: true`. The cron variable does not authorize a manual
import. Samples retain the curated path, and full imports refuse prod.

Promotion independently requires `alpine_full_promote: true` or
`BETTERMAN_ALPINE_FULL_PROMOTE=1`, plus `promote`. Both prod-pointer writers hold
persisted **`alpine-apk-extraction`** transactionally. Other families' authorizations
cannot lift it; direct HTTP activation forces it off. Mandatory index tiers and
inspected-ID CAS remain in force.

Staging storage measurement spend is approved (estimated $1.5-2/month per retained
release). Production promotion is still a separate owner decision.
