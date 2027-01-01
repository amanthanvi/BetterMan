"""How a run lists the pages of a release and what it makes of odd answers."""

from __future__ import annotations

import json

import pytest
from generated_fixtures import golden_page

from ingestion.generated import cli, store
from ingestion.generated.store import MAX_EMPTY_PAGES, GeneratedStore
from ingestion.generated.tldr import TLDR_COMMIT, TldrIndex

EVIDENCE = ["listingEvidence"]


class Convex:
    """One release. It refuses to answer more than a fixed number of requests."""

    def __init__(self, *, size: int = 200, cap: int = 60, features: object = None):
        self.features = features
        self.release: object = "A"
        self.total: object = ...  # What it really has, unless a test says otherwise.
        self.size = size
        self.cap = cap
        self.pages = [
            {"name": f"p{i:04}", "section": ("1", "3", "1ssl", "3pm")[i % 4], "indexed": i < 470}
            for i in range(1072)
        ]
        # A name in two sections and a text on two pages are both ordinary.
        self.pages[471] |= {"name": "p0470", "text": "p0471"}
        self.pages[473] |= {"text": "p0472"}
        self.rows = {self.sha(page) for page in self.pages[20:]}  # 20 pages are new.
        self.stale: set[str] = set()
        self.lists: list[dict] = []
        self.reads: list[dict] = []
        self.upserts: list[dict] = []
        self.usage: list[str] = []

    @staticmethod
    def sha(page: dict) -> str:
        return page.get("text", page["name"]).encode().hex().ljust(64, "0")

    def _get_json(self, path):
        limits = {"candidatesPerPage": self.size, "inputsPerRequest": 10, "recordsPerRequest": 25}
        contract = {"schemaVersion": 3, "limits": limits}
        return contract if self.features is None else {**contract, "features": self.features}

    def post(self, path, payload):
        self.cap -= 1
        assert self.cap >= 0, "too many requests"
        if path == "/ingest/generated/candidates":
            self.lists.append(payload)
            return self.evidence(self.list(payload), payload)
        if path == "/ingest/generated/inputs":
            self.reads += payload["pages"]
            page = golden_page("ls.1", name="ls")
            return {
                "pages": [
                    {**p, "contentSha256": self.sha(p), "options": page.options, "doc": page.doc}
                    for p in self.pages
                    if {"name": p["name"], "section": p["section"]} in payload["pages"]
                ]
            }
        if path == "/ingest/generated/flag-usage":
            self.usage += payload["contentSha256s"]
            return {"scheduled": len(payload["contentSha256s"])}
        self.upserts += payload["records"]
        return {"inserted": len(payload["records"]), "updated": 0}

    def evidence(self, answer: dict, listing: dict) -> dict:
        """What a deployment with the feature adds to a listing, unless `release` is None."""
        if self.features != EVIDENCE or self.release is None:
            return answer
        named = {"release": self.release}
        if listing["cursor"] is not None:
            return {**answer, **named}
        there = [page for page in self.pages if listing["section"] in (None, page["section"])]
        total = len(there) if self.total is ... else self.total
        return {**answer, **named, **({} if total == "left out" else {"total": total})}

    def list(self, payload):
        pages = [page for page in self.pages if payload["section"] in (None, page["section"])]
        start = int(payload["cursor"] or 0)
        found = pages[start : start + payload["limit"]]
        return {
            "items": [self.item(page) for page in found],
            "isDone": start + len(found) >= len(pages),
            "continueCursor": str(start + len(found)),
        }

    def item(self, page: dict) -> dict:
        has_row = self.sha(page) in self.rows
        return {
            "name": page["name"],
            "section": page["section"],
            "contentSha256": self.sha(page),
            "indexable": page["indexed"],
            "hasRecord": has_row,
            "promptVersion": "b6-v1" if has_row else None,
            "tldrCommit": TLDR_COMMIT if has_row else None,
            "suppressed": [],
            "flagUsageCurrent": page["name"] not in self.stale,
            "popularityScore": page.get("demand", 0),
        }


