# Full-Debian elected command owners

Why a full-archive import publishes a different owner than a curated request, and
how that is checked before upload. The raw audit data is in git history at
b3852923 (docs/roadmap/b1-debian-nc-owner-audit.json), and the rehearsal record
is in git history at 19d20ea1, docs/roadmap/b1-debian-nc-owner.md.

## The actual nc winner

Pinned Release SHA256 remains
`ed56aac47e7911e65ee63aae8d67e29f20e023f840e49f8ed037043a33de138a`.
The complete Packages index and archived postinst registrations establish:

| nc provider | Debian Priority | Pinned installed count | Alternatives priority | Manual target |
| --- | --- | ---: | ---: | --- |
| netcat-traditional | standard | 267,400 | 10 | nc.traditional(1) |
| netcat-openbsd | optional | 35,052 | 50 | nc_openbsd(1) |
| ncat | optional | 2,517 | 40 | ncat(1) |

The documented full-catalog election gives required/important/standard packages
one default-installed group before optional providers. Thus **netcat-traditional
wins** despite OpenBSD's higher alternatives priority. The curated awk/vi/nc
preferences break only remaining ties; they never override that group. All
three nc offers and their actual served targets were replayed from verified
archives, without installing packages or executing maintainer scripts.

Nothing in the pinned index Provides `netcat-openbsd`, so expanding providers only
for virtual names absent from the real package catalog cannot reject
`netcat-traditional` for nc(1). The staging pre-upload block that exposed this was a **wrong full-archive
expectation**, not an incorrectly elected nc owner. The curated apt install can
continue requesting OpenBSD; the full archive's explicit canonical nc expectation
is traditional. OpenBSD and ncat remain separately available providers. This is
not a general permission for any package that Provides netcat.

## One ownership map for publication and validation

The previous checker independently merged page and alias-registration rows and
used the first owner per normalized route. That reconstruction is removed.
`parse_workspace` now records the finalized publication map after provider-only
real pages and aliases are determined. A canonical real route records its
uploaded page owner; a canonical alias records its served `targetPackage`, which
can differ from the registration package. The owner gate and audit consume that
same map, retaining exact-section preference over suffixes.

The dependency/Pre-Depends traversal and virtual-only provider rule are unchanged.
9base's ls/grep/sed, make-guile's Provides make, and plan9-only fallbacks still
fail the owner gate. A dependency-owned alias target remains valid. Regression
coverage builds two competing nc providers in both selection orders, reverses
alias-provider order, and verifies that the canonical alias target and owner
gate agree. A second case separates the alias registration package from its
served target package.

## Curated owner differences

Every elected owner that differs from its curated requested package:

| Curated request / command | Published owner | Assessment |
| --- | --- | --- |
| groff / groff(1) | groff-base | Valid dependency; neither election nor expectation needs changing |
| util-linux / mount(8) | mount | Existing explicit companion request; preserved |
| netcat-openbsd / nc(1) | netcat-traditional | Full-archive expectation was wrong; corrected explicitly |
| vim / vim(1) | vim-common | Valid dependency; unchanged |
| git / git(1) | git-man | Valid dependency; unchanged |
| apache2 / apache2(8) | apache2-bin | Valid dependency; unchanged |
| python3 / python3(1) | python3.13-minimal | Served alias target through python3-minimal; valid transitive dependency |
| perl / perl(1) | perl-base | Valid dependency; unchanged |
| postgresql-client / psql(1) | postgresql-client-17 | Valid metapackage dependency; unchanged |
| default-mysql-client / mysql(1) | mariadb-client-core | Valid transitive dependency/alias target; unchanged |

Direct competing routes remain correct: make beats make-guile; ls, grep and sed
use their requested packages in section 1, while 9base's 1plan9 variants remain
separate. The auxiliary curated alternatives also match policy: awk(1) serves
mawk (required beats optional gawk/original-awk), and vi(1) serves vim-common
through the important vim-tiny registration. No election policy changed.

## Reproduction

```bash
pnpm ingest:debian-benchmark --workdir ../.cache/debian/nc-owner-audit --packages 1 --audit-command-pages
```

The workdir is relative to ingestion/. The command audit replaces the sample
selection with catalog-derived candidates and never creates a Convex client.
All archive bytes still bind to the pinned Release/Packages checksums.

The replay reports seven expected, unrelated `unresolvedSources`: the four
`emacs-{gtk,lucid,nox,pgtk}(1)` stubs refer to unavailable `emacs(1)`, and
`lighttpd-{enable,disable}-mod(8)` plus `lighty-disable-mod(8)` refer to
unavailable `lighty-enable-mod(8)`. None is a curated command route.
