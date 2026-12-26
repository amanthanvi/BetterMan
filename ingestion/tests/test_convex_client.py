import json
import ssl
from http.client import HTTPException, IncompleteRead, RemoteDisconnected
from io import BytesIO
from unittest.mock import Mock
from urllib.error import HTTPError, URLError

import pytest

from ingestion.convex_client import (
    REQUIRED_DECLARATION_COUNTS,
    REQUIRED_FUNCTIONS,
    REQUIRED_SCHEMA_VERSION,
    ActivationPending,
    ConvexContractError,
    ConvexIngestClient,
)


def _http_error(status: int, body: bytes = b"") -> HTTPError:
    return HTTPError("https://test.convex.site/ingest/pages", status, "Failure", {}, BytesIO(body))


@pytest.mark.parametrize(
    "failure",
    [
        _http_error(503, b"outage"),
        _http_error(429, b"slow down"),
        URLError("unreachable"),
        TimeoutError("timed out"),
        RemoteDisconnected("closed"),
        IncompleteRead(b""),
        ssl.SSLError("decryption failed"),
        BytesIO(b"<html>bad gateway</html>"),
        BytesIO(b"\xff\xfe"),
    ],
    ids=[
        "503",
        "429",
        "unreachable",
        "timeout",
        "disconnect",
        "incomplete-read",
        "ssl",
        "non-json-body",
        "non-utf8-body",
    ],
)
def test_idempotent_posts_retry_transient_failures(monkeypatch, failure):
    request = Mock(side_effect=[failure, BytesIO(b'{"inserted":1,"skipped":0}')])
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    sleep = Mock()
    monkeypatch.setattr("ingestion.convex_client.time.sleep", sleep)
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    assert client.post("/ingest/pages/storage", {}) == {"inserted": 1, "skipped": 0}
    assert request.call_count == 2
    sleep.assert_called_once()


def test_the_promotion_source_read_retries_transient_failures(monkeypatch):
    # The generated-layer run reads the active release ID here; one blip must
    # not cost a scheduled run its completion marker.
    body = b'{"distro":"debian","datasetReleaseId":"r1"}'
    request = Mock(side_effect=[_http_error(503, b"outage"), BytesIO(body)])
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    assert client.post("/ingest/promotion-source", {})["datasetReleaseId"] == "r1"
    assert request.call_count == 2


def _unreadable_http_error(status: int, read_error: BaseException) -> HTTPError:
    class UnreadableError(HTTPError):
        def read(self, *args: object, **kwargs: object) -> bytes:
            raise read_error

    return UnreadableError(
        "https://test.convex.site/ingest/pages",
        status,
        "Failure",
        {},
        BytesIO(b""),
    )


@pytest.mark.parametrize(
    "read_error",
    [IncompleteRead(b""), TimeoutError("timed out")],
    ids=["incomplete-read", "timeout"],
)
def test_503_retries_when_error_body_cannot_be_read(monkeypatch, read_error):
    request = Mock(
        side_effect=[
            _unreadable_http_error(503, read_error),
            BytesIO(b'{"inserted":1,"skipped":0}'),
        ]
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    sleep = Mock()
    monkeypatch.setattr("ingestion.convex_client.time.sleep", sleep)
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    assert client.post("/ingest/pages/storage", {}) == {"inserted": 1, "skipped": 0}
    assert request.call_count == 2
    sleep.assert_called_once_with(1.0)


@pytest.mark.parametrize(
    "read_error",
    [IncompleteRead(b""), TimeoutError("timed out")],
    ids=["incomplete-read", "timeout"],
)
def test_unreadable_503_stays_bounded(monkeypatch, read_error):
    def fail(*_args: object, **_kwargs: object) -> None:
        raise _unreadable_http_error(503, read_error)

    request = Mock(side_effect=fail)
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    with pytest.raises(RuntimeError, match="HTTP 503"):
        client.post("/ingest/pages/storage", {})
    assert request.call_count == 3


def test_retries_are_bounded(monkeypatch):
    request = Mock(side_effect=URLError("unreachable"))
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    with pytest.raises(RuntimeError, match="unreachable"):
        ConvexIngestClient("https://test.convex.site", "test-secret").post("/ingest/aliases", {})
    assert request.call_count == 3


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409])
def test_client_errors_fail_immediately(monkeypatch, status):
    request = Mock(side_effect=_http_error(status, b"rejected"))
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    with pytest.raises(RuntimeError, match=f"HTTP {status}: rejected"):
        ConvexIngestClient("https://test.convex.site", "test-secret").post("/ingest/licenses", {})
    request.assert_called_once()