@pytest.fixture
def run(monkeypatch):
    monkeypatch.delenv("OPENCODE_GO_API_KEY", raising=False)
    monkeypatch.setattr(cli, "_load_tldr", lambda args: TldrIndex({}, commit=TLDR_COMMIT))

    def run(convex: Convex, *extra: str) -> tuple[list[str], list[str]]:
        monkeypatch.setattr("ingestion.convex_client.ConvexIngestClient", lambda **kwargs: convex)
        assert cli.main(["run", "--source", "convex", *extra]) == 0
        return [json.dumps(record, sort_keys=True) for record in convex.upserts], convex.usage

    return run


@pytest.fixture
def never_paid(monkeypatch):
    class Paid:
        def __init__(self, config):
            self.config = config

        def __getattr__(self, name):
            raise AssertionError("the model was asked")

    monkeypatch.setattr(cli, "OpenAICompatibleProvider", Paid)
    monkeypatch.setenv("BETTERMAN_GEN_ALLOW_PEAK", "1")
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "k")


def answer(cursor: object, *names: str, done: bool = False) -> dict:
    page = {"section": "1", "indexed": True}
    items = [Convex().item({**page, "name": name}) for name in names]
    return {"items": items, "isDone": done, "continueCursor": cursor}


def scripted(answers: list[dict]) -> Convex:
    """Gives these answers in turn, and refuses to be asked for more."""
    convex, script = Convex(cap=len(answers)), iter(answers)
    convex.list = lambda payload: next(script)
    return convex


def names(convex: Convex) -> list[str]:
    found = GeneratedStore(convex).candidates(stage="staging", distro="debian", section=None)
    return [item.candidate.name for item in found]


@pytest.mark.parametrize(
    ("answers", "requests"),
    [
        ([{}], 1),  # What the client makes of an empty HTTP 200 body.
        ([{"items": []}], 1),
        ([answer(None, "a")], 1),
        ([answer("", "a")], 1),
        ([answer("A", "a"), answer("A", "b")], 2),
        ([answer("A", "a"), answer("B", "b"), answer("A", "c"), answer("", done=True)], 3),
        ([answer(f"{i}") for i in range(MAX_EMPTY_PAGES + 5)], MAX_EMPTY_PAGES + 1),
        ([answer("A", "a", "b"), answer("B", "c", "a")], 2),
        ([answer("A", "a"), answer("", "a", done=True)], 2),  # Perhaps with an older state.
    ],
    ids=[
        "empty",
        "no end",
        "no cursor",
        "blank",
        "stuck",
        "circular",
        "nothing on it",
        "a page twice",
        "twice at the end",
    ],
)
def test_an_answer_that_leads_nowhere_fails_the_listing(answers, requests):
    convex = scripted(answers)
    with pytest.raises(RuntimeError, match="candidates|twice"):
        names(convex)
    assert len(convex.lists) == requests


def test_empty_pages_and_an_empty_release_are_no_failure():
    gaps = [answer(f"{i}") for i in range(MAX_EMPTY_PAGES)]
    more = [answer(f"more {i}") for i in range(MAX_EMPTY_PAGES)]
    convex = scripted([*gaps, answer("x", "a"), *more, answer("", "b", done=True)])
    assert names(convex) == ["a", "b"] and convex.cap == 0
    assert names(scripted([answer("", done=True)])) == []
    assert names(scripted([answer("A", "a"), answer("A", done=True)])) == ["a"]


def test_a_listing_of_ever_new_pages_ends_without_a_time_limit(monkeypatch):
    monkeypatch.setattr(store, "MAX_LISTING_REQUESTS", 4)
    convex = scripted([answer(f"{i}", f"page {i}") for i in range(9)])
    with pytest.raises(RuntimeError, match="does not end"):
        names(convex)
    assert len(convex.lists) == 4
    last = [answer(f"{i}", f"page {i}") for i in range(3)] + [answer("", "z", done=True)]
    assert len(names(scripted(last))) == 4


def verified(caplog) -> tuple[bool, bool]:
    """What the start and the summary of the last run say about its listing."""
    events = [json.loads(r.message) for r in caplog.records if r.name == "betterman.generated"]
    last = {
        event["event"]: event["listingVerified"] for event in events if "listingVerified" in event
    }
    return last["generation_started"], last["generation_summary"]


