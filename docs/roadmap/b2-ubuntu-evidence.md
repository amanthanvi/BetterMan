# B2 Ubuntu archive extraction

Ubuntu family of #394. Full extraction is gated off by default. B2 uses ingest
contract **v8**, shared by all four distro families, with exact-version preflight
checks: both a v7 server and a v9 server are rejected even when they advertise all
required fields, and promotion headers are fenced to v8 too. Acquisition
capabilities remain an additional preflight requirement.

## Inputs and safety

`ingestion/data/ubuntu-noble.json` pins Ubuntu **24.04 Noble**, snapshot
`20261001T000000Z`, amd64 plus Architecture: all, **main and universe**. Restricted
and multiverse are excluded. The Release digest is
`26758a13cecfaff9ff274d31ea9a4633674a999bd130c09f6ecd66a4b8071184`.
Release binds the unified Contents-amd64.gz and both Packages.xz indexes; those
bind each archive's filename, SHA256 and size. The catalog contains **18,391
manual packages / 37,018,757,148 archive bytes**; runtime/documentation dependencies
are acquired separately. HTTPS archive.ubuntu.com is tried first; every failure
falls back to the pinned snapshot and rechecks the same checksum. Redirects stay
on the same expected HTTPS host. The User-Agent is neutral and contains no
personal data.

B1's archive reader, static alternatives parser, link/include resolver, package
receipts, source quota and provider publisher are shared. Nothing is installed;
maintainer scripts and executable symlinks are read as data, never executed.
Two acquisition workers, a 1 GiB/package ceiling, a 2 GiB retained cache, a 4 GiB
retained-source limit, a 512 MiB free-disk reserve and the absolute workflow
budget apply. Package scripts never run, and no archive link is created on disk.

The Ubuntu-specific private-manual audit is bound to this Release, each archive
SHA256 and captured postinst/helper hashes. PostgreSQL 16's helper registers its
client/server/documentation manuals; Groovy's first literal loop, Scala's
literal slaves, IcedTea's tool loop and librarian-puppet's literal registration
cover the remaining allowed paths. Unregistered Groovy pages stay excluded.
The corresponding script fixtures are under `ingestion/tests/fixtures/ubuntu/`.
Kerberos's kadmin.local(8) includes the generic kadmin(1) path; the pinned
krb5-user archive owns kadmin.mit(1), so an exact alias repair resolves it.
OpenSSL's pinned archive has a stale `../libssl3/copyright` link; an exact
source-target repair uses the verified libssl3t64 copyright and never the host
filesystem.

Ubuntu popcon is defunct. The manifest explicitly records the existing pinned
**Debian by_inst exact-name proxy**, rather than claiming Ubuntu installation
counts. For curated command routes, the pinned Ubuntu dependency/provider graph
ranks attributable owners before that proxy. This prevents MariaDB from stealing
Noble's default MySQL route. Every curated command's finalized canonical/alias
owner is checked against that same graph before release creation; competitors
remain explicit providers. Debian's existing election is unchanged.

## Opt-ins and owner boundary

All controls default off. `--ubuntu-full` selects native full extraction;
otherwise curated Docker ingestion remains the default. Full imports refuse prod.
Cron requires `BETTERMAN_UBUNTU_FULL=1`; manual dispatch requires `ubuntu_full:
true`, independently of the cron variable. The workflow has room for separate
family switches under GitHub's 25-input ceiling.

Promotion requires `ubuntu_full_promote: true` or
`BETTERMAN_UBUNTU_FULL_PROMOTE=1`, plus ordinary `promote` authorization. Both
prod-pointer writers check persisted **`ubuntu-deb-extraction`** acquisition in
the pointer transaction. Debian authorization cannot release Ubuntu's hold.
Direct HTTP activation forces the authorization off. An unscored full release
cannot be promoted even with owner authorization. CAS and inspected
`expected_release_ids` remain enforced before any pointer change. Promotion-only
recovery verifies the staging ID and reports an exact matching hold as a skip.

Staging storage measurement is approved (estimated **$1.5-2/month per retained
release**); production promotion still needs owner sign-off.

Review follow-up: promotion omits `allowFullUbuntu` unless the exact-v8 backend
advertises `ubuntu-deb-extraction`. An explicit full-Ubuntu authorization without
that capability fails before source reads or writes, including sibling promotions.
Workflow regressions exercise both advertised states for Ubuntu and Arch.