def test_release_creation_retries_but_activation_posts_once(monkeypatch):
    request = Mock(side_effect=[_http_error(503, b"outage"), BytesIO(b'{"existed":true}')])
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    assert client.post("/ingest/release", {}) == {"existed": True}
    assert request.call_count == 2

    request = Mock(side_effect=_http_error(503, b"outage"))
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    with pytest.raises(RuntimeError, match="HTTP 503"):
        client.post("/ingest/activate", {})
    request.assert_called_once()


def test_activation_retries_pending_http_conflict(monkeypatch):
    response = BytesIO(b'{"pending":false,"datasetReleaseId":"new"}')
    request = Mock(
        side_effect=[
            HTTPError(
                "https://test.convex.site", 409, "Conflict", {}, BytesIO(b'{"pending":true}')
            ),
            response,
        ]
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    result = ConvexIngestClient("https://test.convex.site", "test-secret").activate_release(
        {"datasetReleaseId": "new"}, timeout_seconds=10
    )
    assert result == {"pending": False, "datasetReleaseId": "new"}
    assert request.call_count == 2
    assert all(0 < call.kwargs["timeout"] <= 10 for call in request.call_args_list)


def test_post_distinguishes_pending_activation(monkeypatch):
    error = HTTPError("https://test.convex.site", 409, "Conflict", {}, BytesIO(b'{"pending":true}'))
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=error))
    with pytest.raises(ActivationPending):
        ConvexIngestClient("https://test.convex.site", "test-secret").post("/ingest/activate", {})


@pytest.mark.parametrize(
    "failure", [_http_error(400, b"ALIAS_TARGET_NOT_FOUND"), URLError("offline")]
)
def test_alias_failure_names_the_batch_without_credentials(monkeypatch, failure):
    request = Mock(side_effect=failure)
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    alias = {
        "name": "cross",
        "section": "1",
        "targetName": "target",
        "targetSection": "3",
        "sourcePackage": "source-doc",
        "sourcePath": "usr/share/man/man1/cross.1.gz",
        "targetPackage": "target-doc",
        "unrelated": "private-value",
    }
    client = ConvexIngestClient("https://test.convex.site", "private-credential")
    with pytest.raises(RuntimeError) as caught:
        client.post("/ingest/aliases", {"datasetReleaseId": "release", "aliases": [alias]})
    message = str(caught.value)
    assert "alias batch:" in message
    for key, value in alias.items():
        if key != "unrelated":
            assert value in message
    assert "private-credential" not in message and "private-value" not in message
    assert "https://test.convex.site" not in message
    assert request.call_count == (1 if isinstance(failure, HTTPError) else 3)


@pytest.mark.parametrize(
    ("path", "status", "body"),
    [
        ("/ingest/activate", 409, b'{"pending":false}'),
        ("/ingest/activate", 409, b"invalid-json"),
        ("/ingest/activate", 409, b"[]"),
        ("/ingest/activate", 503, b'{"pending":true}'),
        ("/ingest/pages", 409, b'{"pending":true}'),
    ],
)
def test_other_http_errors_are_not_retried(monkeypatch, path, status, body):
    error = HTTPError("https://test.convex.site", status, "Failure", {}, BytesIO(body))
    request = Mock(side_effect=error)
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    with pytest.raises(RuntimeError, match=f"Convex ingest HTTP {status}"):
        if path == "/ingest/activate":
            client.activate_release({"datasetReleaseId": "new"})
        else:
            client.post(path, {})
    request.assert_called_once()


def test_activation_waits_for_hydration(monkeypatch):
    post = Mock(side_effect=[{"pending": True}, {"pending": False, "datasetReleaseId": "new"}])
    pause = Mock()
    monkeypatch.setattr(ConvexIngestClient, "post", post)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", pause)
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    assert client.activate_release({"datasetReleaseId": "new"})["pending"] is False
    assert post.call_count == 2
    pause.assert_called_once()


