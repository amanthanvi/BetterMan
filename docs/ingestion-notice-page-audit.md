# Full-import notice links and the stored-page size guard

Rules that came out of the first full Fedora, Arch and Alpine staging imports. The
measurement tables and per-package audits were removed from this file; they remain
in git history at 19d20ea1, docs/ingestion-notice-page-audit.md.

## Notice links

A package's notice may be a link to a regular file elsewhere in the same verified
archive. The extractor makes a second pass over that archive and retains only
exact regular-file link targets, under the existing extracted-file quota and the
16 MiB source cap. Receipt version 9 invalidates old extractions. No filesystem
link is created. Outside the existing documentation roots, link chains, hardlink
targets, special files, duplicate target members, missing targets and unreadable
compressed targets conservatively remain gaps. They never cause a host read or a
search through another package. An unresolved link error names
`package:path -> normalized-target`.

Fedora, Arch and Alpine record the gaps under `packages[].noticeLinkGaps` next to
`unmatchedLicenseIdentifiers`, show them in the license text, and try other
notices before the declared-license standard texts. A package with neither notice
nor standard text keeps the visible warning and recorded identifiers. Readable
directory and cross-package links within the existing documentation roots keep
their earlier behavior. Dangling notice-file links within those roots are also
recorded after resolution (Fedora and Arch; Alpine has no file index and still
fails closed); top-level directory aliases keep their existing fallback rules.
The Arch audit of those links is in git history at 19d20ea1,
docs/roadmap/b2-arch-missing-notice-evidence.md. Debian and Ubuntu copyright
checks remain strict.

A linked notice that resolves to empty or whitespace-only text records the original
link and resolved target as a gap, then falls back to other notices or the
standard-text policy. This is deliberate: libarchive's RPM-to-tar conversion turns
a deferred-data CPIO hardlink set into a zero-byte regular file plus a hardlink,
losing the data, and the extractor does not claim to recover it. Direct blank
files keep their existing fallback. JVM `MAN_PATH` entries are excluded from
`notice_targets`, so a link outside the manual roots stays blocked rather than
returning raw roff that bypasses include resolution.

Both extraction passes reuse the same cached archive. Verification happens before
extraction and the second pass does **not** recompute the checksum, so it relies
on the cached file staying unchanged between passes.

## Stored-page size guard

An oversized page fails inside the Convex HTTP action, which has 64 MiB of RAM: it
holds the serialized stored-content string while allocating its UTF-8 digest input,
and those two representations alone can exceed the budget before the AST, request
body or intermediate strings. The old batcher sent an over-budget singleton
anyway, so the action failed and the client retried the same deterministic request.
The Alpine `salt(7)` page (15 MB of roff, 42 MB of stored JSON) showed it.

The shared parser therefore rejects escaped storage JSON above 8,388,608 bytes
(8 MiB) before spooling. This is a conservative ingestion budget, not a claimed
Convex blob-size limit. It names the page, path and size and counts against the
existing 2% archive parse gate. Content is never truncated. Ingest contract v9 is
unchanged by it. A server that accepts larger pages would also have to bound the
memory used preparing and reading those blobs; raising a batch threshold cannot do
that.

Debian, Ubuntu and translated imports use the same parser and storage path, and
the guard covers all of them. Their earlier successful imports show those payloads
fit, not a size invariant: the 16 MiB source limit permits AST and escaped-JSON
expansion well above the action's RAM. The pinned Debian trixie and Ubuntu noble
indexes contain no `salt-doc`; they avoid that manual by package selection, not
because their upload path handles it.

An exhaustive ranking of every manual source of at least 128 KiB in the pinned
Debian and Ubuntu catalogs, run through the same `_stored_page_size` function the
guard calls, found one page above the limit: `platformio(1)` in `platformio`
`4.3.4-3` (Ubuntu noble), at 9,615,044 bytes. **The guard excludes it at an
import**, recording its name, path and size in `parseFailures` and counting it
against the 2% gate. The largest Debian page measured 5,623,766 bytes
(`ezdxf(1)`). `units(1)` is the only scanner refusal (an unresolved dynamic roff
include), independent of size. A local Node 26.5.0 replay of the platformio blob
under `--max-old-space-size=64` used 66,330,730 bytes of heap plus ArrayBuffers
(73,661,761 including external memory), which leaves no safe margin against 64
MiB. That replay is not a Convex backend reproduction. Serving the page needs a
separate change to the action's allocation or streaming path, or evidence from the
real backend, before the guard is raised.

The full Alpine import also exceeds the guard: `salt(7)` in `salt-doc` and in
`salt-lts-doc`, and `txr(1)` in `txr-doc`. Those three, plus host mandoc's
`tag_put` assertion on `got(1)`, are known parse failures inside the 2% gate.