def stopped(caplog) -> bool:
    """Whether the summary says that the time limit cut the listing off."""
    summary = json.loads(caplog.records[-1].message)
    assert summary["event"] == "generation_summary"
    cut_off = summary.get("listingComplete") is False and summary.get("stoppedAtTimeLimit") is True
    return cut_off and verified(caplog) == (False, False)


def test_the_time_limit_ends_a_listing_between_requests(run, monkeypatch, caplog):
    convex, now = Convex(), [0.0]

    def slow(payload):
        now[0] += 25.0
        return answer(f"{now[0]}")

    monkeypatch.setattr(convex, "list", slow)
    monkeypatch.setattr(cli, "_clock", lambda: now[0])
    caplog.set_level("INFO")
    assert run(convex, "--no-llm", "--max-minutes", "1") == ([], [])
    assert len(convex.lists) == 3  # At 75 of 60 seconds.
    assert stopped(caplog)


def test_no_section_is_listed_past_the_time_limit(run, monkeypatch, caplog):
    # Each answer ends its section, so nothing but the limit comes between two requests.
    convex, now = Convex(features=EVIDENCE), [0.0]
    convex.total = 0

    def slow(payload):
        now[0] += 61.0
        return answer("", done=True)

    monkeypatch.setattr(convex, "list", slow)
    monkeypatch.setattr(cli, "_clock", lambda: now[0])
    caplog.set_level("INFO")
    assert run(convex, "--no-llm", "--sections", "1,8,5,7", "--max-minutes", "1") == ([], [])
    assert len(convex.lists) == 1 and stopped(caplog)


def test_no_listing_starts_past_the_time_limit(run, monkeypatch, caplog):
    convex, now = Convex(features=EVIDENCE), [0.0]

    def slow(args):  # Fetching tldr-pages comes first.
        now[0] = 61.0
        return TldrIndex({}, commit=TLDR_COMMIT)

    monkeypatch.setattr(cli, "_load_tldr", slow)
    monkeypatch.setattr(cli, "_clock", lambda: now[0])
    caplog.set_level("INFO")
    assert run(convex, "--no-llm", "--max-minutes", "1") == ([], [])
    assert convex.lists == [] and stopped(caplog)


def test_a_listing_that_ends_just_past_the_limit_is_still_counted(run, monkeypatch, caplog):
    convex, now = Convex(features=EVIDENCE), [0.0]
    convex.pages = convex.pages[:550]
    plain = convex.list

    def slow(payload):
        found = plain(payload)
        now[0] = 61.0 if found["isDone"] else 0.0
        return found

    convex.list = slow
    monkeypatch.setattr(cli, "_clock", lambda: now[0])
    caplog.set_level("INFO")
    assert run(convex, "--no-llm", "--max-minutes", "1") == ([], [])
    summary = json.loads(caplog.records[-1].message)
    assert "listingComplete" not in summary and summary["stoppedAtTimeLimit"] is True
    assert verified(caplog) == (True, True)
    convex.total, now[0] = 551, 0.0
    with pytest.raises(RuntimeError, match="listed 550 of 551 pages"):
        run(convex, "--no-llm", "--max-minutes", "1")


@pytest.mark.parametrize("extra", [[], ["--sections", "1,8,3pm"]], ids=["all", "sections"])
def test_a_listing_that_has_every_page_is_verified(run, caplog, extra):
    caplog.set_level("INFO")
    plain, proven = Convex(), Convex(features=EVIDENCE)  # Section 8 has no pages.
    work = run(plain, "--no-llm", *extra)
    assert verified(caplog) == (False, False)  # An older deployment cannot prove it.
    caplog.clear()
    assert run(proven, "--no-llm", *extra) == work
    assert verified(caplog) == (True, True)


def ends_early(convex: Convex):
    plain = convex.list
    return lambda payload: {**plain(payload), "isDone": True}


@pytest.mark.parametrize(
    "broken",
    [
        ends_early,
        lambda convex: lambda payload: answer("", done=True),
    ],
    ids=["ends early", "nothing at all"],
)
def test_a_listing_without_every_page_stops_before_any_work(run, never_paid, broken):
    convex = Convex(features=EVIDENCE)
    convex.list = broken(convex)
    with pytest.raises(RuntimeError, match=r"listed \d+ of 1072 pages"):
        run(convex)
    assert (convex.reads, convex.upserts, convex.usage) == ([], [], [])


