"""Scheduled generated-layer runs exit early once nothing is left to do."""

from __future__ import annotations

import ast
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

import pytest
from generated_fixtures import golden_page

from ingestion.generated import cli, completion
from ingestion.generated.budget import Checkpoint
from ingestion.generated.completion import COMPLETE_PASSES, Completion, code_sha256
from ingestion.generated.ledger import InvalidCheckpoint, validate_checkpoint
from ingestion.generated.provider import (
    Completion as Answer,
)
from ingestion.generated.provider import (
    Provider,
    ProviderConfig,
    ProviderError,
    UsageLimitExceeded,
)
from ingestion.generated.tldr import TLDR_COMMIT, TldrIndex
from ingestion.popularity import PopularityPolicy, default_policy

REPO = Path(__file__).resolve().parents[2]
RELEASE = "2026-12-01T05:00:00Z+debian+abc1234+mandoc:1.14.6"
MARKER_FIELDS = {
    "distro",
    "stage",
    "releaseId",
    "promptVersion",
    "provider",
    "model",
    "endpointSha256",
    "tldrCommit",
    "contractSha256",
    "codeSha256",
}
# An earlier run's spend, two days ago: inside the budget windows.
SPENT_AT = float(int(time.time()) - 2 * 86400)
LEDGER = {
    "version": 1,
    "ledger": [[SPENT_AT, 0.25], [SPENT_AT + 100.5, 0.0125]],
    "pausedUntil": 0.0,
    "totals": {"usd": 0.2625, "requests": 2.0},
}
GOOD = json.dumps(
    {
        "summary": "Lists the files and directories in a given directory.",
        "examples": [
            {"description": "Long list", "command": "ls -l"},
            {"description": "All files", "command": "ls -a"},
            {"description": "Sizes", "command": "ls -lh"},
        ],
        "taskPhrases": ["list files", "show hidden files", "list file sizes"],
    }
)


class Convex:
    """The generated-layer routes over one release; upserted rows are kept."""

    def __init__(self, *names: str):
        self.release: object = RELEASE
        self.names = names or ("ls", "bad")
        self.rows: dict[str, dict] = {}
        self.contract = {
            "schemaVersion": 3,
            "limits": {"candidatesPerPage": 200, "inputsPerRequest": 10, "recordsPerRequest": 25},
        }
        self.posts: list[str] = []
        self.hook = lambda path: None
        self.stale = False

    @staticmethod
    def sha(name: str) -> str:
        return name.encode().hex().ljust(64, "0")

    def _get_json(self, path):
        return self.contract

    def post(self, path, payload):
        self.posts.append(path)
        self.hook(path)
        if path == "/ingest/promotion-source":
            if isinstance(self.release, Exception):
                raise self.release
            return {"distro": payload["distro"], "datasetReleaseId": self.release}
        if path == "/ingest/generated/candidates":
            return {"items": [self.item(name) for name in self.names], "isDone": True}
        if path == "/ingest/generated/inputs":
            pages = [golden_page("ls.1", name=p["name"]) for p in payload["pages"]]
            return {
                "pages": [
                    {
                        "name": page.name,
                        "section": page.section,
                        "contentSha256": self.sha(page.name),
                        "options": page.options,
                        "doc": page.doc,
                    }
                    for page in pages
                ]
            }
        if path == "/ingest/generated/flag-usage":
            return {"scheduled": len(payload["contentSha256s"])}
        assert path == "/ingest/generated"
        for record in payload["records"]:
            self.rows.setdefault(record["contentSha256"], {}).update(record)
        return {"inserted": 0, "updated": len(payload["records"])}

    def item(self, name: str) -> dict:
        row = self.rows.get(self.sha(name))
        return {
            "name": name,
            "section": "1",
            "contentSha256": self.sha(name),
            "hasRecord": row is not None,
            "promptVersion": ((row or {}).get("generated") or {}).get("promptVersion"),
            "tldrCommit": (row or {}).get("tldrCommit"),
            "flagUsageCurrent": not self.stale,
        }

    @property
    def listed(self) -> bool:
        return "/ingest/generated/candidates" in self.posts


