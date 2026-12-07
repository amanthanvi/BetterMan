# BM2 B1 scale boundaries

The limits B1 removed for full-corpus ingestion and how each is bounded now. They
were exercised against an isolated local Convex deployment with a synthetic
20,000-page corpus (`pnpm ingest:scale`); the measurements are in git history at
19d20ea1, docs/roadmap/b1-scale-evidence.md, and are not a Debian throughput or billing guarantee.

## Implemented boundaries

| Blocker | Implementation |
| --- | --- |
| >1 MiB release manifest / large per-query reads | Stored JSON file plus `releaseManifests`; only counts, digests and lifecycle state on `datasetReleases`. Inline manifests of older releases were moved into `releaseManifests` `json` rows by a one-time migration, since removed. A >2 MiB/20k-entry unit fixture preserves provenance and reclaims duplicate replay files. |
| 8,192-element license array / 16k transaction writes | Creation commits at most 200-package batch digests, then uploads each separately. Missing, changed, duplicate, and replayed batches are checked. A 17,300-package declaration checks bounded digest fanout under 256 writes; actual 200/200/1-row uploads run under a 202-write limit. The local backend experiment uploads all 17,300 package declarations and notices. License listing paginates and pins one active release; Next caches bounded package pages and joins them for filtering; large provenance stays a separate JSON link. Above 5k packages the initial DOM renders 200 rows and offers more. |
| >100 sections | Lists all declared sections up to the existing 256-section declaration bound; 114-section regression. |
| Deep pagination | Existing name cursors retained and tested at page 19,001 of 20k under a seven-document read limit. Legacy offset-only URLs above 5,000 redirect to the first page; forward/backward cursor traversal has no such cap. |
| Perl names | `::` accepted by source/href filters and typo candidate recognition. Scan, link, spool-equivalence tests plus live `Foo::Bar(3)` search/lookup. A red/green browser regression caught encoded HTML params (`foo%3A%3Abar`) reaching lookups unchanged; HTML, plain-text and OG route boundaries decode exactly once. Raw/encoded URLs, name-only redirects and citation search pass. Names keep today's lowercase normalization. |
| Serial uploads | Four workers by default, at most eight; per-request item/byte limits remain. Queue advances only when a future completes. Sixteen counter shards avoid a shared release/stat write from every worker; seal verifies aggregate and section sums atomically. |
| In-memory parsing | Temporary SQLite spool (8 MiB cache), lightweight route/package references, bounded parse futures, one-page link-resolution pass, disk-backed notices and two-pass license validation. A >128 MiB-body regression holds tracked Python peak below 12 MiB. |
| 300-second activation wait | Short polls with a startup-validated 45-minute cap further bounded by remaining CI job time, server-owned cursor and 500-link batches. New `ingest:activate` resumes the same release without parsing/uploading; tests cover >300 seconds, canceled jobs, immutable seals, failed/excess declarations, and a three-failure stop/re-arm at the same cursor. |
| 200-document prune transactions | Start at 1,000, maximum 2,000, ten shrinking attempts down to five. Existing durable pruning fence, active/rollback protection, and orphan-file separation retained. New declaration/manifest/shard rows are removed too. >16k-child restart and manifest-file cleanup regression. |
| Contract/deployment ordering | TypeScript and Python contract versions and the required function list agree; old/missing contracts still fail before writes. |
