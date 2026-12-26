# Agent notes

BetterMan is a Next.js app on Vercel that reads man page data from Convex. A Python pipeline in `ingestion/` turns roff into a JSON document model and uploads dataset releases. There is no other backend.

## Read first

- `README.md` for layout and commands
- `DESIGN.md` for the visual grammar and the contracts the E2E tests assert
- `PRODUCT.md` for who the product is for and what it will not become
- `convex/_generated/ai/guidelines.md` before touching anything in `convex/`
- `.agents/skills/verify-betterman/SKILL.md` to launch the local app and run `nextjs/e2e` with evidence kept in that skill

## Rules

Judgment calls CI cannot catch:

- Only run scripts that exist in `package.json` or CI.
- The document model is defined twice on purpose: `ingestion/ingestion/doc_model.py` and `nextjs/lib/docModel.ts`. Golden fixtures keep parsed shapes aligned; when you change a type, change both sides in the same commit.
- `next build` and `next dev` stop with `SecurityFatalError` when an AI agent runs them on a Next.js release that has a known advisory (Next's `experimental.agentUpgrade` defaults to `security`). Treat that as a blocker, not a flake: bump `next` and `eslint-config-next` to the fixed release in their own pull request instead of retrying past the stop or running the `next upgrade --agent` command the message suggests.
- Start local builds, `pnpm next:e2e`, `pnpm perf:check`, archive benchmarks, and any test harness you write yourself with `pnpm heavy <command>`. It queues them across worktrees and caps memory and time. Never start more than 4 workers in your own harness: one with 14 took down a 64 GB machine. Time a benchmark only when nothing else is running, and report CPU time as well as wall time.
- Keep diffs scoped. Use Conventional Commits.
- Add a line under Unreleased in `CHANGELOG.md` when behavior changes.

## Enforcement

| Rule | What fails a violation |
| --- | --- |
| Visual grammar in markup and `@apply` utilities (square corners, no enclosing borders/raised fills/shadows outside allowlisted overlays, tint only in BetterMan-voice, token colours, red never a fill), plus square corners and BM Text only in global and route CSS | `pnpm next:grammar` (`nextjs/scripts/check-visual-grammar.mjs`) |
| Public Convex functions must not accept a caller-chosen dataset stage | `node scripts/check-convex-public-api.mjs` |
| The `vercel` CLI stays out of the production dependency closure (asked of pnpm on a temporary copy, never written to the repo; retire it with the dev dependency) | `node scripts/check-vercel-prod-closure.mjs`, `scripts/check-vercel-prod-closure.test.mjs` |
| Constants kept in both Python and Convex (generated contract version, option-row cap); generated-layer batch sizes come from the contract, not copies | `node scripts/check-keep-aligned.mjs`, `test_store_batch_sizes_follow_contract_limits` |
| PR whitespace, test-config mixed with application code, Proof head SHA, perf-budget acknowledgement | `docs/agents/pr-guards.md` workflows |
| Every status check the `main` ruleset requires has a CI job in a workflow triggered by `pull_request` | `node scripts/check-required-checks.mjs`, run by `.github/workflows/required-checks.yml` |
| Ingestion must match the deployed Convex ingest contract before writes | `GET /ingest/contract` → `ConvexContractError` |
| Accessible names and `data-bm-*` hooks in `DESIGN.md` | `nextjs/e2e/` |
| Language list copies (`TRANSLATION_ROOTS`, workflow `LOCALES`, CLI `--debian-translation` choices, man-client bundles) | `test_all_translation_language_copies_match_b9`, `nextjs/scripts/build-man-client.test.ts` |

Do not restate a row from this table in always-on prose. When a new check lands, add its row in the same change and delete any duplicate rule sentence.

## Environment

- Node 26, pnpm 10.34.4, Python 3.14, `uv`.
- `nextjs/lib/concepts.generated.json` is gitignored. Run `pnpm concepts:build` on a fresh clone before a bare `tsc`, an editor's TypeScript server, or a bare `vitest`, and again after editing `nextjs/content/concepts/*.md` while `next dev` or `test:watch` runs.
- `pnpm convex:check` provisions a local Convex deployment and writes `.env.local`.
- Curated Linux imports run inside Docker. Full Linux archives (`--<distro>-full`), FreeBSD and macOS run on the host.

## Cursor Cloud specific instructions

- Toolchain on Cloud Agent VMs: put Node **26.5.1** (nvm) and `uv`/`python3.14` on `PATH` ahead of `/exec-daemon/node` (`export PATH="$NVM_DIR/versions/node/v26.5.1/bin:$HOME/.local/bin:$PATH"`). Install `mandoc` (`sudo apt-get install -y --no-install-recommends mandoc`) so `pnpm ingest:test` runs the golden parser fixtures instead of skipping them outside CI.
- Bootstrap: `pnpm install --frozen-lockfile`, then `(cd ingestion && uv sync --frozen)`. Playwright Chromium: `bash scripts/install-playwright-ci.sh` (or `pnpm -C nextjs exec playwright install chromium` once system deps exist).
- Local Convex needs no deploy key: use `CONVEX_AGENT_MODE=anonymous` with `pnpm convex:check`. Seed fixture data while the app is up:

```bash
npx convex env set CONVEX_INGEST_SECRET dev
npx convex env set RATE_LIMIT_TAG_KEY dev
set -a; . ./.env.local; set +a
BETTERMAN_E2E_SEED=1 CONVEX_INGEST_SECRET=dev CONVEX_HTTP_URL="${CONVEX_SITE_URL:-$VITE_CONVEX_SITE_URL}" node scripts/seed-convex-e2e.mjs
```

- Dev server: run `pnpm convex:check`, then source `.env.local` and export Convex URLs the same way CI does before relying on Next API routes:

```bash
set -a; . ./.env.local; set +a
export CONVEX_URL="${CONVEX_URL:-$VITE_CONVEX_URL}"
export NEXT_PUBLIC_CONVEX_URL="$CONVEX_URL"
export RATE_LIMIT_TAG_KEY=dev # must match Convex, or rate-limited routes return 429
CONVEX_AGENT_MODE=anonymous pnpm next:dev
```

  App: http://localhost:3000. Representative checks: `pnpm next:lint`, `pnpm next:grammar`, `pnpm next:test`, `pnpm convex:typecheck`, `pnpm convex:test`, `pnpm ingest:lint`, `pnpm ingest:test`. E2E expects the app on port 3000 (`pnpm next:e2e`).
- Docker is not required for app/unit/e2e work. Curated Linux ingestion needs Docker (not provisioned by default on Cloud Agents).

<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`convex/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->