@pytest.mark.parametrize("result", [{}, {"pending": False, "datasetReleaseId": "other"}])
def test_activation_rejects_invalid_success(monkeypatch, result):
    monkeypatch.setattr(ConvexIngestClient, "post", Mock(return_value=result))
    with pytest.raises(RuntimeError):
        ConvexIngestClient("https://test.convex.site", "test-secret").activate_release(
            {"datasetReleaseId": "new"}
        )


def test_activation_timeout_does_not_report_publication(monkeypatch):
    monkeypatch.setattr(ConvexIngestClient, "post", Mock(return_value={"pending": True}))
    monkeypatch.setattr("ingestion.convex_client.time.monotonic", Mock(side_effect=[0, 0, 3, 3]))
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    with pytest.raises(RuntimeError, match="hydration deadline"):
        ConvexIngestClient("https://test.convex.site", "test-secret").activate_release(
            {"datasetReleaseId": "new"}, timeout_seconds=2
        )


def _contract_body(**overrides: object) -> bytes:
    payload = {
        "schemaVersion": REQUIRED_SCHEMA_VERSION,
        "functions": list(REQUIRED_FUNCTIONS),
        "declarationCounts": list(REQUIRED_DECLARATION_COUNTS),
        "activatePending": True,
    }
    payload.update(overrides)
    return json.dumps(payload).encode()


def test_require_deployed_contract_accepts_a_matching_deployment(monkeypatch):
    monkeypatch.setattr(
        "ingestion.convex_client.urlopen", Mock(return_value=BytesIO(_contract_body()))
    )
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    result = client.require_deployed_contract()
    assert result["schemaVersion"] == REQUIRED_SCHEMA_VERSION
    assert "ingest.activateRelease" in result["functions"]


@pytest.mark.parametrize(
    "payload",
    [
        # Same number, different contract (two branches once both claimed v7).
        {"declarationCounts": [*REQUIRED_DECLARATION_COUNTS, "indexablePageCount"]},
        {"functions": [*REQUIRED_FUNCTIONS, "ingest.futureFunction"]},
        {"functions": list(reversed(REQUIRED_FUNCTIONS))},
    ],
)
def test_require_deployed_contract_rejects_a_superset_under_the_same_version(monkeypatch, payload):
    body = _contract_body(**payload)
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=BytesIO(body)))
    with pytest.raises(ConvexContractError, match="!="):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


@pytest.mark.parametrize("delta", [-1, 1])
def test_client_rejects_a_server_one_version_lower_or_higher(monkeypatch, delta):
    body = _contract_body(schemaVersion=REQUIRED_SCHEMA_VERSION + delta)
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=BytesIO(body)))
    with pytest.raises(
        ConvexContractError,
        match=f"schemaVersion {REQUIRED_SCHEMA_VERSION + delta} != {REQUIRED_SCHEMA_VERSION}",
    ):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_every_post_names_the_exact_contract_version(monkeypatch):
    opened = Mock(side_effect=lambda *_args, **_kwargs: BytesIO(b"{}"))
    monkeypatch.setattr("ingestion.convex_client.urlopen", opened)
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    for path in ["/ingest/release", "/ingest/pages/storage", "/ingest/activate", "/ingest/promote"]:
        client.post(path, {})
    for call in opened.call_args_list:
        assert call.args[0].get_header("X-betterman-ingest-contract") == str(
            REQUIRED_SCHEMA_VERSION
        )
    assert opened.call_count == 4


