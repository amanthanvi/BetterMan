"""Convex endpoints for the generated layer.

These routes are separate from the release ingest contract: generated records
are keyed by content hash, not owned by a release, and have their own
contract version.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from urllib.error import HTTPError, URLError

from ingestion.convex_client import ConvexContractError, ConvexIngestClient
from ingestion.generated.page import PageInput
from ingestion.generated.selector import Candidate

# Expected schemaVersion from GET /ingest/generated/contract (convex/_generatedLayer.ts).
# Batch sizes come from that payload's `limits`, not from copied constants here.
GENERATED_CONTRACT_VERSION = 3

_LIMIT_KEYS = (
    "candidatesPerPage",
    "inputsPerRequest",
    "recordsPerRequest",
)


@dataclass(frozen=True)
class RemoteCandidate:
    candidate: Candidate
    prompt_version: str | None
    tldr_commit: str | None
    has_record: bool
    suppressed: frozenset[str] = frozenset()
    # False when B7 (#429) has not yet received this row's flag counts.
    flag_usage_current: bool = True


class GeneratedStore:
    def __init__(self, client: ConvexIngestClient) -> None:
        self.client = client
        # Pages Convex would not send because one alone exceeds a response.
        self.skipped: list[dict] = []
        self.flag_usage_deferred = 0
        # Pages the last `inputs` call left unread because `stop()` was true.
        self.unread: list[dict] = []
        self._limits: dict[str, int] | None = None

    def require_contract(self) -> dict:
        try:
            payload = self.client._get_json("/ingest/generated/contract")
        except HTTPError as exc:
            raise ConvexContractError(
                f"GET /ingest/generated/contract returned HTTP {exc.code}. "
                "Deploy Convex before writing generated records."
            ) from exc
        except URLError as exc:
            raise ConvexContractError(f"Could not reach Convex: {exc.reason}") from exc
        version = payload.get("schemaVersion") if isinstance(payload, dict) else None
        if version != GENERATED_CONTRACT_VERSION:
            raise ConvexContractError(
                f"generated-layer contract {version!r} != {GENERATED_CONTRACT_VERSION}. "
                "Deploy Convex before writing generated records."
            )
        limits = payload.get("limits") if isinstance(payload, dict) else None
        if not isinstance(limits, dict):
            raise ConvexContractError(
                "generated-layer contract missing limits; "
                "Deploy Convex before writing generated records."
            )
        parsed: dict[str, int] = {}
        for key in _LIMIT_KEYS:
            value = limits.get(key)
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise ConvexContractError(
                    f"generated-layer contract limits.{key} must be a positive int; "
                    "Deploy Convex before writing generated records."
                )
            parsed[key] = value
        self._limits = parsed
        return payload

    def limits(self) -> dict[str, int]:
        if self._limits is None:
            self.require_contract()
        assert self._limits is not None
        return self._limits

    def active_release_id(self, *, distro: str) -> str:
        """The active staging release, which staging candidates are listed from."""
        result = self.client.post("/ingest/promotion-source", {"distro": distro})
        release_id = result.get("datasetReleaseId")
        if result.get("distro") != distro or not isinstance(release_id, str) or not release_id:
            raise RuntimeError("unexpected promotion-source response")
        return release_id

    def candidates(
        self, *, stage: str, distro: str, section: str | None
    ) -> Iterator[RemoteCandidate]:
        page_size = self.limits()["candidatesPerPage"]
        cursor: str | None = None
        while True:
            result = self.client.post(
                "/ingest/generated/candidates",
                {
                    "stage": stage,
                    "distro": distro,
                    "section": section,
                    "cursor": cursor,
                    "limit": page_size,
                },
            )
            for item in result.get("items", []):
                yield RemoteCandidate(
                    candidate=Candidate(
                        name=item["name"],
                        section=item["section"],
                        content_sha256=item["contentSha256"],
                        source_package=item.get("sourcePackage"),
                        indexable=item.get("indexable"),
                        popularity_score=item.get("popularityScore"),
                    ),
                    prompt_version=item.get("promptVersion"),
                    tldr_commit=item.get("tldrCommit"),
                    has_record=bool(item.get("hasRecord")),
                    suppressed=frozenset(item.get("suppressed") or ()),
                    flag_usage_current=item.get("flagUsageCurrent", True) is not False,
                )
            if result.get("isDone", True):
                return
            cursor = result.get("continueCursor")

    def inputs(
        self,
        *,
        stage: str,
        distro: str,
        pages: list[Candidate],
        stop: Callable[[], bool] | None = None,
    ) -> list[PageInput]:
        """Read page inputs; once `stop()` is true no further request starts.

        Large manuals can make Convex defer pages, so one batch may need many
        requests. Pages left unread are listed in `unread`.
        """
        input_batch = self.limits()["inputsPerRequest"]
        loaded: list[PageInput] = []
        queue = [{"name": page.name, "section": page.section} for page in pages]
        self.unread = []
        while queue:
            if stop is not None and stop():
                self.unread = queue
                break
            batch, queue = queue[:input_batch], queue[input_batch:]
            result = self.client.post(
                "/ingest/generated/inputs",
                {"stage": stage, "distro": distro, "pages": batch},
            )
            self.skipped.extend(result.get("skipped") or [])
            deferred = result.get("deferred") or []
            if len(deferred) >= len(batch):
                raise RuntimeError("Convex deferred every page in an inputs request")
            # Large manuals fill a response; the rest go round again.
            queue = deferred + queue
            for item in result.get("pages", []):
                loaded.append(
                    PageInput(
                        distro=distro,
                        name=item["name"],
                        section=item["section"],
                        content_sha256=item["contentSha256"],
                        description=item.get("description") or "",
                        synopsis=item.get("synopsis") or [],
                        options=item.get("options") or [],
                        doc=item.get("doc") or {"toc": [], "blocks": []},
                        source_package=item.get("sourcePackage"),
                    )
                )
        return loaded

    def upsert(self, records: list[dict]) -> dict:
        record_batch = self.limits()["recordsPerRequest"]
        totals = {"inserted": 0, "updated": 0}
        for start in range(0, len(records), record_batch):
            result = self.client.post(
                "/ingest/generated", {"records": records[start : start + record_batch]}
            )
            for key in totals:
                totals[key] += int(result.get(key, 0))
        return totals

    def propagate_flag_usage(
        self, hashes: list[str], *, stop: Callable[[], bool] | None = None
    ) -> int:
        """Hand stored flag counts to B7 for pages that do not have them yet.

        Once `stop()` is true no further request starts; the hashes not sent are
        counted in `flag_usage_deferred`, and the next run finds them again
        (their pages still report `flagUsageCurrent: false`).
        """
        record_batch = self.limits()["recordsPerRequest"]
        scheduled = 0
        for start in range(0, len(hashes), record_batch):
            if stop is not None and stop():
                self.flag_usage_deferred += len(hashes) - start
                break
            result = self.client.post(
                "/ingest/generated/flag-usage",
                {"contentSha256s": hashes[start : start + record_batch]},
            )
            scheduled += int(result.get("scheduled", 0))
        return scheduled
