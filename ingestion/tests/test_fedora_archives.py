"""Archive trust boundaries are independent of package installation tools."""

import io
import os
import shutil
import tarfile

import pytest

from ingestion.debian_archives import ArchiveStore, ExtractedQuota
from ingestion.fedora_archives import ArchivePackage, extract_payload


def package():
    return ArchivePackage("fixture", "1", "Packages/f/fixture.rpm", "a" * 64, 1)


def payload(members):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as archive:
        for name, body, target in members:
            item = tarfile.TarInfo(name)
            if target:
                item.type, item.linkname = tarfile.SYMTYPE, target
                archive.addfile(item)
            else:
                item.size = len(body)
                archive.addfile(item, io.BytesIO(body))
    return io.BytesIO(raw.getvalue())


def test_blocked_error_names_package_link_and_target(tmp_path):
    entries = extract_payload(
        payload([("usr/share/licenses/fixture/LICENSE", b"", "/etc/license")]),
        package(),
        tmp_path,
        quota=ExtractedQuota(tmp_path / "files"),
    )
    store = ArchiveStore(tmp_path)
    store.add(package(), entries)
    try:
        with pytest.raises(
            ValueError, match="fixture:usr/share/licenses/fixture/LICENSE -> etc/license"
        ):
            store.resolve("fixture", "usr/share/licenses/fixture/LICENSE")
    finally:
        store.db.close()


@pytest.mark.parametrize("target_first", [False, True])
def test_notice_target_retained_only_from_same_archive_regular_member(tmp_path, target_first):
    from ingestion.fedora_archives import retain_notice_targets

    members = [
        ("usr/share/licenses/fixture/LICENSE", b"", "/opt/tool/legal.txt"),
        ("opt/tool/legal.txt", b"packager selected notice", None),
    ]
    stream = payload(members[::-1] if target_first else members)
    quota = ExtractedQuota(tmp_path / "files")
    entries = extract_payload(stream, package(), tmp_path, quota=quota)
    stream.seek(0)
    entries = retain_notice_targets(stream, package(), tmp_path, entries, quota=quota)
    store = ArchiveStore(tmp_path)
    store.add(package(), entries)
    try:
        assert store.resolve("fixture", members[0][0]) == b"packager selected notice"
        assert not any(p.is_symlink() for p in tmp_path.rglob("*"))
        assert quota.used == len(b"packager selected notice")
    finally:
        store.db.close()


@pytest.mark.parametrize(
    "kind", [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE, tarfile.DIRTYPE]
)
def test_special_notice_target_stays_blocked(tmp_path, kind):
    from ingestion.fedora_archives import retain_notice_targets

    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as archive:
        link = tarfile.TarInfo("usr/share/licenses/fixture/LICENSE")
        link.type, link.linkname = tarfile.SYMTYPE, "/opt/legal"
        archive.addfile(link)
        target = tarfile.TarInfo("opt/legal")
        target.type, target.linkname = kind, "/etc/passwd"
        archive.addfile(target)
    stream = io.BytesIO(raw.getvalue())
    quota = ExtractedQuota(tmp_path / "files")
    entries = extract_payload(stream, package(), tmp_path, quota=quota)
    stream.seek(0)
    assert retain_notice_targets(stream, package(), tmp_path, entries, quota=quota) == entries
    assert entries[0][2] == "blocked"
    assert quota.used == 0


