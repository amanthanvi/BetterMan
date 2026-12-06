# Debian archive pipeline evidence

How the full-Debian archive pipeline decides what to import, what it is allowed
to do, and how to re-run its audits. The measurement history (cold acquisition,
CDN comparisons, 2,000-package replays, storage probes, v5 integration and
validation counts) is in git history at 19d20ea1, docs/roadmap/b1-debian-evidence.md;
the raw data is in git history at b3852923.

## First production import recovery

The first full production import (run
[40957721036](https://github.com/amanthanvi/BetterMan/actions/runs/40957721036))
failed its command gate before the first upload request. The fixes and the audit
that checks them follow.

### Why psql was missing

The shared MAN_PATH filter excluded the versioned root
`usr/share/postgresql/17/man/` (in `postgresql-client-17`) at catalog selection,
extraction, and source enumeration. The static alternatives reader also cannot
interpret the sourced `dpkg`/`sed` helper
`/usr/share/postgresql-common/maintscripts-functions` (`_link_manpages`, in
`postgresql-client-common`). The fix retains the actual versioned English
manuals under their existing basenames, gated by per-package registration
allowlists bound to the pinned archive hashes. This restores
psql, pg_dump, pg_restore, createdb and the rest without inventing shell evaluation.
The complete Contents private-root audit also found basename-preserving
alternatives in Firebird 3/4, Groovy, IcedTea-Web, librarian-puppet and Scala;
their verified postinst text establishes the additional per-package path lists. All nine
newly supported private-root packages were acquired and parsed locally. Other
private documentation/example roots were not indiscriminately imported.

The catalog grows from 17,314 to **17,323 packages / 18,443,518,580 archive bytes**.
Extractor receipt version 5 invalidates old incomplete selections; this is a
local checkpoint version, **not an ingest contract bump**. The publish gate
already accepts a route supplied by a dependency/virtual provider. Regression
coverage proves that behavior for PostgreSQL and MySQL; the gate was not relaxed.
Its diagnostic owner hints now match the audited owners for psql, mysql, groff,
vim and apache2. The operator escape hatch remains unchanged and absent from
workflow configuration.

### Complete curated package-set audit

`--audit-command-pages` scans both complete, Release-verified Contents indexes,
acquires every curated command's candidate owners and supported private roots,
replays the real parser/aliases and exact publish gate, and verifies provider
copyrights. The updated audit acquired 65 packages including dependencies and verified
53 provider notices through the publish encoding/size check, with **zero parse
failures** and no unresolved source on a curated command route. The replay
still reports seven unrelated `unresolvedSources` (listed in
[b1-debian-nc-owner.md](b1-debian-nc-owner.md#reproduction)).
This is a full catalog/curated-command audit, not a full 17,323-archive replay.

**28 commands present:** groff, bash, ls, mount, find, grep, sed, gawk, curl,
wget, ssh_config, rsync, nc, tar, systemd, vim, less, git, make, nginx,
apache2, openssl (1ssl), python3, perl, ip, ps, psql and mysql.

The nc owner is documented in [b1-debian-nc-owner.md](b1-debian-nc-owner.md).

**Every exclusion:** gcc(1) is in `gcc-14-doc` in non-free; gdb(1) is in
`gdb-doc` in non-free. Both remain outside the selected main component and keep
their existing explicit logged exclusions. **No required command is missing.**
`manpages`, `manpages-dev` and `libssl-dev` remain non-command packages.
The machine-readable report lists each command's index paths and selected owner;
notably psql is owned by `postgresql-client-17`, mysql by `mariadb-client-core`,
groff by `groff-base`, vim by `vim-common`, and apache2 by `apache2-bin`.

```bash
pnpm ingest:debian-benchmark --workdir ../.cache/debian/command-audit --packages 1 --audit-command-pages
```

The workdir argument is relative to `ingestion/`. Reusing a workspace requires
the same `--packages` value; the audit replaces its in-memory sample selection
with the required owners. It does not instantiate a Convex client.

### Private-manual registrations and owner preflight

The registration audit now allows **329 private paths / 317 normalized routes**,
with the same **17,323-package catalog**. The previous root-wide policy admitted
335 paths. It incorrectly included Firebird 3's unregistered `fb_config(1)` and
Groovy's `groovysh`, `groovyconsole`, `groovydoc`, `java2groovy`, and `startgroovy`.
The path list in `ingestion/data/debian-private-manuals.json` is derived from
literal alternatives masters/slaves, Groovy's first literal loop, IcedTea's tool
loop, and PostgreSQL's `_link_manpages` enumeration. Archive SHA checks bind the
list to the audited scripts; a new Release/archive needs a fresh audit. No
maintainer code executes. Local extraction receipts advance to v5 so old
root-wide entries cannot survive a resume.

All **28 curated command owners** now pass a publish preflight against actual
canonical/alias owners and the pinned Depends/Pre-Depends/Provides graph. The
existing explicit `util-linux` → `mount` companion request is preserved (mount
is not a util-linux dependency); other hints do not authorize an owner. An exact
section is preferred before suffixes, so `ls(1plan9)` cannot shadow the ownership
check for `ls(1)`. 9base's ls/grep/sed and make-guile's make fail wrong-owner
regressions. Providers count only for virtual names: make-guile's
`Provides: make` does not stand in for the real make package. The full curated/private/public-competitor audit verifies **53
notices**, with **zero parse failures**, no unresolved source on a curated
command route and no new command exclusions.

### Archive acquisition

Archive payloads now use the Debian CDN first, **only with the pinned Packages
SHA256 and size**. Release, Contents and Packages still come from snapshot.
All CDN HTTP/transport/integrity failures discard the response and switch
immediately to snapshot without applying the CDN Retry-After. Snapshot integrity
failures stop immediately; retryable snapshot failures keep bounded backoff and
Retry-After. `BETTERMAN_DEBIAN_CDN=0` disables CDN entirely. Fallback events log
bounded reason codes only and acquisition summaries count them. Eight total attempts, the absolute deadline, 1 GiB per archive,
two concurrent workers, 2 GiB retained cache and 4 GiB extracted-file ceiling
remain. Restored cache entries run first so earlier fresh downloads cannot
evict them before use. The 18.44 GB corpus cannot fit in that cache; it remains
an optimization, not full cross-runner recovery.

### Runner budget

For runner planning, provisionally budget **225 minutes to verified staging**:
5 minutes setup/index/cache, 106 acquisition (2x the old measured pace; the CDN
measured 3.91x), 24 source preparation/parse, 45 for
release declarations/pages/upload indexes/aliases/notices, and 45 for staged
activation/hydration. This leaves **75 minutes against the 300-minute job**.
These upload/cloud allowances are projections. Allow another 45 minutes when planning later derived completion:
that gives **270 minutes including a derived allowance**, with 30 minutes spare.
B7 is actually scheduled asynchronously by prod promotion, not by this held
staging import, so this is an allowance, not a claim that the staging job waits
for B7 or proves its completion. Mirror fallback/throttling and full-corpus cloud
behavior can still exceed the estimate; the new phase logs make that visible.
The full-Debian hold, CAS gates, persisted `acquisition: "deb-extraction"` checks,
workflow budgets and contract v6 are unchanged.

## Defaults and approval boundary

Without explicit opt-in, Debian uses the existing curated container path.
Cron requires repository variable `BETTERMAN_DEBIAN_FULL=1`; dispatch requires
`debian_full: true`, default false, independently of the cron variable. CLI
archive imports require `--debian-full`.

With `BETTERMAN_DEBIAN_FULL_PROMOTE` unset and manual `debian_full_promote` false,
full ingests stop at verified staging. The first full release should be inspected
before a separate promotion-only dispatch with explicit `debian_full_promote: true`.
That input also authorizes a combined manual ingest/promote dispatch; cron
ignores it and requires the exact promotion variable. Routine promote-only
recovery skips an actual archive staging release unless explicitly authorized.
Both prod-pointer writers check persisted manifest-derived
`acquisition: "deb-extraction"` in the transaction, independent of mirror URLs.
HTTP activation never sends this authorization, and the CLI refuses full imports
targeting prod before work. The workflow logs the hold and skips its prod smoke
check; other distros continue. Empty switches are silently off; non-empty values
other than exactly `1` warn. The owner can subsequently set
`BETTERMAN_DEBIAN_FULL_PROMOTE=1` to authorize recurring promotion. The ops tests
pin cron/dispatch × import on/off, independent controls, promotion hold/release
and download-only isolation.

## Immutable inputs

- Snapshot `20261001T000000Z`, trixie/main, amd64 plus Architecture: all.
- Release SHA256 `ed56aac47e7911e65ee63aae8d67e29f20e023f840e49f8ed037043a33de138a`.
- Release checksums bind Contents-all/Contents-amd64/Packages.xz; Packages binds
  every archive's SHA256 and size, verified before extraction and on cache reuse.
- Current catalog: **17,314 manual packages / 18,391,405,004 archive bytes**.
  Curated runtime-control and copyright/manual dependencies are acquired separately.
- Pinned public popcon `by_inst`: 225,153 installed counts. Original source SHA256
  `60d469b43fbb00fed5a1e1c67d9136bb3b6590bec64dd47cc9321616f1cb8a91`;
  normalized gzip `8e2cc98280beacff1ac62b434380a00d5ebbc79800cf51845f1fc46d6db1750a`.

## Alternatives audit

Registrations are read from postinst as data, never executed. Accept only simple
command words; skip heredoc/echo/printf data and unresolved branch variables.
Assignments in unmodeled shell functions cannot establish registration values;
only the explicitly modeled literal wrappers are expanded at proven calls.
Literal variables/loops/wrappers and checked OpenJDK/xz templates remain supported.
Choose a provider before checking its manual. Treat Debian
`required`/`important`/`standard` as one installed-by-default group and elect its
highest alternatives priority, with popcon breaking ties. Only when that group
is empty, use pinned popcon `by_inst` first and alternatives priority second. Curated awk/vi/nc preferences break exact
remaining ties only. If the winner has no attributable manual, omit the route
and report it; do not fall back. A real archive manual beats an alternative only
when its original basename matches exactly, case included. A case-only variant
stays in the provider table instead of displacing a lowercase command.

The table applies the full-Debian policy to the audited competitors (the fixed
2,000-package corpus plus 22 competing packages); it is not a claim that all
catalog archives were downloaded.

| Route | Audited default | Why |
| --- | --- | --- |
| `editor(1)` | `nano(1)` — nano | important, 290,480 installed; joe's priority 70 cannot override it |
| `pager(1)` | `less(1)` — less | important; priority 77 beats required util-linux/more's 50 within the same default group |
| `cc(1)` | omitted — winner gcc | winning GCC provider has no manual in main; no Clang fallback |
| `c++(1)` | omitted — winner g++ | winning G++ provider has no manual in main; no Clang fallback |
| `java(1)` | OpenJDK 21 JRE headless | package-owned `java(1)`; 36,467 installed beats OpenJDK 25 |
| `awk(1)` | `mawk(1)` — mawk | required; the only audited default-group provider, priority 5 |
| `x-terminal-emulator(1)` | `lxterm(1)` — xterm | optional, 117,460 installed; ahead of GNOME Terminal and terminator |
| `ftp(1)` | `tnftp(1)` — tnftp | optional-group installed count 10,576 wins; uppercase `FTP` is a separate provider |
| `yacc(1)` | `bison.yacc(1)` — bison | optional, 20,605 installed; ahead of byacc/9base |
| `view(1)` | `vim(1)` — vim-common, via vim-tiny | important provider, 289,379 installed; alternatives priority 15 |
| `ex(1)` | `vim(1)` — vim-common, via vim-tiny | same election as view |

Lowercase `/man/ftp/1` follows the tnftp alias. `/man/FTP/1` selects the
exact-case GNUstep real provider; `/man/ftp/1?pkg=ftp.app` also retains access.
HTML, API, text and OG handlers preserve request case. Case-specific lookups
use the existing provider index with a bounded 100-candidate prefix read;
canonical lowercase page views retain their previous reads and cost. The full
Contents audit finds at most four owner/path combinations per collided route.

G++ and vim-tiny own no manual files in the pinned Contents indexes. The full
pipeline explicitly acquires their control scripts alongside the curated pass,
so the full election includes them as the audit does. No maintainer script runs.

`ftp(1)` versus `FTP(1)` is an alternative-versus-real case collision: Contents
itself contains only uppercase `FTP`, and lowercase ftp is generated from postinst.

## Alias semantics and parser boundary

Bare `.so` and differently named manual symlink/hardlink routes register aliases,
not duplicate canonical pages/search rows. Alternate real pages and every alias
provider are retained separately, including case/path collisions. Explicit
`?pkg=` is validated before persistent cache keys; a redirect can carry the real
target package. The B10 switch UI remains separate.

Archive includes resolve only through the indexed, verified store. Mandoc runs
with stdin in a fresh empty temporary cwd. This is the primary boundary against
accidental relative host includes; it is not an OS filesystem sandbox and does
not revoke absolute-path permissions. The bounded scanner is defence in depth,
not a complete roff interpreter.

The scanner tracks the current control, no-break control and escape characters,
including `.cc`, `.c2`, `.ec`, `.eo`, and resets. Old control characters become
ordinary text. Escapes-off means `\*` is literal. Literal strings are tracked
and checked when expanded in a request position; macro bodies and aliases are
checked under their current syntax. Conditional syntax changes retain possible
states instead of assuming an unknown condition ran. Verified direct archive
includes use the same scanner; nested/unresolved includes are refused before
mandoc. Optional `www.tmac`/`pic.tmac` requests are omitted without host lookup.

Sentinel regressions cover fresh empty cwd/parent-relative isolation, direct and
conditional includes under changed controls/escapes, resets, inactive escape
syntax, and safe literal string expansion. Formatting arguments and ordinary
prose remain intact.

## Spend boundary

**Owner approval is required before shared execution or increased spend.**
Review the combined schema and actual authorized staging usage before first
promotion.

## Checkpoints

A persistent lock-keyed workspace retains successful package receipts bound to
archive digest, extractor version and files. Stale/incomplete records are removed
from the resolver index and rebuilt from verified archives; retained files stay
available for recovery. A failure does not discard completed packages. The
checksum-named archive cache is rehashed on every reuse.
The archive cache has a 2 GiB ceiling (1–2 GiB configurable) and excludes in-use
files during eviction. Total extracted regular files have a separate **4 GiB
ceiling**, accounting for resumed/partial files, overwrites and concurrent
writes before writing. Its override can only lower the limit (minimum 16 MiB).
Disk exhaustion stops resumably. The existing free-disk check remains additional.
Two concurrent downloads use eight exponential/jittered attempts and honor
Retry-After/absolute job budgets. Integrity mismatches fail immediately.

Same-runner restarts reuse complete extractions. New runners only restore the
bounded verified `.deb` cache; evicted files are fetched again. Workflow keys
are exactly `debian-debs-<pinned Release SHA256>` without run IDs or fallback
prefixes. GitHub's immutable entry saves the first bounded subset for that
Release/branch; later runs reuse it rather than adding another 2 GiB entry.
A new pin creates a new key; repository-wide 10 GB LRU eviction removes older
entries. Old run-ID keys are no longer restored and may age out or be removed
by the owner. An always-save step can preserve partial successes when that key
has not yet been saved; it cannot update an existing immutable entry.
An abrupt VM loss can prevent saving; this does not claim all 18+ GB survive a
new runner. The download-only dispatch has no production environment or secrets
and suppresses regular ingest/promote.
