"""The retained copy keeps pinned Alpine builds importable after the mirrors drop them."""

import base64
import hashlib
import io
from urllib.error import HTTPError

import pytest

from ingestion import debian_indexes as indexes
from ingestion.alpine_archives import AlpinePackage
from scripts import retain_alpine_archives as retention

PINS = {
    "mirror": "https://dl-cdn.alpinelinux.org/alpine/v3.23",
    "fallbackMirror": "https://alpine.mirror.net.za/v3.23",
}


def package(name, body, *, pinned=True):
    return AlpinePackage(
        name,
        "1-r0",
        f"main/x86_64/{name}-1-r0.apk",
        "Q1" + base64.b64encode(hashlib.sha1(body).digest()).decode(),
        len(body),
        pinned_sha256=hashlib.sha256(body).hexdigest() if pinned else "",
    )


@pytest.fixture
def mirrors(monkeypatch):
    """Two mirrors serving `files` by URL; anything else is a 404, as after an upstream drop."""
    files, calls = {}, []

    def urlopen(request, **kwargs):
        calls.append(request.full_url)
        if request.full_url not in files:
            raise HTTPError(request.full_url, 404, "gone", {}, io.BytesIO())
        return io.BytesIO(files[request.full_url])

    monkeypatch.setattr(indexes, "urlopen", urlopen)
    return files, calls


def lock(monkeypatch, *packages):
    monkeypatch.setattr(
        retention, "catalog", lambda root, path: (PINS, [], {p.name: p for p in packages})
    )


def test_dropped_packages_come_from_the_retained_copy_without_a_request(
    tmp_path, monkeypatch, mirrors
):
    _files, calls = mirrors
    dropped = package("dropped-doc", b"old build")
    lock(monkeypatch, dropped, package("unpinned", b"never fetched", pinned=False))
    (tmp_path / f"{dropped.cache_key}.apk").write_bytes(b"old build")
    report = retention.retain(tmp_path)
    assert calls == []
    assert (report["pinned"], report["retained"], report["downloaded"]) == (1, 1, 0)


def test_missing_and_damaged_copies_are_replaced_and_stale_ones_removed(
    tmp_path, monkeypatch, mirrors
):
    files, calls = mirrors
    new, damaged = package("new-doc", b"new build"), package("damaged-doc", b"good bytes")
    lock(monkeypatch, new, damaged)
    files[f"{PINS['mirror']}/{new.filename}"] = b"new build"
    files[f"{PINS['fallbackMirror']}/{damaged.filename}"] = b"good bytes"
    (tmp_path / f"{damaged.cache_key}.apk").write_bytes(b"evil bytes")
    (tmp_path / "superseded.apk").write_bytes(b"from an older lock")
    report = retention.retain(tmp_path, workers=1)
    assert {p.name: p.read_bytes() for p in tmp_path.iterdir()} == {
        f"{new.cache_key}.apk": b"new build",
        f"{damaged.cache_key}.apk": b"good bytes",
    }
    assert (report["downloaded"], report["fallbacks"], report["removedStale"]) == (2, 1, 1)
    assert len(calls) == 3


def test_every_unavailable_package_is_named_and_nothing_unverified_is_kept(
    tmp_path, monkeypatch, mirrors
):
    files, _calls = mirrors
    kept, first, second = (package(n, n.encode()) for n in ("kept-doc", "a-doc", "b-doc"))
    lock(monkeypatch, kept, first, second)
    files[f"{PINS['mirror']}/{kept.filename}"] = b"kept-doc"
    with pytest.raises(RuntimeError, match="2 pinned Alpine archives") as caught:
        retention.retain(tmp_path)
    assert first.filename in str(caught.value) and second.filename in str(caught.value)
    assert [p.name for p in tmp_path.iterdir()] == [f"{kept.cache_key}.apk"]


def test_replaced_upstream_bytes_are_refused(tmp_path, monkeypatch, mirrors):
    files, _calls = mirrors
    pinned = package("tool-doc", b"reviewed!")
    lock(monkeypatch, pinned)
    for mirror in PINS.values():
        files[f"{mirror}/{pinned.filename}"] = b"rebuilt!!"
    with pytest.raises(indexes.DownloadIntegrityError):
        retention.retain(tmp_path)
    assert list(tmp_path.iterdir()) == []


def test_a_set_the_importer_would_evict_is_refused(tmp_path, monkeypatch):
    lock(monkeypatch, package("large-doc", b"x"))
    monkeypatch.setattr(retention, "IMPORT_CACHE_BYTES", 0)
    with pytest.raises(ValueError, match="over the importer's"):
        retention.retain(tmp_path)


def test_the_committed_lock_fits_the_importer_cache(tmp_path):
    pins, _selected, available = retention.catalog(tmp_path / "indexes", retention.ALPINE_PINS)
    pinned = [p for p in available.values() if p.pinned_sha256]
    assert len(pinned) == len(pins["packageSha256"])
    assert sum(p.size for p in pinned) <= retention.IMPORT_CACHE_BYTES
