# B2 Fedora archive extraction

Fedora family of #394. Full extraction is gated off by default, and production
promotion still requires owner sign-off. B2 uses ingest contract **v8**, shared
by all four families; the client preflight rejects v7 and v9 servers even with
matching capabilities, and server promotion headers require exact v8 too.

## Immutable inputs and extraction

`ingestion/data/fedora-44.json` pins Fedora **44 Everything, x86_64/noarch**.
The immutable release tree's repomd SHA256 is
`da3845427d188097f6fd71b417a039bdfb8efefc4f38ca44b5cbb94f95a18991`.
Its SHA256/size entries bind primary and filelists XML/zstd; primary binds each
RPM's filename, SHA256 and size, and filelists entries must match a primary
package digest. No mutable updates repository participates. The archive mirror
is a checksum-verified fallback if the release tree later moves there.

Three Ruby names have multiple versions in the release metadata. The lock
explicitly chooses bundler 4.0.3-32.fc44, power_assert 3.0.1-32.fc44 and rake
13.3.1-32.fc44. New duplicates without a reviewed version pin fail closed; XML
order never elects a version. All selected version/filename/digest tuples remain
in the manifest. English public and OpenJDK manual roots select **9,970 packages,
16,876,398,372 archive bytes**; the largest selected RPM is **548,552,750 bytes**.
Runtime/include/license dependencies are additional; plan a 25% transfer allowance.

Libarchive (`bsdtar`, `libarchive-tools` on the CI runner) converts each verified
RPM payload to a tar stream. The shared store writes only hashed documentation
files, licenses and scriptlet data; executable and manual symlinks are references,
never filesystem links. Arbitrary payloads are ignored, including valid Linux
backslash names in unrelated HTML; every retained path and link is validated.
Two acquisition workers, 1 GiB/archive, a 2 GiB retained cache, 4 GiB retained
sources, a 512 MiB free-disk reserve and the absolute workflow deadline apply.

A bounded RPM header reader (65,536 entries / 16 MiB header data) reads pre/post
install and transaction scriptlets as data. It normalizes the literal Fedora
alternatives command and `/dev/null` output redirections before B1's static
reader. Nothing invokes RPM, a shell, Lua, scriptlets or packaged executables.
Elected generated manual links live only in SQLite and are rebuilt every pass.
This resolves groff's gsoelim/zsoelim through the elected soelim.groff manual
rather than a phantom filelist entry or host filesystem. Dynamic registrations
remain explicitly reported as skipped, as in B1.

The pinned Debian exact-name popcon proxy is labelled as such. Curated command
owners rank through the pinned Fedora dependency/provider graph before the proxy;
all **28** representative command owners pass after parsing and alias election.
Provider alternatives remain available. Fedora authorization and acquisition
never reuse Debian's or Ubuntu's hold.

## Complete notices at scale

The broader sample exposed OpenBao's **4,526,667-byte** notice, which cannot fit
in a Convex document. `/ingest/licenses` stores notices over 512 KiB as complete
JSON files and keeps a small release-owned row. Small notices retain their old
shape. Declaration counts and replay counts still count one logical notice;
failed/replayed uploads clean up unlinked files. Release pruning deletes its
notice files, and the existing 24-hour orphan sweep now checks their MIME type
and indexed license references as well as manifests.

The license API streams gzip JSON through the same origin for browsers, retaining
the existing CSP and avoiding Next's 2 MiB cache and the function response limit.
Clients without gzip get a redirect to the complete storage JSON. Text is neither
truncated nor replaced with a license expression. The bounded stored-notice
request ceiling is **7 MiB encoded**; anything larger still blocks before release
creation. The full staging run must confirm that ceiling for the whole corpus.

Not every Fedora package ships a standalone license copy. Same-source RPM
siblings are searched, including RPM license roots and named notices in doc/lib
roots. The broader sample verifies **172 notices**; **31** used package names lack
standalone text and remain declared with `hasLicenseText: false`. Their expressions
and source RPMs remain provenance in the manifest, not fabricated notice text.
The machine-readable report lists every missing-text package. Existing URL grammar
also cannot represent Bash's `.` and `:` builtin manual names; those two sources
are explicitly reported separately from resolvable-source failures.

## Gates

CLI `--fedora-full`, cron `BETTERMAN_FEDORA_FULL=1`, or manual `fedora_full: true`
select full extraction; the cron variable does not authorize a manual import.
All default off. Curated Docker ingestion remains the default, and samples never
select full extraction. Full imports reject prod.

Promotion independently requires `fedora_full_promote: true` or
`BETTERMAN_FEDORA_FULL_PROMOTE=1`, plus `promote`. Both prod-pointer writers hold
persisted **`fedora-rpm-extraction`** releases in the transaction, even if a
sibling family's authorization is true. Direct HTTP activation forces those
permissions off. Index tiers are mandatory even with owner authorization; CAS
and inspected release IDs remain enforced. Promotion-only recovery reports only
an exact matching distro/release hold as a skip. There are 15 dispatch inputs,
below GitHub's 25-input limit. No switches were enabled by this implementation.

Staging storage measurement spend is approved (estimated $1.5-2/month per retained
full release). Production promotion still requires owner sign-off.