def test_each_section_is_counted_on_its_own(run):
    convex = Convex(features=EVIDENCE)
    plain = convex.list
    convex.list = lambda payload: {
        **plain(payload),
        "items": [item for item in plain(payload)["items"] if item["name"] != "p1071"],
    }
    with pytest.raises(RuntimeError, match="listed 267 of 268 pages"):
        run(convex, "--no-llm", "--sections", "1,3pm")
    assert (convex.upserts, convex.usage) == ([], [])


def test_pages_of_another_section_are_no_answer(run):
    convex = Convex(features=EVIDENCE)  # Every section has 268 pages, so the count is right.
    plain = convex.list
    convex.list = lambda payload: plain({**payload, "section": "3"})
    with pytest.raises(RuntimeError, match="another section than 1"):
        run(convex, "--no-llm", "--sections", "1")
    assert (convex.upserts, convex.usage) == ([], [])


def test_a_counted_listing_may_take_as_many_requests_as_it_needs(monkeypatch):
    # The worst that Convex may send: one page at a time, and gaps before each and the end.
    monkeypatch.setattr(store, "MAX_LISTING_REQUESTS", 4)
    answers = []
    for name in ("a", "b", ""):
        answers += [answer(f"{name} {i}") for i in range(MAX_EMPTY_PAGES)]
        answers.append(answer(name, name) if name else answer("", done=True))
    answers = [{**each, "release": "A"} for each in answers]
    answers[0]["total"] = 2
    convex = scripted(answers)
    assert names(convex) == ["a", "b"] and convex.cap == 0


@pytest.mark.parametrize("pages", [150, 1072], ids=["one answer", "many answers"])
def test_a_listing_is_not_verified_before_its_end(pages):
    release = Convex(features=EVIDENCE)
    release.pages = release.pages[:pages]
    convex = GeneratedStore(release)
    assert convex.listing_verified is False
    listing = convex.candidates(stage="staging", distro="debian", section=None)
    next(listing)
    assert convex.listing_verified is False
    assert len(list(listing)) == pages - 1 and convex.listing_verified is True


def test_a_refused_cursor_fails_the_run_and_the_next_one_starts_again(run):
    # Convex may do that when another release has become active.
    convex = Convex(features=EVIDENCE)
    plain = convex.list

    def refused(payload):
        if payload["cursor"] is not None:
            raise RuntimeError("Convex ingest HTTP 400")
        return plain(payload)

    convex.list = refused
    with pytest.raises(RuntimeError, match="HTTP 400"):
        run(convex, "--no-llm")
    assert (convex.upserts, convex.usage, len(convex.lists)) == ([], [], 2)
    convex.list = plain
    assert len(run(convex, "--no-llm")[0]) == 20 and convex.lists[2]["cursor"] is None


def test_a_listing_with_too_many_pages_stops_at_once(run):
    convex = Convex(features=EVIDENCE)
    convex.total = 150
    with pytest.raises(RuntimeError, match="listed 200 of 150 pages"):
        run(convex, "--no-llm")
    assert len(convex.lists) == 1


@pytest.mark.parametrize("total", ["left out", -1, True, "1072"])
def test_a_total_that_is_missing_or_wrong_fails_the_run(run, total):
    convex = Convex(features=EVIDENCE)
    convex.total = total
    with pytest.raises(RuntimeError, match="how many pages"):
        run(convex, "--no-llm")
    assert (convex.upserts, convex.usage) == ([], [])


def test_a_release_whose_total_is_unknown_is_listed_but_not_verified(run, caplog):
    caplog.set_level("INFO")
    convex = Convex(features=EVIDENCE)
    convex.total = None
    assert len(run(convex, "--no-llm")[0]) == 20
    assert verified(caplog) == (False, False)


