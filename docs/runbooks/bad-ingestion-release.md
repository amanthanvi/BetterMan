# Bad ingestion release published

**Symptoms**

- Many pages missing or malformed after a dataset update.
- Spike in 404s for previously-valid URLs.

**Immediate checks**

- Run the public Convex query `queries:getInfo` directly for each affected distro and compare its `datasetReleaseId` with the previous prod ID saved before promotion. The web endpoint `/api/v1/info?distro=…` may still show a cached ID. A promotion can succeed even if the response is lost. Rollback is always manual.
- Compare success/hard-fail rates from ingestion logs against thresholds.

**Mitigations**

- Roll back a curated release by activating the saved previous known-good release directly on `prod` using the command below. For full-Debian archive releases, use staging activation and explicitly gated promotion as described below. Require manifest verification, sealing, and completed related metadata; wait for `pending: false`. Do not edit active pointers or completeness fields directly.
- Re-run ingestion with fixes; validate on staging first. A manual run of a Linux distro needs `<distro>_full=true`, or it replaces the full archive with the curated set once promoted; see the [dispatch commands](multi-distro-ops.md#run-ingestion--promotion-github-actions).
- If the previous release lacks its original alias declaration, do not infer completeness from the aliases currently stored. Recover original ingestion evidence and validate it explicitly, or re-ingest under a new release ID. Keep the current data available until a verified replacement is ready.
- Rollback targets must still exist. `prune-releases` retains the newest verified inactive release per distro by default (`keep_per_distro`); raise it before pruning if a longer rollback window is wanted.
- Do not roll back to a release created before 2026-10-28, when upload-time option signatures shipped; prune such releases instead. Activating one that never completed the removed signature backfill leaves every page of that distro with an unavailable option input, which removes that distro's derived data, marks its portability cell input-unavailable on shared pages of the other distros, keeps `derived:status` unhealthy and makes the hourly derived cron retry. Activating a newer release heals it.

## Manual rollback command

From the repository root, with `CONVEX_HTTP_URL` and `CONVEX_INGEST_SECRET` already securely configured for the intended production deployment, replace the placeholder with that distro's saved previous prod `datasetReleaseId`. Ensure no workflow refresh, pruning, or manual ingest is running: this manual operation does not join the workflow concurrency group. Run once per affected distro using its own saved ID; the release determines the distro.

```bash
BETTERMAN_ROLLBACK_RELEASE_ID='<previous-prod-id>' uv run --directory ingestion python -c '
import os
from datetime import UTC, datetime
from ingestion.convex_client import ConvexIngestClient

client = ConvexIngestClient(
    http_url=os.environ["CONVEX_HTTP_URL"],
    ingest_secret=os.environ["CONVEX_INGEST_SECRET"],
)
client.require_deployed_contract()
client.activate_release({
    "stage": "prod",
    "datasetReleaseId": os.environ["BETTERMAN_ROLLBACK_RELEASE_ID"],
    "activatedAt": datetime.now(tz=UTC).isoformat(),
})
'
```

This uses the existing activation endpoint's manifest and seal checks and the client's hydration polling (up to 45 minutes), returning only after `pending: false` for the requested ID. On timeout or a lost response, re-check public `getInfo` before retrying the same saved ID. After success, confirm the prod ID and smoke-test representative pages and search. Man pages follow within a minute; while Convex is slow or failing, a server instance can keep serving the replaced release's cached pages for up to ten minutes. Curated-release rollback does not require staging activation or promotion.

## Full-Debian archive rollback

An earlier full-Debian release still carries `acquisition: "deb-extraction"`.
`/ingest/activate` refuses to activate it directly on prod with
`409 FULL_DEBIAN_PROMOTION_HELD`, including during rollback. Do not change its
identity or bypass the hold by editing pointers.

With the same intended deployment configured, and no refresh, pruning or other
manual activation running, activate the saved full-Debian rollback ID on staging:

```bash
pnpm ingest:activate --release-id '<previous-full-debian-prod-id>' --stage staging
```

Wait for successful completion (`pending: false`) and confirm Debian's staging
ID is the saved rollback target. Inspect **all seven** staging pointers before
the next command: promote-only dispatches attempt all distros and ignore distro
selectors. Once the owner authorizes the rollback, use the explicit promotion
input without enabling a recurring repository switch:

```bash
gh workflow run update-dataset -f ingest=false -f promote=true -f debian_full_promote=true \
  -f 'expected_release_ids={"debian":"<previous-full-debian-prod-id>"}'
```

Replace the placeholder in `expected_release_ids` with the exact saved rollback
ID. This dispatch input preserves the operator's choice while the workflow
waits in the concurrency queue; omitting it only captures staging at job time.
The partial map pins Debian; the other six distros still capture current
verified staging unless you supply their inspected IDs too.

The workflow checks contract v10 (the exact version, sent as
`X-BetterMan-Ingest-Contract` on every release-contract request), reads and verifies the staging ID through the
authenticated promotion-source endpoint, fails the distro job if it differs
from the supplied saved ID, and passes that saved ID as
`expectedDatasetReleaseId: {"debian": "<saved-rollback-id>"}` with the required
full-Debian authorization. The transaction checks the persisted acquisition
identity, CAS expectation, seal, manifest and metadata. A concurrent staging
change returns `409 STAGING_RELEASE_CONFLICT` and changes no pointers in that
request; investigate and verify the intended ID before a new dispatch. Confirm
the returned Debian prod ID matches the saved
rollback ID, then smoke-test pages and search. On a lost response, check public
`getInfo` before retrying. Keep the staging pointer unchanged until promotion
finishes; manual activation is outside workflow concurrency protection. A retry
whose prod pointer already equals the expected ID acknowledges it without
rewriting pointers or history, but still requires full-Debian authorization.
The derived scheduler is called without force so failed derived work can resume
while healthy completed work is deduplicated. An unready full-Debian source
reports its readiness error before the hold check; wait for completed staging
activation before retrying the pinned dispatch.

A full Ubuntu release (`acquisition: "ubuntu-deb-extraction"`) rolls back the
same way: prod activation refuses it with `409 FULL_UBUNTU_PROMOTION_HELD`, and
the promotion dispatch uses `-f ubuntu_full_promote=true` with
`expected_release_ids` pinning `ubuntu`. Each later full-archive family follows
the same form (`FULL_<DISTRO>_PROMOTION_HELD`, `<distro>_full_promote`), and
Debian's authorization never releases another distro's hold.
`409 INGEST_CONTRACT_MISMATCH` requires matching workflow/Convex versions, never
an unconditional retry. See [deploy recovery](multi-distro-ops.md#deploy-and-activation-recovery).

**Follow-ups**

- Expand golden test coverage for representative pages.
- Add a validation job that renders + searches a fixed smoke test suite before promotion.
