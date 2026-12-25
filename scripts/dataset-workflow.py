"""Monthly workflow bookkeeping; all commands and HTTP writes are explicit CLI actions."""

import datetime
import html
import http.client
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

LINUX = ["debian", "ubuntu", "fedora", "arch", "alpine"]
FULL_DISTROS = ["debian", "ubuntu", "fedora", "arch", "alpine"]
BSD = ["freebsd", "macos"]
RESULTS = Path("dataset-results")
MAX_EXPECTED_RELEASE_IDS_BYTES = 4096
RELEASE_ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:+-]{0,255}", re.ASCII)
# Full-archive workflow runs record mandoc:host and all 40 digits of the commit.
# Curated and local imports do not; a short SHA can be ambiguous, and a local run
# may have used uncommitted files.
FULL_RELEASE_ID_PATTERN = re.compile(
    r"(?P<created>[0-9-]{10}T[0-9:]{8}Z)\+(?P<distro>[a-z]+)\+(?P<commit>[0-9a-f]{40})\+mandoc:host"
)
# Refreshes what the diff below cannot see, such as the runner's mandoc package.
MAX_UNCHANGED_AGE = datetime.timedelta(days=95)
# Git pathspecs for everything that can change a full-archive release. ingestion/
# counts whole, so a new file is an input until an exclusion says why it is not.
INPUT_PATHS = [
    "ingestion",
    ":(exclude)ingestion/ingestion/generated",  # The generated layer; the ingest CLI never imports it.
    ":(exclude)ingestion/tests",
    ":(exclude)ingestion/scripts",  # Benchmarks and audits with their own entry points.
    ":(exclude)ingestion/README.md",
    ".github/workflows/update-docs.yml",  # Ingest arguments, environment and renderer packages.
    "scripts/dataset-workflow.py",  # Chooses which distros run a full import.
    "convex/ingestContract.ts",
    # Convex computes stored rows from each upload: option flags and signatures,
    # symbols, providers, notices and search text, then related links at activation.
    "convex/http.ts",
    "convex/ingest.ts",
    "convex/lib.ts",
    "convex/related.ts",
    "convex/_derivedEncoding.ts",
    "convex/_derivedInputs.ts",
    "convex/_derivedModel.ts",
    "convex/_indexPolicy.ts",
    "convex/_legacyContent.ts",
    "convex/_manifestStorage.ts",
    "convex/_optionFlags.ts",
    "convex/_providers.ts",
    "convex/_relatedLinks.ts",
    "convex/_releaseLookups.ts",
    "convex/_releaseManifest.ts",
    "convex/_storedPayload.ts",
    "convex/_symbols.ts",
]


def expected_release_ids():
    raw = os.environ.get("BETTERMAN_EXPECTED_RELEASE_IDS_INPUT", "")
    if not raw:
        return {}
    if len(raw.encode("utf-8")) > MAX_EXPECTED_RELEASE_IDS_BYTES:
        raise ValueError("expected_release_ids exceeds 4096 UTF-8 bytes")

    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("expected_release_ids contains a duplicate distro")
            result[key] = value
        return result

    try:
        expected = json.loads(raw, object_pairs_hook=unique_pairs)
    except ValueError:
        raise ValueError("expected_release_ids must be a JSON object without duplicate keys") from None
    if not isinstance(expected, dict) or any(key not in LINUX + BSD for key in expected):
        raise ValueError("expected_release_ids must map known distros to release IDs")
    if any(not isinstance(value, str) or not RELEASE_ID_PATTERN.fullmatch(value) for value in expected.values()):
        raise ValueError("expected_release_ids IDs must be 1-256 ASCII letters, digits or . _ : + -, starting with a letter or digit")
    return expected


def clean(text):
    for name in ("CONVEX_INGEST_SECRET", "CONVEX_HTTP_URL", "CONVEX_URL"):
        value = os.environ.get(name)
        if value:
            text = text.replace(value, "[redacted]")
    text = re.sub(r"https?://[^\s\"'<>]+", "[url]", text)
    text = re.sub(r"(?i)Bearer\s+\S+", "Bearer [redacted]", text)
    return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)