@pytest.mark.parametrize("other_notice", [False, True])
def test_jvm_manual_named_license_never_becomes_retained_notice_file(tmp_path, other_notice):
    from ingestion.fedora_archives import notice_targets, retain_notice_targets

    path = "usr/lib/jvm/jdk/man/man1/license.1"
    members = [
        (path, b"", "/opt/source.1"),
        ("usr/bin/tool", b"", "/opt/source.1"),
        ("opt/source.1", b".so /etc/passwd\n", None),
    ]
    if other_notice:
        members.append(("usr/share/licenses/fixture/LICENSE", b"", "/opt/source.1"))
    stream = payload(members)
    quota = ExtractedQuota(tmp_path / "files")
    entries = extract_payload(stream, package(), tmp_path, quota=quota)
    assert notice_targets(entries) == ({"opt/source.1"} if other_notice else set())
    stream.seek(0)
    retained = retain_notice_targets(stream, package(), tmp_path, entries, quota=quota)
    assert retained[0][2] == retained[1][2] == "blocked"
    if not other_notice:
        assert retained == entries and quota.used == 0
    store = ArchiveStore(tmp_path)
    store.add(package(), retained)
    try:
        with pytest.raises(ValueError, match="leaves archive documentation roots"):
            store.resolve("fixture", path)
    finally:
        store.db.close()


@pytest.mark.skipif(
    shutil.which("bsdtar") is None and not os.environ.get("CI"),
    reason="libarchive is not installed",
)
def test_libarchive_conversion_of_rpm_style_deferred_cpio_hardlinks(tmp_path):
    from ingestion.fedora_archives import _rpm_payload

    archive = tmp_path / "deferred.cpio"
    raw = bytearray()
    target = "usr/share/licenses/fixture/EMPTY"
    link = "usr/share/licenses/fixture/LICENSE"
    for name, body, inode, count in [
        (target, b"", 1, 2),
        (link, b"actual notice\n", 1, 2),
        ("TRAILER!!!", b"", 0, 1),
    ]:
        encoded = name.encode() + b"\0"
        fields = (inode, 0o100644, 0, 0, count, 0, len(body), 0, 0, 0, 0, len(encoded), 0)
        raw.extend(b"070701" + b"".join(f"{value:08x}".encode() for value in fields) + encoded)
        raw.extend(b"\0" * (-len(raw) % 4))
        raw.extend(body)
        raw.extend(b"\0" * (-len(raw) % 4))
    archive.write_bytes(raw)
    entries = _rpm_payload(
        archive,
        lambda stream: extract_payload(
            stream, package(), tmp_path, quota=ExtractedQuota(tmp_path / "files")
        ),
    )
    store = ArchiveStore(tmp_path)
    store.add(package(), entries)
    try:
        # This is the pre-existing in-root loss too: libarchive converts the
        # first member to a blank regular file and the data member to a hardlink.
        assert store.resolve("fixture", link) == b""
        assert {path: kind for _, path, kind, _, _ in entries} == {target: "file", link: "link"}
    finally:
        store.db.close()


def test_rpm_payload_keeps_only_docs_and_never_creates_links_or_runs_scripts(tmp_path):
    body = b".TH TOOL 1\n.SH NAME\ntool - fixture\n"
    source = payload(
        [
            ("usr/share/man/man1/tool.1", body, None),
            ("usr/share/man/man1/alias.1", b"", "tool.1"),
            ("usr/share/licenses/fixture/LICENSE", b"license notice", None),
            (".postinstall", b"touch /tmp/never-executed", None),
            ("usr/share/doc/site/a\\b.html", b"unrelated Linux filename", None),
        ]
    )
    entries = extract_payload(source, package(), tmp_path, quota=ExtractedQuota(tmp_path / "files"))
    store = ArchiveStore(tmp_path, registrations={"packages": {}})
    store.add(package(), entries)
    assert store.resolve("fixture", "usr/share/man/man1/alias.1") == body
    assert len(entries) == 3
    assert all(not p.is_symlink() for p in tmp_path.rglob("*"))
    assert not any(p.name == ".postinstall" for p in tmp_path.rglob("*"))
    store.db.close()


def test_retained_member_names_reject_traversal(tmp_path):
    # Member names decide where files are written, so ".." is never allowed there.
    with pytest.raises(ValueError, match="Unsafe"):
        extract_payload(
            payload([("usr/share/man/../../escape", b"x", None)]),
            package(),
            tmp_path,
            quota=ExtractedQuota(tmp_path / "files"),
        )
    assert not (tmp_path / "escape").exists()