@pytest.mark.parametrize("extra", [[], ["--sections", "1,3"]], ids=["pages", "sections"])
def test_every_answer_to_a_listing_names_the_same_release(run, extra):
    convex = Convex(features=EVIDENCE)
    plain = convex.list

    def switched(payload):
        convex.release = "A" if len(convex.lists) == 1 else "B"
        return plain(payload)

    convex.list = switched
    if extra:
        convex.pages = convex.pages[:400]  # One answer for each section.
    with pytest.raises(RuntimeError, match="from 'A' to 'B'"):
        run(convex, "--no-llm", *extra)
    assert len(convex.lists) == 2 and (convex.upserts, convex.usage) == ([], [])


@pytest.mark.parametrize("release", [None, "", "  ", 7])
def test_a_release_that_no_answer_names_is_not_one_release(run, release):
    convex = Convex(features=EVIDENCE)
    convex.release = release
    with pytest.raises(RuntimeError, match="did not name the release"):
        run(convex, "--no-llm")
    assert len(convex.lists) == 1 and (convex.upserts, convex.usage) == ([], [])


def read_older_contract(convex: Convex) -> Convex:
    """The deployment changed after the run had read the contract."""
    convex._get_json = Convex()._get_json
    return convex


@pytest.mark.parametrize(("first", "then"), [(None, "A"), ("A", None)], ids=str)
def test_a_deployment_while_listing_could_hide_a_release_change(run, first, then):
    convex = read_older_contract(Convex(features=EVIDENCE))
    plain = convex.list

    def changed(payload):
        convex.release = first if len(convex.lists) == 1 else then
        return plain(payload)

    convex.list = changed
    with pytest.raises(RuntimeError, match="another version of Convex was deployed"):
        run(convex, "--no-llm")
    assert (convex.upserts, convex.usage) == ([], [])


@pytest.mark.parametrize(("indexed", "work"), [(False, 0), (None, 1)], ids=str)
def test_a_section_asked_for_is_listed_whole_but_not_all_of_it_is_work(run, indexed, work):
    # Only a release from before the index policy, which says nothing, has all of it generated.
    convex = Convex(features=EVIDENCE)
    convex.pages = [{"name": "new", "section": "3", "indexed": indexed}]
    run(convex, "--no-llm", "--sections", "3")
    assert (len(convex.reads), len(convex.upserts)) == (work, work)


def test_the_page_in_most_demand_comes_first(run):
    convex = Convex(features=EVIDENCE)
    page = {"section": "1", "indexed": True}
    convex.pages = [{**page, "name": "a", "demand": 1}, {**page, "name": "b", "demand": 9}]
    [record] = run(convex, "--no-llm", "--limit", "1")[0]
    assert json.loads(record)["contentSha256"] == convex.sha(convex.pages[1])


def test_a_release_change_after_the_listing_mixes_and_loses_nothing(run, caplog):
    caplog.set_level("INFO")
    convex = Convex(features=EVIDENCE)
    page = {"section": "1", "indexed": True}
    convex.pages = [{**page, "name": name} for name in ("kept", "changed", "gone", "old")]
    kept, _, _, old = (convex.sha(page) for page in convex.pages)
    convex.rows, convex.stale = {old}, {"old"}
    plain = convex.post

    def post(path, payload):
        if path.endswith("/inputs"):
            convex.pages = [{**page, "name": "kept"}, {**page, "name": "changed", "text": "new"}]
        return plain(path, payload)

    convex.post = post
    run(convex, "--no-llm")
    assert [record["contentSha256"] for record in convex.upserts] == [kept]
    assert convex.usage == [old]
    assert json.loads(caplog.records[-1].message)["missingInput"] == 2


def test_a_total_that_comes_without_a_promise_counts_too(run, caplog):
    caplog.set_level("INFO")
    convex = read_older_contract(Convex(features=EVIDENCE))
    assert len(run(convex, "--no-llm")[0]) == 20 and verified(caplog) == (True, True)
    convex = read_older_contract(Convex(features=EVIDENCE))
    convex.list = ends_early(convex)
    with pytest.raises(RuntimeError, match="listed 200 of 1072 pages"):
        run(convex, "--no-llm")
    assert convex.upserts == []


@pytest.mark.parametrize("features", [[], "listingEvidence"], ids=repr)
def test_nothing_is_required_of_a_deployment_that_promises_nothing(run, features):
    convex = Convex(features=features)
    convex.list = ends_early(convex)
    assert len(run(convex, "--no-llm")[0]) == 20
