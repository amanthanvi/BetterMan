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

# Convex may send a page with nothing on it before the end of a listing, but not several in a row.
# The largest release so far takes about 540 requests; the limit is for a listing whose number of
# pages is not known.
MAX_EMPTY_PAGES = 3
MAX_LISTING_REQUESTS = 5_000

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
        # Whether listings name the release and count its pages: by the contract, or by the
        # first answer when Convex was deployed in between. No later answer may differ.
        self._evidence = False
        self._answered = False
        self._release: str | None = None
        # Listings begun, and those that ended with the release's own number of pages.
        self._listings = 0
        self._counted = 0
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
        features = payload.get("features")
        self._evidence = isinstance(features, list) and "listingEvidence" in features
        return payload

    def limits(self) -> dict[str, int]:
        if self._limits is None:
            self.require_contract()
        assert self._limits is not None
        return self._limits

    @property
    def listing_verified(self) -> bool:
        return 0 < self._listings == self._counted

    def _check_release(self, answer: dict) -> None:
        """Another release can become active between any two requests of a listing.

        After it, inputs are matched by the hash of their text, so a run may finish.
        """
        release = answer.get("release")
        if not self._answered:
            self._evidence = self._evidence or release is not None
            if self._evidence and not (isinstance(release, str) and release.strip()):
                raise RuntimeError("Convex did not name the release it answered from")
            self._answered, self._release = True, release
        elif (release is None) != (self._release is None):
            raise RuntimeError("another version of Convex was deployed during the listing")
        elif release != self._release:
            raise RuntimeError(f"the active release changed from {self._release!r} to {release!r}")

    def candidates(
        self,
        *,
        stage: str,
        distro: str,
        section: str | None,
        stop: Callable[[], bool] | None = None,
    ) -> Iterator[RemoteCandidate]:
        """Every page of a section, or of the release.

        `stop` is asked before every request; once it is true the listing ends early.
        A finished listing must have as many pages as the release says. An older
        deployment does not say, nor does one for a release that activation did not
        check; then only Convex's word ends the listing, and it is not verified.
        """
        page_size = self.limits()["candidatesPerPage"]
        cursor: str | None = None
        used = {""}
        listed: set[tuple[str, str]] = set()
        empty = 0
        total: int | None = None
        self._listings += 1
        requests, most = 0, MAX_LISTING_REQUESTS
        while requests < most:
            requests += 1
            if stop is not None and stop():
                return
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
            items, done = result.get("items"), result.get("isDone")
            if not isinstance(items, list) or not isinstance(done, bool):
                raise RuntimeError("unexpected candidates response")
            self._check_release(result)
            if section is not None and any(item["section"] != section for item in items):
                raise RuntimeError(f"Convex listed pages of another section than {section}")
            if self._evidence and cursor is None:
                total = result.get("total", -1)
                if total is not None and (type(total) is not int or total < 0):
                    raise RuntimeError("Convex did not say how many pages it lists")
                if total is not None:
                    most = (total + 1) * (MAX_EMPTY_PAGES + 1)
            following = result.get("continueCursor")
            for item in items:
                page = (item["name"], item["section"])
                if page in listed:  # And perhaps with an older state, which must not count.
                    raise RuntimeError(f"Convex listed {page} twice")
                listed.add(page)
            if total is not None and (len(listed) > total or (done and len(listed) < total)):
                raise RuntimeError(f"Convex listed {len(listed)} of {total} pages")
            if not done:
                # An answer that leads nowhere new must not go on for ever.
                empty = 0 if items else empty + 1
                if not isinstance(following, str) or following in used or empty > MAX_EMPTY_PAGES:
                    raise RuntimeError("the candidates listing does not advance")
                used.add(following)
            for item in items:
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
            if done:
                self._counted += total is not None
                return
            cursor = following
        raise RuntimeError("the candidates listing does not end")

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