def test_symlink_targets_stop_at_the_archive_root_and_stay_data(tmp_path):
    # Fedora's llvm12 links /usr/bin entries with one ".." too many; the kernel stops
    # ".." at /, and so does extraction. Targets name archive paths and are never
    # created on disk or read from the host; ones outside allowed roots stay blocked.
    entries = extract_payload(
        payload(
            [
                ("usr/bin/bugpoint-12", b"", "../../usr/lib64/llvm12/bin/bugpoint"),
                ("usr/bin/clang-12", b"", "../../../../usr/bin/clang"),
                ("usr/share/man/man1/escape.1", b"", "../../../../../etc/passwd"),
            ]
        ),
        package(),
        tmp_path,
        quota=ExtractedQuota(tmp_path / "files"),
    )
    links = {path: (kind, target) for _pkg, path, kind, target, _digest in entries}
    assert links["usr/bin/bugpoint-12"] == ("blocked", "usr/lib64/llvm12/bin/bugpoint")
    assert links["usr/bin/clang-12"] == ("binary-link", "usr/bin/clang")
    assert links["usr/share/man/man1/escape.1"] == ("blocked", "etc/passwd")
    assert all(not p.is_symlink() for p in tmp_path.rglob("*"))
    assert not (tmp_path / "etc").exists()
    store = ArchiveStore(tmp_path, registrations={"packages": {}})
    store.add(package(), entries)
    with pytest.raises(ValueError, match="leaves archive documentation roots"):
        store.resolve("fixture", "usr/share/man/man1/escape.1")
    store.db.close()


@pytest.mark.parametrize("request_line", [b".so man1/part.1 extra\n", b".so\n"])
def test_unsupported_include_fails_only_that_page(tmp_path, request_line):
    # Arch and Alpine full imports stopped on one such page; it is now a per-page
    # failure that names the page, counted by the archive parse gate.
    entries = extract_payload(
        payload(
            [
                ("usr/share/man/man1/odd.1", b".TH ODD 1\n" + request_line, None),
                ("usr/share/man/man1/fine.1", b".TH FINE 1\n.SH NAME\nfine - ok\n", None),
                ("usr/share/man/man1/part.1", b"part\n", None),
            ]
        ),
        package(),
        tmp_path,
        quota=ExtractedQuota(tmp_path / "files"),
    )
    store = ArchiveStore(tmp_path, registrations={"packages": {}})
    store.add(package(), entries)
    with pytest.raises(ValueError, match="fixture:usr/share/man/man1/odd.1: Unsupported roff"):
        store.resolve("fixture", "usr/share/man/man1/odd.1")
    assert b"fine - ok" in store.resolve("fixture", "usr/share/man/man1/fine.1")
    store.db.close()


def test_other_include_errors_still_stop_the_import(tmp_path):
    entries = extract_payload(
        payload(
            [
                ("usr/share/man/man1/a.1", b".TH A 1\n.so man1/b.1\n", None),
                ("usr/share/man/man1/b.1", b"b\n", None),
            ]
        ),
        package(),
        tmp_path,
        quota=ExtractedQuota(tmp_path / "files"),
    )
    store = ArchiveStore(tmp_path, registrations={"packages": {}})
    store.add(package(), entries)
    resolve = store.resolve

    def refusing(pkg, path, *args, **kwargs):
        if path.endswith("/b.1"):
            raise RuntimeError("Archive dependency requires excluded package b")
        return resolve(pkg, path, *args, **kwargs)

    store.resolve = refusing
    with pytest.raises(RuntimeError, match="excluded package"):
        resolve("fixture", "usr/share/man/man1/a.1")
    store.db.close()


