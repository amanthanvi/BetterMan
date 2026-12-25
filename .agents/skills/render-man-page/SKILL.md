---
name: render-man-page
description: "Render a seeded man page in the local BetterMan app and compare documented counts with the constants the code ships. Use when changing man-page rendering, the document model, or copy that states a chunk budget, page batch, section limit, or activation deadline."
---

# Render a man page

Open one seeded page in the running app and confirm the document that was uploaded is the document on screen. Then compare any count in the docs or UI with the constant the code ships. Stop when a count disagrees.

## When to use

- A change touches man-page rendering, the document model, or the seeded page fixture.
- Docs, UI copy, or a test name state a chunk budget, page batch, section limit, or activation deadline.

## Render

From the repository root, with Node 26 and pnpm 10.34:

```bash
pnpm install
pnpm app:up --dev
```

This starts Convex and `next dev`, seeds the fixture and returns when `http://127.0.0.1:3000` answers. The servers keep running; stop them with `pnpm app:down`. If another checkout holds port 3000, pass `--port`: its page can look fine while the files you changed are not what is running.

Open these URLs and check each point in the browser:

1. `http://127.0.0.1:3000/man/tar/1`
   - The accessible heading contains `tar(1)`.
   - The visible description is `an archiving utility`.
   - The running head is hidden from assistive tech and shows `TAR(1)` on both sides, with `User Commands` between them on a wide viewport.
   - The page does not add a second `NAME` heading in the body.
   - The options table is named `Command-line options` and includes `--create`.
   - `SEE ALSO` links to `gzip(1)`.
   - The `Related commands` region is present.
   - `Find in page` focuses the find textbox.
2. `http://127.0.0.1:3000/man/gunzip/1` ends on `/man/gzip/1`.
3. `http://127.0.0.1:3000/man/printf` offers both `printf(1)` and `printf(3)`.

`pnpm next:e2e` asserts the same hooks. Use it when the manual pass is unclear. It does not replace opening the page.

## Counts

Read the constants and the sentences that quote them. Fail this verification when a documented or on-screen number disagrees with the constant.

| What a reader sees | Constant |
| --- | --- |
| Section offset cap of 5,000 in `nextjs/README.md` | `MAX_LEGACY_SECTION_SCAN` in `convex/queries.ts`, and the cursor-less offset max in `nextjs/app/api/[...path]/route.ts` |
| Section `limit` of 1 to 500, default 200, in `nextjs/README.md` | `MAX_SECTION_LIMIT` in `convex/queries.ts`, and the limit default and max in `nextjs/app/api/[...path]/route.ts` |
| Page and byte limits in `ingestion/README.md` | `_page_batch_limits` in `ingestion/ingestion/ingest_runner.py` uses `MAX_SYMBOLS` from `ingestion/ingestion/symbols.py`. Check the computed default in `test_page_batch_limits_come_from_the_environment`. |
| Activation deadline in `ingestion/README.md` | `DEFAULT_ACTIVATION_TIMEOUT_SECONDS` and `MAX_ACTIVATION_TIMEOUT_SECONDS` in `ingestion/ingestion/convex_client.py` |
| Legacy inline field and chunk budget in UTF-8 bytes | `CONTENT_FIELD_UTF8_BYTES` in `convex/_legacyContent.ts` |

```bash
rg -n 'MAX_LEGACY_SECTION_SCAN|MAX_SECTION_LIMIT|5000|defaultValue: 200|5,000|_page_batch_limits|safe_items|MAX_SYMBOLS|ACTIVATION_TIMEOUT_SECONDS|CONTENT_FIELD_UTF8_BYTES|PAGE_BATCH_BYTES|Page uploads default|Activation polls' \
  nextjs/README.md convex/queries.ts convex/_legacyContent.ts \
  'nextjs/app/api/[...path]/route.ts' \
  ingestion/README.md ingestion/ingestion/{ingest_runner,symbols,convex_client}.py \
  ingestion/tests/test_ingest_runner_helpers.py
```

A sentence left on an old chunk count after the code moved to a byte budget is a failure, even when the page itself renders.

## Report

Say which URL you opened, the heading and description you saw, whether the alias redirect and the printf picker matched, and each count pair as match or mismatch. Name the constant and the sentence when they disagree.
