"""Complete our own copy of every pinned Alpine archive. No extraction, no Convex client.

Alpine deletes a package from its mirrors once a newer build replaces it, while
`data/alpine-v3.23.json` pins exact builds. The alpine-archives workflow keeps the
directory this script fills, and the import restores it before contacting a mirror.
"""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError

from ingestion.alpine_archives import catalog
from ingestion.debian_indexes import PINS, download
from ingestion.standard_licenses import load_texts

ALPINE_PINS = PINS.with_name("alpine-v3.23.json")
# The importer evicts archives above this size, and an evicted archive would have to
# come from a mirror again.
IMPORT_CACHE_BYTES = 2 * 1024**3


def retain(cache: Path, pins_path: Path = ALPINE_PINS, *, workers: int = 4) -> dict:
    with TemporaryDirectory(prefix="alpine-index-") as indexes:
        pins, _selected, available = catalog(Path(indexes), pins_path)
    packages = sorted((p for p in available.values() if p.pinned_sha256), key=lambda p: p.filename)
    if not packages:
        raise ValueError("The Alpine lock pins no archives")
    total = sum(p.size for p in packages)
    if total > IMPORT_CACHE_BYTES:
        raise ValueError(
            f"Pinned Alpine archives need {total} bytes, over the importer's "
            f"{IMPORT_CACHE_BYTES}-byte cache"
        )

    cache.mkdir(parents=True, exist_ok=True)
    expected = {f"{p.cache_key}.apk" for p in packages}
    stale = [path for path in cache.glob("*.apk") if path.name not in expected]
    for path in stale:
        path.unlink()

    fallbacks = []

    def fetch(package):
        try:
            return download(
                f"{pins['mirror']}/{package.filename}",
                cache / f"{package.cache_key}.apk",
                package.pinned_sha256,
                package.size,
                fallback_url=f"{pins['fallbackMirror']}/{package.filename}",
                on_fallback=lambda _reason: fallbacks.append(package.filename),
            )
        except HTTPError as error:
            error.close()
            if error.code != 404:
                raise
            return None

    with ThreadPoolExecutor(max_workers=workers) as executor:
        sizes = list(executor.map(fetch, packages))
    missing = [p.filename for p, size in zip(packages, sizes, strict=True) if size is None]
    if missing:
        raise RuntimeError(
            f"{len(missing)} pinned Alpine archives are neither retained nor on a mirror; "
            "refresh the reviewed pins: " + ", ".join(missing)
        )
    return {
        "pinned": len(packages),
        "bytes": total,
        "retained": sum(size == 0 for size in sizes),
        "downloaded": sum(size > 0 for size in sizes),
        "downloadedBytes": sum(sizes),
        "fallbacks": len(fallbacks),
        "removedStale": len(stale),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True, help="Directory of retained APKs")
    parser.add_argument(
        "--workdir",
        type=Path,
        help="Also put the pinned SPDX texts here, so a rehearsal in it needs no network",
    )
    args = parser.parse_args()
    print(json.dumps(retain(args.cache.resolve()), indent=2))
    if args.workdir:
        args.workdir.mkdir(parents=True, exist_ok=True)
        load_texts(args.workdir.resolve())


if __name__ == "__main__":
    main()