def save(distro, record):
    RESULTS.mkdir(exist_ok=True)
    path = RESULTS / f"{distro}.json"
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(record), encoding="utf-8")
    temporary.replace(path)


def load(distro):
    path = RESULTS / f"{distro}.json"
    return (
        json.loads(path.read_text())
        if path.exists()
        else {
            "distro": distro,
            "stage": "setup",
            "result": "pending",
            "error": "",
        }
    )


def gate(name):
    value = os.environ.get(name, "")
    if value and value != "1":
        print(f"::warning::{name} is not exactly 1; treating it as off", flush=True)
    return value == "1"


def full_promotion_enabled(distro="debian"):
    return gate(f"BETTERMAN_{distro.upper()}_FULL_PROMOTE") or (
        os.environ["BETTERMAN_WORKFLOW_EVENT"] == "workflow_dispatch"
        and os.environ.get(f"BETTERMAN_{distro.upper()}_FULL_PROMOTE_INPUT") == "true"
    )


def selection():
    dispatch = os.environ["BETTERMAN_WORKFLOW_EVENT"] == "workflow_dispatch"
    ingest = not dispatch or os.environ["BETTERMAN_INGEST_ENABLED"] == "true"
    promote = not dispatch or os.environ["BETTERMAN_PROMOTE_ENABLED"] == "true"
    sample = dispatch and os.environ["BETTERMAN_INGEST_SAMPLE"] == "true"
    cron_full = {d: gate(f"BETTERMAN_{d.upper()}_FULL") for d in FULL_DISTROS}
    auto_full = {d: full_promotion_enabled(d) for d in FULL_DISTROS}
    if dispatch and os.environ.get("BETTERMAN_DEBIAN_DOWNLOAD_ONLY") == "true":
        return {"include": []}, False, False
    full = {d: not sample and (
        os.environ.get(f"BETTERMAN_{d.upper()}_FULL_INPUT") == "true" if dispatch else cron_full[d]
    ) for d in FULL_DISTROS}
    distros = []
    if ingest:
        for group, key in ((BSD, "BSD"), (LINUX, "LINUX")):
            if not dispatch or os.environ[f"BETTERMAN_{key}_ENABLED"] == "true":
                target = os.environ.get(f"BETTERMAN_{key}_DISTRO", "all")
                if target != "all" and target not in group:
                    raise ValueError(f"Unsupported {key} distro target")
                distros.extend(group if not dispatch or target == "all" else [target])
    elif promote and not sample:
        distros = BSD + LINUX
    matrix = {
        "include": [
            {
                "distro": distro,
                **{f"full_{d}": distro == d and full[d] for d in FULL_DISTROS},
                "promote": promote and not sample and (
                    distro not in FULL_DISTROS or not full[distro] or auto_full[distro] or (dispatch and not ingest)
                ),
                "runner": "macos-latest" if distro == "macos" and ingest else "ubuntu-latest",
                "timeout": (60 if distro == "macos" else 90 if distro == "freebsd" else 300)
                if ingest
                else 10,
                # A dispatch always ingests; it is the way to force a refresh.
                "check_unchanged": os.environ["BETTERMAN_WORKFLOW_EVENT"] == "schedule"
                and full.get(distro, False),
            }
            for distro in distros
        ]
    }
    return matrix, ingest, promote and not sample


def plan():
    matrix, ingest, promote = selection()
    expected = expected_release_ids()
    selected = {item["distro"] for item in matrix["include"] if item["promote"]}
    if expected.keys() - selected:
        raise ValueError("expected_release_ids includes a distro not selected for promotion")
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write(f"matrix={json.dumps(matrix)}\n")
        output.write(f"enabled={str(bool(matrix['include'])).lower()}\n")
        output.write(f"ingest={str(ingest).lower()}\n")
        output.write(f"promote={str(promote).lower()}\n")