@pytest.mark.parametrize("version", [9, 11])
def test_b31_rejects_v9_and_v11_even_with_all_required_capabilities(monkeypatch, version):
    body = _contract_body(schemaVersion=version)
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=BytesIO(body)))
    with pytest.raises(ConvexContractError, match=f"schemaVersion {version} != 10"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


@pytest.mark.parametrize(
    ("payload", "match"),
    [
        ({"schemaVersion": 0}, "schemaVersion"),
        ({"schemaVersion": 1}, "schemaVersion"),
        ({"schemaVersion": 2}, "schemaVersion"),
        ({"schemaVersion": 3}, "schemaVersion"),
        ({"schemaVersion": REQUIRED_SCHEMA_VERSION - 1}, "schemaVersion"),
        ({"schemaVersion": REQUIRED_SCHEMA_VERSION + 1}, "schemaVersion"),
        ({"functions": ["ingest.createRelease"]}, "functions"),
        ({"declarationCounts": ["pageCount"]}, "declarationCounts"),
        ({"activatePending": False}, "activatePending"),
    ],
)
def test_require_deployed_contract_rejects_a_partial_deployment(monkeypatch, payload, match):
    monkeypatch.setattr(
        "ingestion.convex_client.urlopen",
        Mock(return_value=BytesIO(_contract_body(**payload))),
    )
    with pytest.raises(ConvexContractError, match=match):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_fails_fast_when_the_route_is_missing(monkeypatch):
    error = HTTPError(
        "https://test.convex.site/ingest/contract",
        404,
        "Not Found",
        {},
        BytesIO(b"missing"),
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=error))
    with pytest.raises(ConvexContractError, match="404"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_rejects_a_bad_secret(monkeypatch):
    error = HTTPError(
        "https://test.convex.site/ingest/contract",
        401,
        "Unauthorized",
        {},
        BytesIO(b'{"error":{"code":"UNAUTHORIZED"}}'),
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=error))
    with pytest.raises(ConvexContractError, match="ingest secret"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_rejects_a_non_json_body(monkeypatch):
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=BytesIO(b"not-json")))
    with pytest.raises(ConvexContractError, match="not JSON"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_rejects_an_empty_body(monkeypatch):
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=BytesIO(b"")))
    with pytest.raises(ConvexContractError, match="empty"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_reports_other_http_failures(monkeypatch):
    error = HTTPError(
        "https://test.convex.site/ingest/contract",
        503,
        "Unavailable",
        {},
        BytesIO(b"upstream down"),
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=error))
    with pytest.raises(ConvexContractError, match="HTTP 503"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


@pytest.mark.parametrize(
    ("failure", "match"),
    [
        ("utf-8", "not UTF-8"),
        (HTTPException("truncated"), "truncated"),
        (ConnectionError("reset"), "reset"),
    ],
)
def test_require_deployed_contract_wraps_a_broken_read(monkeypatch, failure, match):
    class BrokenBody(BytesIO):
        def read(self, *args, **kwargs):
            if failure == "utf-8":
                return b"\xff"
            raise failure

    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=BrokenBody(b"")))
    with pytest.raises(ConvexContractError, match=match):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_skips_the_error_body_for_a_missing_route(monkeypatch):
    class StallingError(HTTPError):
        def read(self, *args, **kwargs):
            raise TimeoutError("stalled")

    error = StallingError(
        "https://test.convex.site/ingest/contract",
        404,
        "Not Found",
        {},
        BytesIO(b""),
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=error))
    with pytest.raises(ConvexContractError, match="404"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_wraps_a_timeout_while_reading_an_error_body(monkeypatch):
    class StallingError(HTTPError):
        def read(self, *args, **kwargs):
            raise TimeoutError("stalled")

    error = StallingError(
        "https://test.convex.site/ingest/contract",
        500,
        "Server Error",
        {},
        BytesIO(b""),
    )
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=error))
    with pytest.raises(ConvexContractError, match="timed out"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_wraps_a_disconnect_before_the_response(monkeypatch):
    monkeypatch.setattr(
        "ingestion.convex_client.urlopen",
        Mock(side_effect=RemoteDisconnected("closed")),
    )
    with pytest.raises(ConvexContractError, match="closed"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_wraps_a_read_timeout(monkeypatch):
    class SlowBody(BytesIO):
        def read(self, *args, **kwargs):
            raise TimeoutError("timed out")

    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(return_value=SlowBody(b"")))
    with pytest.raises(ConvexContractError, match="timed out"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_require_deployed_contract_reports_an_unreachable_deployment(monkeypatch):
    monkeypatch.setattr(
        "ingestion.convex_client.urlopen",
        Mock(side_effect=URLError("deployment unavailable")),
    )
    with pytest.raises(ConvexContractError, match="Could not reach Convex"):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_confirmed_activation_is_accepted_at_deadline(monkeypatch):
    clock = Mock(return_value=0)

    def activate(*args, **kwargs):
        clock.return_value = 3
        return {"pending": False, "datasetReleaseId": "new"}

    monkeypatch.setattr(ConvexIngestClient, "post", activate)
    monkeypatch.setattr("ingestion.convex_client.time.monotonic", clock)
    result = ConvexIngestClient("https://test.convex.site", "test-secret").activate_release(
        {"datasetReleaseId": "new"}, timeout_seconds=2
    )
    assert result["pending"] is False


def test_activation_propagates_failure(monkeypatch):
    monkeypatch.setattr(ConvexIngestClient, "post", Mock(side_effect=RuntimeError("unavailable")))
    with pytest.raises(RuntimeError, match="unavailable"):
        ConvexIngestClient("https://test.convex.site", "test-secret").activate_release(
            {"datasetReleaseId": "new"}
        )


def test_default_activation_survives_more_than_five_minutes(monkeypatch):
    post = Mock(side_effect=[{"pending": True}, {"pending": False, "datasetReleaseId": "large"}])
    monkeypatch.setattr(ConvexIngestClient, "post", post)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    monkeypatch.setattr(
        "ingestion.convex_client.time.monotonic", Mock(side_effect=[0, 0, 301, 302])
    )
    assert (
        ConvexIngestClient("http://127.0.0.1:33311", "local").activate_release(
            {"datasetReleaseId": "large"}
        )["pending"]
        is False
    )
    assert post.call_count == 2


@pytest.mark.parametrize("raw", ["nope", "", "0", "-1", "nan", "inf", "2701", "21600"])
def test_activation_timeout_env_rejected_at_client_construction(monkeypatch, raw):
    monkeypatch.setenv("BETTERMAN_INGEST_ACTIVATION_TIMEOUT_SECONDS", raw)
    with pytest.raises(ValueError, match="BETTERMAN_INGEST_ACTIVATION_TIMEOUT_SECONDS"):
        ConvexIngestClient("http://127.0.0.1:33411", "local")


def test_activation_timeout_default_and_override(monkeypatch):
    monkeypatch.delenv("BETTERMAN_INGEST_ACTIVATION_TIMEOUT_SECONDS", raising=False)
    assert ConvexIngestClient("http://127.0.0.1:33411", "local").activation_timeout == 2700
    monkeypatch.setenv("BETTERMAN_INGEST_ACTIVATION_TIMEOUT_SECONDS", "90.5")
    assert ConvexIngestClient("http://127.0.0.1:33411", "local").activation_timeout == 90.5


def test_activation_terminal_backfill_error_is_not_polled(monkeypatch):
    post = Mock(side_effect=RuntimeError("RELATED_METADATA_BACKFILL_FAILED: repair and re-arm"))
    monkeypatch.setattr(ConvexIngestClient, "post", post)
    sleep = Mock()
    monkeypatch.setattr("ingestion.convex_client.time.sleep", sleep)
    with pytest.raises(RuntimeError, match="RELATED_METADATA_BACKFILL_FAILED"):
        ConvexIngestClient("http://127.0.0.1:33411", "local").activate_release(
            {"datasetReleaseId": "large"}
        )
    assert post.call_count == 1
    sleep.assert_not_called()


@pytest.mark.parametrize("raw", ["", "oops", "0", "-1", "nan", "inf"])
def test_invalid_job_deadline_rejected_at_startup(monkeypatch, raw):
    monkeypatch.setenv("BETTERMAN_INGEST_DEADLINE_UNIX_SECONDS", raw)
    with pytest.raises(ValueError, match="BETTERMAN_INGEST_DEADLINE_UNIX_SECONDS"):
        ConvexIngestClient("http://127.0.0.1:33411", "local")


@pytest.mark.parametrize(
    "job_minutes,elapsed_minutes,expected",
    [(60, 50, 420), (90, 80, 420), (300, 270, 1620), (60, 5, 2700)],
)
def test_activation_uses_remaining_platform_job_budget(
    monkeypatch, job_minutes, elapsed_minutes, expected
):
    started = 1800000000
    monkeypatch.setenv(
        "BETTERMAN_INGEST_DEADLINE_UNIX_SECONDS", str(started + job_minutes * 60 - 180)
    )
    client = ConvexIngestClient("http://127.0.0.1:33411", "local")
    # Client construction precedes expensive parsing/upload. Budget is computed
    # at activation, not construction, so that work cannot extend the deadline.
    monkeypatch.setattr("ingestion.convex_client.time.time", lambda: started + elapsed_minutes * 60)
    clock = Mock(side_effect=[0, 0, expected, expected])
    monkeypatch.setattr("ingestion.convex_client.time.monotonic", clock)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    post = Mock(return_value={"pending": True})
    monkeypatch.setattr(ConvexIngestClient, "post", post)
    with pytest.raises(RuntimeError, match="remains sealed and resumable"):
        client.activate_release({"datasetReleaseId": "budgeted"})
    assert post.call_count == 1
    assert post.call_args.kwargs["timeout_seconds"] == min(120, expected)


def test_expired_job_budget_makes_no_activation_post(monkeypatch):
    monkeypatch.setenv("BETTERMAN_INGEST_DEADLINE_UNIX_SECONDS", "1000")
    monkeypatch.setattr("ingestion.convex_client.time.time", lambda: 1001)
    post = Mock()
    monkeypatch.setattr(ConvexIngestClient, "post", post)
    with pytest.raises(RuntimeError, match="job budget exhausted.*remains resumable"):
        ConvexIngestClient("http://127.0.0.1:33411", "local").activate_release(
            {"datasetReleaseId": "late"}
        )
    post.assert_not_called()


@pytest.mark.parametrize("old_version", [3, REQUIRED_SCHEMA_VERSION - 1])
def test_old_client_rejects_current_server_contract(monkeypatch, old_version):
    from ingestion import convex_client

    payload = _contract_body()
    monkeypatch.setattr(convex_client, "REQUIRED_SCHEMA_VERSION", old_version)
    monkeypatch.setattr(convex_client, "urlopen", Mock(return_value=BytesIO(payload)))
    with pytest.raises(
        ConvexContractError, match=f"schemaVersion {REQUIRED_SCHEMA_VERSION} != {old_version}"
    ):
        ConvexIngestClient("https://test.convex.site", "test-secret").require_deployed_contract()


def test_no_retries_after_the_callers_cutoff(monkeypatch):
    # The generated-layer CLI sets retry_until to its run time limit (#541 review).
    request = Mock(side_effect=_http_error(503, b"outage"))
    monkeypatch.setattr("ingestion.convex_client.urlopen", request)
    monkeypatch.setattr("ingestion.convex_client.time.sleep", Mock())
    monkeypatch.setattr("ingestion.convex_client.time.monotonic", lambda: 1000.0)
    late = ConvexIngestClient("https://test.convex.site", "test-secret", retry_until=999.0)
    with pytest.raises(RuntimeError, match="HTTP 503"):
        late.post("/ingest/generated/flag-usage", {"contentSha256s": []})
    request.assert_called_once()

    request.reset_mock()
    early = ConvexIngestClient("https://test.convex.site", "test-secret", retry_until=2000.0)
    with pytest.raises(RuntimeError, match="HTTP 503"):
        early.post("/ingest/generated/flag-usage", {"contentSha256s": []})
    assert request.call_count == 3


def test_a_trickling_response_fails_instead_of_holding_the_request(monkeypatch):
    # A socket timeout restarts with every byte; the whole body, success or
    # error, must arrive within its time limit (generated-layer runs have one).
    import time as clock

    from http_fakes import http_error, response, sized, trickle

    body = b" " * 200 + b"{}"
    client = ConvexIngestClient("https://test.convex.site", "test-secret")
    monkeypatch.setattr(
        "ingestion.convex_client.urlopen",
        Mock(side_effect=lambda *_a, **_k: response(sized(body), trickle(body, 0.05))),
    )
    started = clock.monotonic()
    with pytest.raises(RuntimeError, match="longer than 0.3 s"):
        client.post("/ingest/activate", {}, timeout_seconds=0.3)
    assert clock.monotonic() - started < 2

    def busy(*_args, **_kwargs):
        raise http_error(503, response(sized(body), trickle(body, 0.05), status=b"503 Busy"))

    monkeypatch.setattr("ingestion.convex_client.ERROR_BODY_SECONDS", 0.3)
    monkeypatch.setattr("ingestion.convex_client.urlopen", Mock(side_effect=busy))
    started = clock.monotonic()
    with pytest.raises(RuntimeError, match="HTTP 503: unreadable error body"):
        client.post("/ingest/activate", {}, timeout_seconds=0.3)
    assert clock.monotonic() - started < 2
