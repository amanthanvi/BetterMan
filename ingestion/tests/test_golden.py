"""Golden parser fixtures.

Each roff source under `fixtures/roff` is rendered with the host `mandoc` and
parsed. The result must match `fixtures/golden/<file>.json`. Regenerate with:

    uv run python -m pytest tests/test_golden.py --update-golden

The Next.js tests read these same JSON files in place, so both sides of the
document model are checked against one artifact.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from ingestion.mandoc_parser import (
    _blocks_to_text,
    is_so_stub,
    parse_mandoc_html,
    so_target_name_section,
)

_ROFF = Path(__file__).parent / "fixtures" / "roff"
_GOLDEN = Path(__file__).parent / "fixtures" / "golden"
# bash.1 and curl.1 are verbatim excerpts of the bash 5.2 and curl 8.14.1 pages,
# cut at whole roff lines. The full sources are at 19d20ea1 in this directory.
# The excerpts are verbatim except that trailing spaces are removed on three
# bash.1 lines (original 6010, 6011 and 7908) so the PR whitespace guard passes;
# the rendered mandoc HTML is byte-identical with or without that strip.
# Kept source line ranges:
#   bash.1  1-268 292 365-384 477-515 536 627 681-694 954-967 1274 1513 2626-2672
#           2915-2952 3751 3893-4048 4766-4950 5232-5253 5705-5730 5971
#           6009-6020 6339-6435 7705-7930 9812-10204 11371 11436-11470
#           11578-11808
#   curl.1  1-39 260-320 2191-2527 3053-3076 3557-3577 4318-4406 4613-4654
#           5329-5348 5531-5544 6486-6607 6809-6818
# Each option they keep has the same flags, argument, description and order as in
# the full page; anchor ids differ where dropped terms shift mandoc's `~N` suffixes
# and the parser's duplicate-slug numbering. Dropping a colliding single-word term
# can also let mandoc emit a `<dt id>` on a multi-word term that had none before
# (this is why `--interface`, `--json`, `-q` and `-o` changed id). They stay out of
# the snapshot set so the golden option fingerprint does not change.
# ssh_config.5 is also an excerpt of the upstream page, but unlike bash.1 and curl.1
# it keeps its golden snapshot (its "options" stays []). The full original is at
# c12557f7 in this directory. Kept original line ranges:
#   ssh_config.5  1-150 523-534 554-567 587 598-599 911-929 1523-1539 1623-1645
#                 1681-1687 1710-1718 2330-2345 2378-2385 2392-2395 2431-2442 2445
#                 2462-2464 2486-2494 2511-2542
# The 108-item list of the full page is covered by a synthetic test in
# test_mandoc_parser.py.
# _EXCERPTS holds only the excerpts that have no golden snapshot.
_EXCERPTS = {"bash.1", "curl.1"}
_CASES = sorted(p.name for p in _ROFF.iterdir() if p.is_file() and p.name not in _EXCERPTS)

# CI installs mandoc; locally the suite skips rather than fails without it.
pytestmark = pytest.mark.skipif(
    shutil.which("mandoc") is None and not os.environ.get("CI"),
    reason="mandoc not installed",
)


def _render(path: Path) -> str:
    env = os.environ | {"LC_ALL": "C.UTF-8"}
    proc = subprocess.run(
        ["mandoc", "-Thtml"],
        check=True,
        capture_output=True,
        env=env,
        input=path.read_bytes(),
    )
    return proc.stdout.decode("utf-8", errors="replace")


def _golden_payload(path: Path) -> dict[str, object]:
    source = path.read_bytes()
    stub = is_so_stub(source)
    if stub is not None:
        target = so_target_name_section(stub)
        return {"alias": {"target": list(target) if target else None, "raw": stub}}

    parsed = parse_mandoc_html(_render(path))
    return {
        "description": parsed.description,
        "synopsis": parsed.synopsis,
        "seeAlso": [ref.model_dump() for ref in parsed.see_also or []],
        "options": [opt.model_dump() for opt in parsed.options or []],
        "doc": parsed.doc.model_dump(),
    }


def _replace_golden(path: Path, text: str) -> None:
    # Other tests read goldens, possibly in another xdist worker at the same
    # time. Write a sibling temp file and rename it over the golden, so a reader
    # sees the old or the new file, never a partial one. The pid keeps two
    # workers' temp names apart; the suffix keeps it out of `*.json` globs.
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


@pytest.mark.parametrize("name", _CASES)
def test_golden(name: str, request: pytest.FixtureRequest) -> None:
    payload = _golden_payload(_ROFF / name)
    golden_path = _GOLDEN / f"{name}.json"

    if request.config.getoption("--update-golden"):
        _GOLDEN.mkdir(parents=True, exist_ok=True)
        _replace_golden(
            golden_path, json.dumps(payload, ensure_ascii=False, indent=1, sort_keys=True) + "\n"
        )
        return

    assert golden_path.exists(), f"missing golden {golden_path.name}; run with --update-golden"
    expected = json.loads(golden_path.read_text(encoding="utf-8"))
    assert payload == expected


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        (
            "mount-options.8",
            ["-a , --all", "--map-users", "-o , --options", "--getepoch; --setepoch"],
        ),
        ("su-options.1", ["-c , --command", "- , -l , --login", "--session-command", "--"]),
        ("systemctl-options.1", ["-t , --type=", "--state=", "--help", "--version"]),
        (
            "lsblk-options.8",
            ["-a , --all", "-o , --output", "--hyperlink", "-v, --swapversion", "--blank"],
        ),
        ("generated-options-negative.1", ["--format", "-/", "-"]),
    ],
)
def test_generated_manual_option_terms_exclude_prose_and_nested_values(
    name: str, expected: list[str]
) -> None:
    parsed = parse_mandoc_html(_render(_ROFF / name))
    assert [option.flags for option in parsed.options or []] == expected
    assert all(option.anchorId for option in parsed.options or [])
    if name == "su-options.1":
        assert parsed.options[2].argument == "command"
    if name == "lsblk-options.8":
        assert parsed.options[2].argument == "[mode]"
        assert parsed.options[3].argument == "1"
        assert parsed.options[4].argument == "[0-60|force|poke]"


def test_generated_index_reference_lists_are_not_options() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "generated-reference-index.7"))
    assert [option.flags for option in parsed.options or []] == ["--real"]
    assert "systemd-validatefs@.service(8)" in _blocks_to_text(parsed.doc.blocks)
    assert "foo(1) bar(8)" in _blocks_to_text(parsed.doc.blocks)


def test_generated_argument_and_mixed_config_alias_forms() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "generated-option-forms.1"))
    options = {option.flags: option for option in parsed.options or []}
    assert set(options) == {
        "--bold",
        "--background",
        "--blank",
        "--split",
        "--",
        "-r, --remove",
        "-i[4|6], --inet",
        "--raw",
        "-d, --database",
        "--linux",
        "-b, rd.emergency, emergency",
    }
    for flag, argument in {
        "--bold": "on|off",
        "--background": "8-color|default",
        "--blank": "[0-60|force|poke]",
        "--split": "[BOOL]",
        "--raw": "[payload|packet]",
        "-d, --database": "FILE",
        "--linux": "LINUX",
    }.items():
        assert options[flag].argument == argument
    assert options["--linux"].anchorId == "def-linux-linux-linux-linux"
    assert "Linux=LINUX" in _blocks_to_text(parsed.doc.blocks)


def test_man7_xrefs_link_and_see_also_is_populated() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "tar.1"))
    hrefs: list[str] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            if node.get("type") == "link":
                hrefs.append(str(node.get("href")))
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    walk(parsed.doc.model_dump())
    assert "/man/gzip/1" in hrefs
    assert parsed.see_also is not None
    assert ("gzip", "1") in [(r.name, r.section) for r in parsed.see_also]
    assert all("\n" not in item.title for item in parsed.doc.toc)
    assert "SEE ALSO" in [item.title for item in parsed.doc.toc]


def test_mdoc_synopsis_is_a_line_not_a_table() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "ls.1.mdoc"))
    assert parsed.synopsis and parsed.synopsis[0].startswith("ls [")
    assert not any(block.type == "table" for block in parsed.doc.blocks)


@pytest.mark.parametrize(
    ("name", "anchor", "opening", "continuation", "flag"),
    [
        (
            "tar.1",
            "f",
            "Use archive file or device ARCHIVE.",
            "tar will first examine the environment variable `TAPE'.",
            "-f, --file",
        ),
        (
            "find-name.1",
            "name-2",
            "Base of file name (the path with the leading directories removed)",
            "matches shell pattern pattern.",
            "-name",
        ),
        (
            "ssh_config.5",
            "ForwardAgent",
            "Specifies whether the connection to the authentication agent (if any)",
            "Agent forwarding should be enabled with caution.",
            None,
        ),
    ],
)
def test_real_definition_openings_and_option_descriptions_survive(
    name: str, anchor: str, opening: str, continuation: str, flag: str | None
) -> None:
    parsed = parse_mandoc_html(_render(_ROFF / name))

    def definitions(blocks):
        for block in blocks:
            if block.type == "definition_list":
                for item in block.items:
                    yield item
                    yield from definitions(item.definitionBlocks)
            elif block.type == "list":
                for item in block.items:
                    yield from definitions(item)

    definition = next(item for item in definitions(parsed.doc.blocks) if item.id == anchor)
    text = _blocks_to_text(definition.definitionBlocks)
    assert text.startswith(opening)
    assert continuation in text
    if flag is not None:
        option = next(option for option in parsed.options or [] if option.flags == flag)
        assert option.anchorId == anchor
        assert option.description == text


def test_tbl_first_row_becomes_headers() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "ascii.7"))
    tables = [block for block in parsed.doc.blocks if block.type == "table"]
    assert tables and tables[0].headers[:2] == ["Oct", "Dec"]


def test_bare_see_also_references_become_links() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "rbash.1"))
    see_also = next(b for b in parsed.doc.blocks if b.type == "heading" and b.text == "SEE ALSO")
    idx = parsed.doc.blocks.index(see_also)
    paragraph = parsed.doc.blocks[idx + 1]
    assert paragraph.type == "paragraph"
    assert any(i.type == "link" and i.href == "/man/bash/1" for i in paragraph.inlines)


def test_stub_is_detected() -> None:
    assert is_so_stub((_ROFF / "man.7").read_bytes()) == "man7/groff_man.7"
    assert so_target_name_section("man7/groff_man.7") == ("groff_man", "7")
    assert is_so_stub((_ROFF / "rbash.1").read_bytes()) is None


@pytest.mark.parametrize(
    ("name", "flags"),
    [
        ("tar.1", ["-c, --create", "-x, --extract, --get"]),
        ("git-commit.1", ["-a, --all"]),
        ("dash-prose.1", ["-a"]),
    ],
)
def test_option_extraction_from_roff(name: str, flags: list[str]) -> None:
    parsed = parse_mandoc_html(_render(_ROFF / name))
    assert parsed.options
    extracted = [option.flags for option in parsed.options]
    for flag in flags:
        assert flag in extracted
    if name == "dash-prose.1":
        assert extracted == flags


def test_tar_nested_environment_and_format_values_are_not_options() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "tar.1"))
    assert parsed.options and len(parsed.options) == 156
    flags = [option.flags for option in parsed.options]
    assert "-c, --create" in flags
    assert "-x, --extract, --get" in flags
    assert not any(flag.startswith("TAR_") for flag in flags)
    assert not {"gnu", "oldgnu", "pax, posix", "ustar", "v7"}.intersection(flags)
    # Values keep their original body anchors even though they are not indexed.
    body = parsed.doc.model_dump_json()
    for anchor in ("TAR_FILETYPE", "TAR_FORMAT", "gnu", "oldgnu", "ustar", "v7"):
        assert f'"id":"{anchor}"' in body


# Options of the curl.1 excerpt, in page order. Nested values (`--interface`
# targets, `--telnet-option` assignments, and range examples other than `-500`)
# and ENVIRONMENT items must stay out. `-500` is a `--range` example the
# extractor indexes today; it was also counted in the full page's 270 options.
_CURL_EXCERPT_FLAGS = [
    "--abstract-unix-socket",
    "--alt-svc",
    "--http0.9",
    "-0, --http1.0",
    "--http1.1",
    "--http2",
    "--http2-prior-knowledge",
    "--http3",
    "--http3-only",
    "--ignore-content-length",
    "-k, --insecure",
    "--interface",
    "--ip-tos",
    "--ipfs-gateway",
    "-4, --ipv4",
    "-6, --ipv6",
    "--json",
    "-:, --next",
    "-#, --progress-bar",
    "-r, --range",
    "-500",
    "--rate",
    "--resolve <[+]host:port:addr[,addr]...>",
    "-t, --telnet-option",
    "-1, --tlsv1",
]


@pytest.mark.parametrize("name", ["curl.1", "curl-options.1"])
def test_curl_tlsv1_owns_minus_one_instead_of_range_example(name: str) -> None:
    parsed = parse_mandoc_html(_render(_ROFF / name))
    assert parsed.options
    if name == "curl.1":
        assert [option.flags for option in parsed.options] == _CURL_EXCERPT_FLAGS
    owners = [option for option in parsed.options if "-1" in option.flags]
    assert len(owners) == 1
    assert owners[0].flags == "-1, --tlsv1"
    assert owners[0].anchorId == "def-1-tlsv1"
    assert not any(option.flags == "0-0,-1" for option in parsed.options)


def test_tmux_flag_prose_is_not_a_docbook_option_definition() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "tmux-prose.1"))
    assert parsed.options is None
    description = parsed.doc.blocks[3:]
    assert [block.type for block in description] == ["paragraph", "list"]
    assert "sets the client's key table" in parsed.plain_text


@pytest.mark.parametrize(
    ("name", "flags"),
    [("bare-options.1", ["-a", "-", "--"]), ("bare-options.1.mdoc", ["-l", "-", "+"])],
)
def test_bare_options_exclude_bullets_exit_status_and_format_modifiers(
    name: str, flags: list[str]
) -> None:
    parsed = parse_mandoc_html(_render(_ROFF / name))
    assert parsed.options and [option.flags for option in parsed.options] == flags


# Options of the bash.1 excerpt, in page order: OPTIONS, then the `bind` and
# `set` builtins. Nothing from CONDITIONAL EXPRESSIONS or extglob patterns.
_BASH_EXCERPT_FLAGS = [
    *("-c", "-i", "-l", "-r", "-s", "-v", "-x", "-D", "[-+]O [shopt_option]", "--"),
    *("--debugger", "--dump-po-strings", "--dump-strings", "--help", "--rcfile"),
    *("--login", "--noediting", "--noprofile", "--norc", "--posix", "--restricted"),
    *("--verbose", "--version"),
    *("-m", "-l", "-p", "-P", "-s", "-S", "-v", "-V", "-f", "-q", "-u", "-r", "-x", "-X"),
    *("-a", "-b", "-e", "-f", "-h", "-k", "-m", "-n", "-o", "-p", "-r", "-t", "-u", "-v"),
    *("-x", "-B", "-C", "-E", "-H", "-P", "-T", "--", "-"),
]


def test_bash_conditional_operators_are_not_command_options() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "bash.1"))
    assert parsed.options
    assert [option.flags for option in parsed.options] == _BASH_EXCERPT_FLAGS
    start = next(
        index
        for index, block in enumerate(parsed.doc.blocks)
        if block.type == "heading" and block.text == "CONDITIONAL EXPRESSIONS"
    )
    end = next(
        index
        for index in range(start + 1, len(parsed.doc.blocks))
        if parsed.doc.blocks[index].type == "heading"
        and parsed.doc.blocks[index].level <= parsed.doc.blocks[start].level
    )
    conditional_ids = {
        item.id
        for block in parsed.doc.blocks[start + 1 : end]
        if block.type == "definition_list"
        for item in block.items
    }
    assert len(conditional_ids) == 36
    assert conditional_ids.isdisjoint(option.anchorId for option in parsed.options)
    assert not any(option.flags == "+(pattern-list)" for option in parsed.options)


def test_git_commit_docbook_options_are_preserved() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "git-commit.1"))
    assert parsed.options and len(parsed.options) == 39
    assert any(option.flags == "--" for option in parsed.options)


def test_option_shapes_keep_symbolic_and_grouped_flags_but_not_values_or_operators() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "option-shapes.1"))
    assert parsed.options and [option.flags for option in parsed.options] == [
        "-q",
        "-<digit>",
        "-<, --less-than",
        "-/",
        "-^",
        "--(heading|footing)-(left|center|right)",
        "[--password app-specific-password]",
        "-a",
        "+O",
    ]


def test_printf_modifiers_do_not_become_bare_options() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "printf-modifiers.1"))
    assert parsed.options is None
    definitions = next(block for block in parsed.doc.blocks if block.type == "definition_list")
    assert [item.id for item in definitions.items] == ["_", "def", "+", "0"]


def test_nested_bare_argument_values_keep_body_ids_and_real_bare_options() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "nested-bare-values.1"))
    assert parsed.options
    assert [(option.flags, option.anchorId) for option in parsed.options] == [
        ("--proto", "proto"),
        ("--field", "field"),
        ("--compat", "compat"),
        ("-", "def-5"),
        ("--", "def-6"),
        ("+", "def-7"),
    ]
    definitions = [block for block in parsed.doc.blocks if block.type == "list"]
    assert [[item.id for item in block.items[0][0].items] for block in definitions] == [
        ["def", "def-2"],
        ["def-3"],
        ["def-4"],
    ]


def test_numfmt_field_range_minus_is_not_a_cli_option() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "numfmt-fields.1"))
    assert parsed.options and len(parsed.options) == 5
    assert not any(option.flags == "-" for option in parsed.options)
    fields = parsed.doc.blocks[-1].items
    assert [item.id for item in fields] == ["N", "def-n", "def-n-m", "M", "def"]


def test_nsswitch_compatibility_plus_is_not_a_cli_option() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "nsswitch-compat.5"))
    assert parsed.options and len(parsed.options) == 7
    assert not any(option.flags == "+" for option in parsed.options)
    body = parsed.doc.model_dump_json()
    assert '"id":"def"' in body and '"id":"def-2"' in body
    assert body.index('"id":"def"') < body.index('"id":"def-2"')


@pytest.mark.parametrize(
    ("name", "bare_flags"),
    [("strings-mixed-peers.1", ["-", "--"]), ("vim-stdin.1", ["-"])],
)
def test_flat_cli_operand_and_value_peers_keep_bare_options(
    name: str, bare_flags: list[str]
) -> None:
    parsed = parse_mandoc_html(_render(_ROFF / name))
    assert parsed.options
    assert [option.flags for option in parsed.options if option.flags in {"-", "--", "+"}] == (
        bare_flags
    )


def test_fidelity_fixture_splits_spaced_arguments_but_keeps_joined_flags() -> None:
    parsed = parse_mandoc_html(_render(_ROFF / "parser-text-fidelity.1"))
    options = {option.flags: option for option in parsed.options or []}
    assert options["-f"].argument == "ARCHIVE"
    assert options["-t"].argument == "format"
    assert options["--format"].argument == "FORMAT"
    assert options["-n10"].argument is None
    strings = parse_mandoc_html(_render(_ROFF / "strings-mixed-peers.1"))
    assert (
        next(option for option in strings.options or [] if option.flags == "-t").argument
        == "format"
    )