def run(distro, stage, command):
    record = load(distro)
    record.update(stage=stage, result="pending", error="")
    if stage == "ingest":
        record.pop("releaseId", None)
        record["stagingVerified"] = False
    save(distro, record)
    tail = []
    done = None
    with subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    ) as process:
        for line in process.stdout:
            safe = clean(line.rstrip())
            # Prefix output so package/mirror text cannot inject Actions commands.
            print(f"[dataset] {safe}", flush=True)
            if safe:
                tail = (tail + [safe])[-6:]
            try:
                event = json.loads(line)
                if isinstance(event, dict) and event.get("event") == "ingest_done":
                    done = event
                if isinstance(event, dict) and event.get("event") == "ingest_error":
                    record["error"] = clean(str(event.get("error", "Ingest failed")))[:1200]
            except json.JSONDecodeError:
                # Package-manager output is plain text; it remains in the diagnostic tail.
                continue
        code = process.wait()
    if stage == "ingest" and code == 0:
        sample = os.environ.get("BETTERMAN_INGEST_SAMPLE") == "true"
        if (
            not done
            or not isinstance(done.get("datasetReleaseId"), str)
            or not done["datasetReleaseId"]
            or done.get("published") is not (not sample)
        ):
            code = 1
            record["error"] = "Missing valid ingest_done completion / activation evidence"
        else:
            record["releaseId"] = done["datasetReleaseId"]
            record["stagingVerified"] = not sample
            record["stage"] = "sample uploaded" if sample else "staging verified"
    record["result"] = "failure" if code else "success"
    if code and not record["error"]:
        record["error"] = " | ".join(tail)[-1200:] or f"Command exited {code}"
    save(distro, record)
    return code


def retry_request(operation):
    for attempt in range(3):
        try:
            return operation()
        except (OSError, http.client.HTTPException, RuntimeError) as error:
            # The shared contract client wraps transport failures. Inspect the
            # cause, preserving its fail-closed result for schema/auth errors.
            cause = error
            while not isinstance(cause, (OSError, http.client.HTTPException)) and cause.__cause__:
                cause = cause.__cause__
            if isinstance(cause, urllib.error.HTTPError):
                if not 500 <= cause.code < 600 or attempt == 2:
                    raise
                cause.close()
            elif not isinstance(cause, (OSError, http.client.HTTPException)):
                raise
            if attempt == 2:
                raise
        delay = 2 ** (attempt + 1)
        print(f"[dataset] Transient request failure; retry {attempt + 2}/3 in {delay}s", flush=True)
        time.sleep(delay)
    raise RuntimeError("Request retry loop exhausted without a response")


def request_json(request):
    def read():
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.load(response)
    return retry_request(read)


def convex_client():
    # The promotion-only runner has Python but no installed ingestion package.
    # This client uses only the standard library; share its exact-version gate.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ingestion"))
    from ingestion import convex_client

    return convex_client


def ingest_request(path, body):
    client = convex_client()
    return urllib.request.Request(
        f"{os.environ['CONVEX_HTTP_URL'].rstrip('/')}/ingest/{path}",
        data=json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {os.environ['CONVEX_INGEST_SECRET']}",
            "Content-Type": "application/json",
            # Every release-contract request names the exact version it was written for.
            client.CONTRACT_HEADER: str(client.REQUIRED_SCHEMA_VERSION),
        },
        method="POST",
    )


