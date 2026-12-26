"""When a scheduled run has nothing left to do.

A run that covers every candidate leaves a marker in the checkpoint file: what
decided its work, and how many such passes in a row it was. Pages that fail
validation do recover on a later try, so only `COMPLETE_PASSES` passes over the
same inputs let the next scheduled run exit before it lists candidates. Any
doubt about the marker means a full run.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path

from ingestion.generated.prompt import PROMPT_VERSION
from ingestion.generated.provider import ProviderConfig
from ingestion.generated.tldr import TLDR_COMMIT

COMPLETE_PASSES = 5
_PACKAGE = Path(__file__).parent
# The selector's section list lives outside this package.
_SHARED = (_PACKAGE.parent / "popularity.py",)
# The Convex code that lists candidates and builds page inputs. Production runs
# the default branch's copy, which is also the one a scheduled run checks out.
_CONVEX = tuple(
    _PACKAGE.parents[2] / "convex" / name for name in ("generated.ts", "_generatedLayer.ts")
)


@dataclass(frozen=True)
class Completion:
    key: dict[str, str]
    passes: int

    @classmethod
    def parse(cls, value: object) -> Completion | None:
        """The marker, or None for anything else. Never raises: the file also
        holds the spend ledger, which a bad marker must not cost."""
        if not isinstance(value, dict):
            return None
        key, passes = value.get("key"), value.get("passes")
        if not isinstance(key, dict) or not all(isinstance(v, str) for v in key.values()):
            return None
        if type(passes) is not int or not 1 <= passes <= COMPLETE_PASSES:
            return None
        return cls(key=key, passes=passes)

    def to_json(self) -> dict:
        return {"key": self.key, "passes": self.passes}


def code_sha256(
    package: Path = _PACKAGE,
    shared: tuple[Path, ...] = _SHARED,
    convex: tuple[Path, ...] = _CONVEX,
) -> str:
    """sha256 over the code that selects, generates and validates.

    The whole package counts, prompts included, so a new module cannot be missed.
    """
    files = [
        path for path in package.rglob("*") if path.is_file() and "__pycache__" not in path.parts
    ]
    digest = hashlib.sha256()
    for path in [*sorted(files), *shared]:
        rel = path.relative_to(package.parent).as_posix()
        digest.update(f"{rel}\0{hashlib.sha256(path.read_bytes()).hexdigest()}\n".encode())
    for path in convex:
        # Absent outside a repository checkout, where nothing reads the marker.
        found = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else "missing"
        digest.update(f"convex/{path.name}\0{found}\n".encode())
    return digest.hexdigest()


def completion_key(
    *, distro: str, stage: str, release_id: str, provider: ProviderConfig, contract: dict
) -> dict[str, str]:
    """Everything that decides whether a run has work.

    Budget, rate, time and retry limits are left out: they can only stop a pass
    early, and a pass that any of them stopped is never complete. The endpoint
    is hashed because a configured URL could carry a credential.
    """
    return {
        "distro": distro,
        "stage": stage,
        "releaseId": release_id,
        "promptVersion": PROMPT_VERSION,
        "provider": provider.provider,
        "model": provider.model,
        "endpointSha256": hashlib.sha256(provider.base_url.encode()).hexdigest(),
        "tldrCommit": TLDR_COMMIT,
        # Convex's limits decide which pages are too large to read.
        "contractSha256": hashlib.sha256(json.dumps(contract, sort_keys=True).encode()).hexdigest(),
        "codeSha256": code_sha256(),
    }