def test_retained_source_limit_is_shared_across_payloads(tmp_path):
    quota = ExtractedQuota(tmp_path / "files", limit=4)
    with pytest.raises(RuntimeError, match="disk limit"):
        extract_payload(
            payload([("usr/share/man/man1/tool.1", b"12345", None)]),
            package(),
            tmp_path,
            quota=quota,
        )
    assert quota.used == 0


def test_rpm_scriptlets_are_bounded_data_and_use_static_alternatives_parser(tmp_path):
    import struct

    from ingestion.debian_alternatives import parse_alternatives
    from ingestion.fedora_archives import rpm_scripts

    script = (
        b"/usr/sbin/alternatives --install /usr/bin/soelim soelim /usr/bin/soelim.groff 300 "
        b"--slave /usr/share/man/man1/soelim.1 soelim.1 /usr/share/man/man1/soelim.groff.1 "
        b">/dev/null 2>&1 || :\ntouch /tmp/never-executed\n\0"
    )

    def header(records, data):
        return (
            b"\x8e\xad\xe8\x01"
            + b"\0" * 4
            + struct.pack(">II", len(records), len(data))
            + b"".join(struct.pack(">IIII", *record) for record in records)
            + data
        )

    archive = tmp_path / "fixture.rpm"
    archive.write_bytes(
        b"\xed\xab\xee\xdb" + b"\0" * 92 + header([], b"") + header([(1024, 6, 0, 1)], script)
    )
    scripts = rpm_scripts(archive)
    offers, _ = parse_alternatives(scripts[0][1].decode())
    assert [(o.name, o.priority) for o in offers] == [("soelim", 300)]
    assert not (tmp_path / "never-executed").exists()
    archive.write_bytes(
        b"\xed\xab\xee\xdb"
        + b"\0" * 92
        + b"\x8e\xad\xe8\x01"
        + b"\0" * 4
        + struct.pack(">II", 65537, 0)
    )
    with pytest.raises(ValueError, match="Oversized RPM header"):
        rpm_scripts(archive)