def prod_release_id(distro):
    info = request_json(
        urllib.request.Request(
            f"{os.environ['CONVEX_URL'].rstrip('/')}/api/query",
            data=json.dumps(
                {
                    "path": "queries:getInfo",
                    "args": [{"distro": distro}],
                    "format": "convex_encoded_json",
                }
            ).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
    )
    release_id = info["value"]["datasetReleaseId"]
    if info["status"] != "success" or not isinstance(release_id, str) or not release_id:
        raise ValueError("Missing valid previous production release ID")
    return release_id


def git(*args, ok=(0,)):
    result = subprocess.run(
        ["git", *args],
        cwd=Path(__file__).resolve().parents[1],
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        capture_output=True,
        text=True,
        timeout=60,
    )
    if result.returncode not in ok:
        raise RuntimeError(f"git {args[0]} exited {result.returncode}: {result.stderr.strip()}")
    return result


def input_paths(distro):
    # Debian's pins count for everyone: index policy reads them for every distro.
    others = [other for other in FULL_DISTROS if other not in (distro, "debian")]
    return INPUT_PATHS + [f":(exclude,glob)ingestion/data/{other}-*" for other in others]


def unchanged_release(distro):
    """Return (release ID, "") if a re-ingest would repeat that release, else (None, reason)."""
    if not any(item["distro"] == distro and item["check_unchanged"] for item in selection()[0]["include"]):
        return None, "only a scheduled full-archive import can be skipped"
    source = request_json(ingest_request("promotion-source", {"distro": distro}))
    release_id = source["datasetReleaseId"]
    if source["distro"] != distro:
        raise ValueError("Unexpected staging source distro")
    if prod_release_id(distro) != release_id:
        return None, "staging and production have different active releases"
    match = FULL_RELEASE_ID_PATTERN.fullmatch(release_id)
    if not match or match["distro"] != distro:
        return None, f"{release_id} does not name a full-archive import and its exact commit"
    created = datetime.datetime.strptime(match["created"], "%Y-%m-%dT%H:%M:%SZ")
    age = datetime.datetime.now(datetime.UTC) - created.replace(tzinfo=datetime.UTC)
    if not datetime.timedelta(0) <= age < MAX_UNCHANGED_AGE:
        return None, f"{release_id} is {age.days} days old; the limit is {MAX_UNCHANGED_AGE.days}"
    if git("rev-parse", "--is-shallow-repository").stdout.strip() != "false":
        # Actions checks out one commit. Ancestry and changed paths need the
        # other commits and their trees, but no file contents.
        head = git("rev-parse", "HEAD").stdout.strip()
        git("fetch", "--no-tags", "--unshallow", "--filter=blob:none", "origin", head)
    commit = match["commit"]
    if git("merge-base", "--is-ancestor", commit, "HEAD", ok=(0, 1)).returncode:
        return None, f"{commit} is not an ancestor of the commit being run"
    changed = git(
        "diff-tree", "-r", "--name-only", "--no-renames", commit, "HEAD", "--", *input_paths(distro)
    ).stdout.splitlines()
    if changed:
        return None, f"{len(changed)} input files changed since {commit}, including {', '.join(changed[:3])}"
    return release_id, ""


def unchanged(distro):
    # Fail open: whatever goes wrong here, the leg ingests as if never checked.
    try:
        release_id, reason = unchanged_release(distro)
    except Exception as error:
        release_id, reason = None, f"check failed: {type(error).__name__}: {error}"
    if not release_id:
        print(f"[dataset] Ingesting {distro}: {' '.join(clean(reason).split())[:600]}", flush=True)
        return
    record = load(distro)
    record.update(
        stage=f"skipped: unchanged since {release_id}", result="success", error="", releaseId=release_id
    )
    save(distro, record)
    print(f"[dataset] Skipping {distro}: no input changed since {release_id}", flush=True)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        output.write("skip=true\n")


def promote(distro):
    client_module = convex_client()
    record = load(distro)
    matrix, ingest, enabled = selection()
    selected = next((item for item in matrix["include"] if item["distro"] == distro), None)
    enabled = enabled and selected is not None and selected["promote"]
    if not enabled:
        raise ValueError("Refusing to promote when promotion is disabled or this is a sample")
    if ingest and (record["result"] != "success" or record.get("stagingVerified") is not True):
        raise ValueError("Refusing to promote without this run's completed staging activation")
    record.update(stage="promotion contract", result="pending", error="")
    save(distro, record)
    payload = {
        "fromStage": "staging",
        "toStage": "prod",
        "distros": [distro],
        "activatedAt": datetime.datetime.now(datetime.UTC).isoformat(),
        "allowFullDebian": full_promotion_enabled(),
    }
    try:
        pinned = expected_release_ids().get(distro)
        client = client_module.ConvexIngestClient(
            http_url=os.environ["CONVEX_HTTP_URL"],
            ingest_secret=os.environ["CONVEX_INGEST_SECRET"],
        )
        contract = retry_request(client.require_deployed_contract)
        for family, identity in {"ubuntu": "ubuntu-deb-extraction", "fedora": "fedora-rpm-extraction", "arch": "arch-pkg-extraction", "alpine": "alpine-apk-extraction"}.items():
            allowed = full_promotion_enabled(family)
            if identity in contract.get("acquisitions", []):
                payload["allowFull" + family.capitalize()] = allowed
            elif allowed:
                raise ValueError(f"Deploy B2 {family} acquisition support before full promotion")
        record["stage"] = "verify staging source"
        save(distro, record)
        if not ingest:
            source = request_json(ingest_request("promotion-source", {"distro": distro}))
            if source["distro"] != distro:
                raise ValueError("Unexpected staging source distro")
            record["releaseId"] = source["datasetReleaseId"]
            record["stagingVerified"] = True
        expected = record.get("releaseId")
        if not isinstance(expected, str) or not expected.strip():
            raise ValueError("Missing verified staging release ID; refusing unconditional promotion")
        if pinned is not None:
            if expected != pinned:
                raise ValueError("STAGING_RELEASE_CONFLICT: verified staging source differs from operator-pinned expected_release_ids; refusing promotion")
            expected = pinned
        payload["expectedDatasetReleaseId"] = {distro: expected}
        request = ingest_request("promote", payload)
        record["stage"] = "read previous prod"
        save(distro, record)
        record.update(previousProdReleaseId=prod_release_id(distro), stage="promote")
        save(distro, record)
        result = request_json(request)
        promoted = result["promoted"]
        skipped = result.get("skipped", [])
        if (not promoted and distro in FULL_DISTROS and len(skipped) == 1
            and skipped[0].get("distro") == distro
            and skipped[0].get("datasetReleaseId") == expected
            and skipped[0].get("reason") in {f"FULL_{distro.upper()}_PROMOTION_HELD", f"FULL_{distro.upper()}_TIER_REQUIRED"}):
            label = distro.capitalize()
            missing_tier = skipped[0]["reason"] == f"FULL_{distro.upper()}_TIER_REQUIRED"
            message = f"scored full-{label} replacement required" if missing_tier else f"held full-{label} staging release: authorize {distro}_full_promote or BETTERMAN_{distro.upper()}_FULL_PROMOTE=1"
            print(f"[dataset] Skipping {message}", flush=True)
            record.update(stage=f"scored full-{label} replacement required" if missing_tier else f"full {label} promotion held", result="success")
            save(distro, record)
            with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                output.write("skipped=true\n")
            return 0
        if (
            len(promoted) != 1
            or promoted[0]["distro"] != distro
            or not promoted[0]["datasetReleaseId"]
        ):
            raise ValueError("Unexpected promotion response")
        release_id = promoted[0]["datasetReleaseId"]
        if record.get("releaseId") and release_id != record["releaseId"]:
            raise ValueError(
                "Promoted release differs from this run's staging activation; investigate concurrent manual activation"
            )
        record.update(stage="promoted", result="success", releaseId=release_id)
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            output.write(f"release_ids={json.dumps({distro: release_id})}\n")
    except (OSError, http.client.HTTPException, RuntimeError, ValueError, KeyError, TypeError) as error:
        detail = str(error)
        if isinstance(error, urllib.error.HTTPError):
            try:
                body = error.read(4096).decode("utf-8", errors="replace")
                try:
                    code = json.loads(body).get("error", {}).get("code")
                except (ValueError, AttributeError, TypeError):
                    code = None
                if (error.code == 409 and distro == "debian" and record["stage"] == "promote"
                    and code == "FULL_DEBIAN_TIER_REQUIRED"):
                    print("[dataset] Skipping promotion: scored full-Debian replacement required", flush=True)
                    record.update(stage="scored full-Debian replacement required", result="success", error="")
                    save(distro, record)
                    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                        output.write("skipped=true\n")
                    return 0
                detail += ": " + body
            except (OSError, http.client.HTTPException):
                pass  # Preserve the HTTP status when its error body is unreadable.
        record.update(result="failure", error=clean(detail)[:1200])
    save(distro, record)
    return 0 if record["result"] == "success" else 1


def finish(distro):
    record = load(distro)
    if os.environ["BETTERMAN_JOB_STATUS"] != "success" or record["result"] != "success":
        record["result"] = "failure"
        if not record["error"]:
            steps = json.loads(os.environ["BETTERMAN_STEPS"])
            failed = [
                key
                for key, value in steps.items()
                if value.get("outcome") in ("failure", "cancelled")
            ]
            record["error"] = (
                "Failed/cancelled step: " + ", ".join(failed)
                if failed
                else "Runner interrupted or result missing; see job log"
            )
    save(distro, record)
    return int(record["result"] != "success")


def summary():
    raw_matrix = os.environ.get("BETTERMAN_MATRIX", "")
    matrix = json.loads(raw_matrix) if raw_matrix else selection()[0]
    rows = []
    for item in matrix["include"]:
        try:
            record = load(item["distro"])
            if record["distro"] != item["distro"] or not all(
                isinstance(record[key], str) for key in ("stage", "result", "error")
            ):
                raise ValueError("Invalid distro result")
        except (OSError, ValueError, KeyError, TypeError):
            record = {
                "distro": item["distro"],
                "stage": "reporting",
                "result": "failure",
                "error": "Unreadable or invalid distro result artifact; see job log",
            }
        if os.environ.get("BETTERMAN_PREFLIGHT_RESULT", "success") != "success":
            record.update(
                stage="preflight",
                result="failure",
                error="Blocked by configuration preflight; see preflight job",
            )
        elif os.environ.get("BETTERMAN_PLAN_RESULT", "success") != "success":
            record.update(
                stage="selection",
                result="failure",
                error="Distro plan unavailable; see selection job",
            )
        if record["result"] != "success":
            record["result"] = "failure"
            record["error"] = (
                record["error"]
                or "No completed result (setup failure, timeout, cancellation or artifact loss); see job log"
            )
        rows.append(record)

    def cell(value):
        return html.escape(str(value)).replace("|", "&#124;").replace("\n", " ").replace("\r", " ")

    table = [
        "## Dataset results",
        "",
        "| Distro | Stage reached | Result | Previous prod release | Error excerpt |",
        "| --- | --- | --- | --- | --- |",
    ]
    table.extend(
        "| "
        + " | ".join(
            cell(row.get(key, "not recorded"))
            for key in ("distro", "stage", "result", "previousProdReleaseId", "error")
        )
        + " |"
        for row in rows
    )
    if os.environ["BETTERMAN_MATRIX_RESULT"] != "success":
        table.extend(
            [
                "",
                "At least one distro job failed or was cancelled, including any result-upload failure. Check the failed job even if its artifact records a successful earlier stage.",
            ]
        )
    table.extend(
        [
            "",
            "Failed ingests retain their previous production pointer. Production smoke checks run after promotion. See each distro job for full logs.",
            "Promote-stage failures may already have changed prod (for example, a lost response after commit). Recover with a promote-only dispatch, or use the previous prod release ID above and the [one-command manual rollback](https://github.com/amanthanvi/BetterMan/blob/main/docs/runbooks/bad-ingestion-release.md#manual-rollback-command). Rollback is never automatic.",
        ]
    )
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as output:
        output.write("\n".join(table) + "\n")
    return int(
        any(row["result"] != "success" for row in rows)
        or os.environ["BETTERMAN_MATRIX_RESULT"] != "success"
    )


if __name__ == "__main__":
    action, *args = sys.argv[1:]
    if action == "plan":
        plan()
    elif action == "run":
        sys.exit(run(args[0], args[1], args[2:]))
    elif action == "unchanged":
        unchanged(args[0])
    elif action == "promote":
        sys.exit(promote(args[0]))
    elif action == "finish":
        sys.exit(finish(args[0]))
    elif action == "check":
        sys.exit(load(args[0])["result"] != "success")
    elif action == "summary":
        sys.exit(summary())
    else:
        raise SystemExit("Unknown dataset workflow action")