class Model(Provider):
    """Valid text for `ls`; `bad` never validates unless it is healed."""

    def __init__(self):
        self.config = ProviderConfig(provider="fake", model="fake-model", api_key="k")
        self.pages: list[str] = []
        self.healed = False
        self.failure: Exception | None = None
        self.finish_reason = "stop"

    def send(self, messages, *, max_tokens):
        if self.failure is not None:
            raise self.failure
        page = "bad" if "bad(1)" in messages[-1]["content"] else "ls"
        self.pages.append(page)
        valid = page == "ls" or self.healed
        text = GOOD.replace("ls -", f"{page} -") if valid else "not json"
        return Answer(text, 900, 300, finish_reason=self.finish_reason)


@pytest.fixture
def env(tmp_path: Path, monkeypatch, caplog):
    for name in list(os.environ):
        if name.startswith("BETTERMAN_GEN_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv("OPENCODE_GO_API_KEY", "k")
    monkeypatch.setenv("BETTERMAN_GEN_ALLOW_PEAK", "1")
    monkeypatch.setenv("BETTERMAN_GEN_RPM", "100000")
    monkeypatch.setattr(cli, "_load_tldr", lambda args: TldrIndex({}, commit=TLDR_COMMIT))
    # Reading the popularity pins is most of a small run, and only orders pages.
    policy = default_policy()
    monkeypatch.setattr(PopularityPolicy, "load", lambda: policy)
    caplog.set_level("INFO")

    class Env:
        path = tmp_path / "checkpoint.json"
        convex = Convex()
        model = Model()

        def run(self, *extra: str, scheduled: bool = True) -> None:
            """One workflow run. Parts are cached per run, as on a fresh runner."""
            self.convex.posts.clear()
            self.model.pages.clear()
            caplog.clear()
            argv = ["run", "--source", "convex", "--checkpoint", str(self.path), *extra]
            assert cli.main([*argv, *(["--skip-when-complete"] if scheduled else [])]) == 0

        def events(self, name: str) -> list[dict]:
            lines = [r.message for r in caplog.records if r.name == "betterman.generated"]
            return [e for e in map(json.loads, lines) if e["event"] == name]

        @property
        def saved(self) -> dict:
            return json.loads(self.path.read_text())

        def edit(self, **fields) -> None:
            self.path.write_text(json.dumps({**self.saved, **fields}))

        def complete(self, passes: int = COMPLETE_PASSES) -> dict:
            """Leave what `passes` complete passes would, with an earlier ledger."""
            self.run()
            marker = {**self.saved["completion"], "passes": passes}
            self.path.write_text(json.dumps({**LEDGER, "completion": marker}))
            return marker

    box = Env()
    monkeypatch.setattr("ingestion.convex_client.ConvexIngestClient", lambda **kwargs: box.convex)
    monkeypatch.setattr(cli, "OpenAICompatibleProvider", lambda config: box.model)
    return box


def test_failed_pages_are_retried_for_five_passes_then_the_run_exits_before_listing(env):
    env.path.write_text(json.dumps(LEDGER))  # an older checkpoint, without a marker
    for passes in range(1, COMPLETE_PASSES + 1):
        env.run()
        assert env.convex.listed
        assert "bad" in env.model.pages  # the failing page gets its retry every time
        assert env.saved["completion"]["passes"] == passes
        [summary] = env.events("generation_summary")
        assert summary["completePasses"] == passes and summary["failedPages"] == 1
        assert env.events("generation_skipped") == []
    assert set(env.saved["completion"]["key"]) == MARKER_FIELDS

    before = env.path.read_bytes()
    env.run()
    assert env.convex.posts == ["/ingest/promotion-source"]
    assert env.model.pages == []
    assert env.path.read_bytes() == before
    [skipped] = env.events("generation_skipped")
    assert skipped["reason"] == "nothing left to do" and skipped["completePasses"] == 5
    assert skipped["releaseId"] == RELEASE
    assert env.events("generation_summary") == []


def test_a_page_that_recovers_on_a_retry_is_kept_and_the_count_goes_on(env):
    env.run()
    env.model.healed = True
    env.run()
    assert env.convex.rows[Convex.sha("bad")]["generated"]["summary"]
    assert env.saved["completion"]["passes"] == 2
    env.run()
    assert env.model.pages == [] and env.convex.listed
    assert env.saved["completion"]["passes"] == 3


def test_an_early_exit_keeps_the_ledger(env):
    env.complete()
    before = {k: env.saved[k] for k in LEDGER}
    env.run()
    assert env.events("generation_skipped")
    assert {k: env.saved[k] for k in LEDGER} == before == LEDGER
    validate_checkpoint(env.path.read_bytes())  # the next run can restore it


def _change(env, monkeypatch, field: str) -> list[str]:
    """Change one input of the run; returns any extra arguments it needs."""
    if field == "distro":
        return ["--distro", "ubuntu"]
    if field == "releaseId":
        env.convex.release = RELEASE.replace("2026-12", "2027-01")
    elif field == "promptVersion":
        monkeypatch.setattr(completion, "PROMPT_VERSION", "b6-v2")
    elif field == "tldrCommit":
        monkeypatch.setattr(completion, "TLDR_COMMIT", "1" * 40)
    elif field == "codeSha256":
        monkeypatch.setattr(completion, "code_sha256", lambda: "2" * 64)
    elif field == "contractSha256":
        env.convex.contract["limits"]["inputResponseBytes"] = 16 * 1024 * 1024
    else:
        name = {"provider": "PROVIDER", "model": "MODEL", "endpointSha256": "BASE_URL"}[field]
        monkeypatch.setenv(f"BETTERMAN_GEN_{name}", "https://other.example/v1")
    return []


# A stage other than staging never uses the marker; see the stored-value test.
@pytest.mark.parametrize("field", sorted(MARKER_FIELDS - {"stage"}))
def test_a_changed_input_forces_a_full_run_and_restarts_the_count(env, monkeypatch, field):
    before = env.complete()
    env.run(*_change(env, monkeypatch, field))
    assert env.convex.listed and env.events("generation_skipped") == []
    after = env.saved["completion"]
    assert after["passes"] == 1
    assert {k for k in MARKER_FIELDS if after["key"][k] != before["key"][k]} == {field}


@pytest.mark.parametrize("field", sorted(MARKER_FIELDS))
@pytest.mark.parametrize("stored", ["changed", "missing"])
def test_a_stored_field_that_does_not_match_forces_a_full_run(env, field, stored):
    marker = env.complete()
    if stored == "changed":
        marker["key"][field] += "x"
    else:
        del marker["key"][field]
    env.edit(completion=marker)
    env.run()
    assert env.convex.listed and env.saved["completion"]["passes"] == 1


def test_run_limits_are_not_part_of_the_marker(env, monkeypatch):
    # A pass that any of these stopped is not complete, so they cannot hide work.
    env.complete()
    for name, value in {
        "BUDGET_FRACTION": "0.25",
        "RUN_CAP_USD": "3",
        "RPM": "7",
        "CONCURRENCY": "1",
        "MAX_ATTEMPTS": "2",
    }.items():
        monkeypatch.setenv(f"BETTERMAN_GEN_{name}", value)
    env.run("--max-minutes", "10")
    assert env.events("generation_skipped") and not env.convex.listed


@pytest.mark.parametrize(
    "damage",
    [
        lambda marker: None,
        lambda marker: [],
        lambda marker: "complete",
        lambda marker: {},
        lambda marker: marker["key"],
        lambda marker: {"key": marker["key"]},
        lambda marker: {"passes": 5},
        lambda marker: {**marker, "key": list(marker["key"].items())},
        lambda marker: {**marker, "key": {**marker["key"], "releaseId": 7}},
        lambda marker: {**marker, "key": {**marker["key"], "futureField": "x"}},
        lambda marker: {**marker, "passes": "5"},
        lambda marker: {**marker, "passes": 5.0},
        lambda marker: {**marker, "passes": True},
        lambda marker: {**marker, "passes": 0},
        lambda marker: {**marker, "passes": 10**9},
        lambda marker: {**marker, "passes": float("nan")},
    ],
)
def test_a_malformed_marker_forces_a_full_run_and_keeps_the_ledger(env, damage):
    env.edit(completion=damage(env.complete()))
    validate_checkpoint(env.path.read_bytes())  # recovery still accepts the ledger
    loaded = Checkpoint.load(env.path)
    assert (loaded.ledger, loaded.totals) == (LEDGER["ledger"], LEDGER["totals"])
    env.run()
    assert env.convex.listed and env.events("generation_skipped") == []
    assert env.saved["completion"]["passes"] == 1
    # The run's own spend was added to the old ledger.
    assert env.saved["ledger"][:2] == LEDGER["ledger"] and env.saved["totals"]["requests"] > 2


def test_a_good_marker_does_not_excuse_a_bad_ledger(env):
    env.complete()
    env.edit(ledger=[[1, "x"]])
    with pytest.raises(InvalidCheckpoint):
        validate_checkpoint(env.path.read_bytes())
    env.edit(ledger=[], version=2)
    with pytest.raises(ValueError, match="unsupported checkpoint version"):
        env.run()


def _time_limit(env, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(cli, "_clock", lambda: now[0])

    def hook(path):
        now[0] += 120 * (path == "/ingest/generated/inputs")

    env.convex.hook = hook
    return ["--max-minutes", "1"]


def _listing_limit(env, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(cli, "_clock", lambda: now[0])
    monkeypatch.setattr(cli, "LISTING_CHECK_EVERY", 1)

    def hook(path):
        now[0] += 120 * (path == "/ingest/generated/candidates")

    env.convex.hook = hook
    return ["--max-minutes", "1"]


def _run_cap(env, monkeypatch):
    monkeypatch.setenv("BETTERMAN_GEN_RUN_CAP_USD", "0.000001")


def _provider_limit(env, monkeypatch):
    env.model.failure = UsageLimitExceeded("Go usage limit exceeded")


def _provider_error(env, monkeypatch):
    env.model.failure = ProviderError("HTTP 401")


def _provider_stop(env, monkeypatch):
    env.model.finish_reason = "insufficient_system_resource"


def _missing_input(env, monkeypatch):
    post = env.convex.post

    def empty(path, payload):
        return {"pages": []} if path == "/ingest/generated/inputs" else post(path, payload)

    env.convex.post = empty


def _release_changes(env, monkeypatch):
    def hook(path):
        if path == "/ingest/generated":
            env.convex.release = "another release"

    env.convex.hook = hook


def _release_unread_at_the_end(env, monkeypatch):
    def hook(path):
        if path == "/ingest/generated":
            env.convex.release = RuntimeError("Convex ingest HTTP 503")

    env.convex.hook = hook


@pytest.mark.parametrize(
    ("cause", "reason"),
    [
        (_time_limit, "run time limit"),
        (_listing_limit, "candidate listing stopped"),
        (_run_cap, "run cap reached"),
        (_provider_limit, "provider usage limit"),
        (_provider_error, "provider errors"),
        (_provider_stop, "provider errors"),
        (_missing_input, "page inputs missing"),
        (_release_changes, "active release changed or unread"),
        (_release_unread_at_the_end, "active release changed or unread"),
    ],
)
def test_an_incomplete_pass_leaves_no_marker(env, monkeypatch, cause, reason):
    env.complete(passes=COMPLETE_PASSES - 1)  # one more complete pass would allow the exit
    env.run(*(cause(env, monkeypatch) or []))
    [summary] = env.events("generation_summary")
    assert summary["incompletePass"] == reason and "completePasses" not in summary
    assert "completion" not in env.saved


def test_flag_usage_left_for_the_next_run_leaves_no_marker(env, monkeypatch):
    env.complete(passes=COMPLETE_PASSES - 1)
    env.convex.names, env.convex.stale = ("ls",), True
    monkeypatch.setattr(cli, "HANDOVER_GRACE_SECONDS", 0.0)
    now = [0.0]
    monkeypatch.setattr(cli, "_clock", lambda: now[0])
    is_destructive = cli.is_destructive

    def slow(name):  # the limit passes while the last batch is being checked
        now[0] = 120.0
        return is_destructive(name)

    monkeypatch.setattr(cli, "is_destructive", slow)
    env.run("--max-minutes", "1")
    [summary] = env.events("generation_summary")
    assert "stoppedAtTimeLimit" not in summary and summary["flagUsageDeferred"] == 1
    assert summary["incompletePass"] == "flag usage deferred"
    assert "completion" not in env.saved


def test_a_page_too_large_to_read_does_not_keep_a_pass_incomplete(env):
    # Convex refuses it on every run until its limits, a marker field, change.
    post = env.convex.post

    def refuse(path, payload):
        if path != "/ingest/generated/inputs":
            return post(path, payload)
        pages = [{**p, "reason": "input too large", "bytes": 9_000_000} for p in payload["pages"]]
        return {"pages": [], "skipped": pages}

    env.convex.post = refuse
    env.run()
    [summary] = env.events("generation_summary")
    assert summary["inputTooLarge"] == 2 and summary["completePasses"] == 1


@pytest.mark.parametrize("path", ["candidates", "inputs", ""])
def test_a_failed_run_leaves_no_marker(env, path):
    env.complete(passes=COMPLETE_PASSES - 1)

    def hook(posted):
        if posted == f"/ingest/generated/{path}".rstrip("/"):
            raise RuntimeError("Convex ingest HTTP 500")

    env.convex.hook = hook
    with pytest.raises(RuntimeError, match="HTTP 500"):
        env.run()
    assert "completion" not in env.saved
    assert env.saved["ledger"][:2] == LEDGER["ledger"]


@pytest.mark.parametrize("release", [RuntimeError("Convex ingest HTTP 409"), None, "", 7], ids=repr)
def test_an_unreadable_release_means_a_full_run_and_no_marker(env, release):
    env.complete()
    env.convex.release = release
    env.run()
    assert env.convex.listed and env.model.pages and env.events("generation_skipped") == []
    assert env.events("active_release_unread") and env.events("generation_summary")
    assert "completion" not in env.saved


SPECIAL_FLAGS = [
    ["--dry-run"],
    ["--limit", "5"],
    ["--no-llm"],
    ["--refresh-page"],
    ["--refresh-prompt"],
    ["--no-write"],
    ["--no-tldr"],
    ["--sections", "1"],
    ["--stage", "prod"],
]


@pytest.mark.parametrize(
    ("scheduled", "extra"),
    [(False, []), *((s, flags) for s in (False, True) for flags in SPECIAL_FLAGS)],
)
def test_manual_and_special_runs_neither_use_nor_write_the_marker(env, scheduled, extra):
    env.run(*extra, scheduled=scheduled)
    assert "completion" not in env.saved

    marker = env.complete()
    env.run(*extra, scheduled=scheduled)
    assert env.convex.listed and env.events("generation_skipped") == []
    assert "/ingest/promotion-source" not in env.convex.posts
    assert env.saved["completion"] == marker  # carried along for the schedule


def test_without_a_key_the_marker_is_not_used(env, monkeypatch):
    marker = env.complete()
    monkeypatch.delenv("OPENCODE_GO_API_KEY")
    env.run()
    assert env.convex.listed and env.saved["completion"] == marker


def test_the_marker_round_trips_and_is_absent_until_set(tmp_path: Path):
    path = tmp_path / "checkpoint.json"
    checkpoint = Checkpoint.load(path)
    checkpoint.save()
    assert set(json.loads(path.read_text())) == set(LEDGER)
    checkpoint.completion = Completion({"distro": "debian"}, 3)
    checkpoint.save()
    assert Checkpoint.load(path).completion == Completion({"distro": "debian"}, 3)


def test_the_code_hash_covers_every_file_of_the_package(tmp_path: Path):
    package = shutil.copytree(
        completion._PACKAGE, tmp_path / "generated", ignore=shutil.ignore_patterns("__pycache__")
    )
    shared = tmp_path / "popularity.py"
    shutil.copy(*completion._SHARED, shared)
    base = code_sha256(package, (shared,))
    assert base == code_sha256()

    (package / "__pycache__").mkdir()
    (package / "__pycache__" / "x.pyc").write_bytes(b"x")
    assert code_sha256(package, (shared,)) == base
    for path in [*package.glob("*.py"), *package.glob("prompts/*"), shared]:
        text = path.read_text()
        path.write_text(text + "\n")
        assert code_sha256(package, (shared,)) != base, path.name
        path.write_text(text)
    (package / "new.py").write_text("")
    assert code_sha256(package, (shared,)) != base


def test_the_code_hash_covers_the_convex_code_that_builds_inputs(tmp_path):
    assert [path.name for path in completion._CONVEX] == ["generated.ts", "_generatedLayer.ts"]
    assert all(path.is_file() for path in completion._CONVEX)
    source = tmp_path / "generated.ts"
    source.write_text("a")
    before = completion.code_sha256(convex=(source,))
    source.write_text("b")
    changed = completion.code_sha256(convex=(source,))
    source.unlink()
    assert len({before, changed, completion.code_sha256(convex=(source,))}) == 3


def test_the_code_hash_accounts_for_every_module_the_package_imports():
    # A new import from elsewhere in `ingestion` must be hashed (completion.py,
    # `_SHARED`) or listed here because it cannot change what a pass covers.
    not_hashed = {
        "convex_client",  # HTTP transport
        "db",  # log timestamps and JSON
        "http_read",  # HTTP transport
        "mandoc_parser",  # --source cache only
    }
    imported = {
        node.module.split(".")[1]
        for path in completion._PACKAGE.glob("*.py")
        for node in ast.walk(ast.parse(path.read_text()))
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("ingestion.")
    }
    assert imported - {"generated"} - not_hashed == {p.stem for p in completion._SHARED}


@pytest.mark.parametrize(("event", "expected"), [("schedule", True), ("workflow_dispatch", False)])
def test_the_workflow_uses_the_marker_only_on_schedule(tmp_path: Path, event, expected):
    source = (REPO / ".github/workflows/generate-layer.yml").read_text()
    [setting] = re.findall(r"^ +SKIP_WHEN_COMPLETE: (.+)$", source, flags=re.M)
    assert setting == "${{ github.event_name == 'schedule' && 'true' || 'false' }}"
    step = source.split("- name: Build generated layer\n", 1)[1].split("\n      - name:", 1)[0]
    script = step.split("run: |\n", 1)[1]
    (tmp_path / "ingestion").mkdir()
    uv = tmp_path / "uv"
    uv.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
    uv.chmod(0o755)
    env = {
        "PATH": f"{tmp_path}:{os.environ['PATH']}",
        "RUNNER_TEMP": str(tmp_path),
        "CONVEX_HTTP_URL": "https://test.invalid",
        "CONVEX_INGEST_SECRET": "s",
        "OPENCODE_GO_API_KEY": "k",
        "BETTERMAN_GEN_MAX_MINUTES": "285",
        "DISTRO": "debian",
        "STAGE": "staging",
        "LIMIT": "",
        "DEFAULT_BRANCH": "main",
        "GITHUB_REF_NAME": "main",
        "DRY_RUN": "false",
        "LLM": "true",
        "REFRESH_PAGE": "false",
        "SKIP_WHEN_COMPLETE": "true" if event == "schedule" else "false",
    }
    result = subprocess.run(
        ["bash", "-c", script], cwd=tmp_path, env=env, capture_output=True, text=True, check=True
    )
    assert ("--skip-when-complete" in result.stdout.split()) is expected