@pytest.mark.parametrize("pkgid", ["a" * 64, "b" * 64])
def test_fedora_catalog_binds_filelists_to_primary_and_requires_duplicate_version_pins(
    tmp_path, monkeypatch, pkgid
):
    import hashlib
    import json
    import sqlite3
    from contextlib import closing
    from pathlib import Path

    from compression.zstd import compress

    from ingestion import fedora_archives as fedora

    digest = "a" * 64
    primary = f"""<metadata xmlns="http://linux.duke.edu/metadata/common" xmlns:rpm="http://linux.duke.edu/metadata/rpm">
<package type="rpm">
<name>fixture</name>
<arch>x86_64</arch>
<version epoch="0" ver="1" rel="1"/>
<checksum type="sha256">{digest}</checksum>
<size package="100"/>
<location href="Packages/f/fixture.rpm"/>
<format>
<rpm:license>MIT</rpm:license>
<rpm:sourcerpm>fixture-1-1.src.rpm</rpm:sourcerpm>
<rpm:requires/>
<rpm:provides/>
</format>
</package>
</metadata>"""
    entry = primary[primary.index("<package ") : primary.index("</metadata>")]
    newer, newer_digest = entry.replace('ver="1"', 'ver="2"'), "c" * 64
    primary = primary.replace(entry, entry + newer.replace(digest, newer_digest))
    files = f'''<filelists xmlns="http://linux.duke.edu/metadata/filelists">
<package name="fixture" arch="x86_64" pkgid="{pkgid}">
<file>/usr/share/man/man1/fixture.1</file>
<file>/usr/share/doc/site/a\\b.html</file>
</package>
<package name="fixture" arch="x86_64" pkgid="{newer_digest}">
<file>/usr/share/man/man1/fixture-next.1</file>
</package>
</filelists>'''
    blobs = {
        "primary.xml.zst": compress(primary.encode()),
        "filelists.xml.zst": compress(files.encode()),
    }
    repomd = (
        '<repomd xmlns="http://linux.duke.edu/metadata/repo">'
        + "".join(
            f'<data type="{kind}"><checksum type="sha256">'
            f"{hashlib.sha256(blobs[kind + '.xml.zst']).hexdigest()}</checksum>"
            f"<size>{len(blobs[kind + '.xml.zst'])}</size>"
            f'<location href="repodata/{kind}.xml.zst"/></data>'
            for kind in ("primary", "filelists")
        )
        + "</repomd>"
    )
    blobs["repomd.xml"] = repomd.encode()
    pins = json.loads((Path(__file__).parents[1] / "data/fedora-44.json").read_text())
    pins.update(
        releaseSha256=hashlib.sha256(blobs["repomd.xml"]).hexdigest(),
        packageVersions={"fixture": "0:1-1"},
    )
    pinfile = tmp_path / "pins.json"
    pinfile.write_text(json.dumps(pins))

    def download(url, destination, checksum, size=None, **_kwargs):
        raw = blobs[url.rsplit("/", 1)[-1]]
        assert hashlib.sha256(raw).hexdigest() == checksum
        assert size is None or len(raw) == size
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(raw)

    monkeypatch.setattr(fedora, "download", download)
    if pkgid != digest:
        with pytest.raises(ValueError, match="digest mismatch"):
            fedora.catalog(tmp_path / "indexes", pinfile)
        return
    _, packages, available = fedora.catalog(tmp_path / "indexes", pinfile)
    assert [(p.name, p.version) for p in packages] == [("fixture", "0:1-1")]
    assert available["fixture"].license == "MIT"
    with closing(sqlite3.connect(tmp_path / "indexes/owners.sqlite3")) as owners:
        assert owners.execute("SELECT path FROM owners").fetchall() == [
            ("usr/share/man/man1/fixture.1",)
        ]
    for versions, error in [
        ({}, "Multiple Fedora package versions"),
        ({"fixture": "0:1-1", "missing": "1"}, "Pinned Fedora version unavailable"),
    ]:
        pins["packageVersions"] = versions
        pinfile.write_text(json.dumps(pins))
        with pytest.raises(ValueError, match=error):
            fedora.catalog(tmp_path / "indexes", pinfile)


def test_large_notices_keep_all_text_through_the_stored_license_limit():
    from ingestion.ingest_runner import _iter_license_items

    text = "copyright notice\n" * 280000
    with pytest.raises(RuntimeError, match="Convex 1 MiB"):
        list(
            _iter_license_items(
                licenses={"large": text}, distro="fedora", dataset_release_id="test"
            )
        )
    items = list(
        _iter_license_items(
            licenses={"large": text}, distro="fedora", dataset_release_id="test", stored=True
        )
    )
    assert items[0]["licenseText"] == text
    with pytest.raises(RuntimeError, match="stored-notice 7 MiB"):
        list(
            _iter_license_items(
                licenses={"huge": "x" * (7 * 1024**2)},
                distro="fedora",
                dataset_release_id="test",
                stored=True,
            )
        )


def test_fedora_requires_deployed_stored_license_capability_before_acquisition(monkeypatch):
    from ingestion import debian_publish

    class Client:
        def __init__(self, *args):
            pass

        def require_deployed_contract(self):
            return {"schemaVersion": 8, "acquisitions": ["fedora-rpm-extraction"]}

    monkeypatch.setattr(debian_publish, "ConvexIngestClient", Client)
    monkeypatch.setattr(debian_publish, "Workspace", lambda *a, **kw: pytest.fail("no acquisition"))
    with pytest.raises(RuntimeError, match="stored-license support"):
        debian_publish.ingest_debian(
            activate=True,
            convex_url="unused",
            ingest_secret="unused",
            dataset_stage="staging",
            git_sha="test",
            distro="fedora",
        )
