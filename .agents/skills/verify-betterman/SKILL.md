---
name: verify-betterman
description: "Launch BetterMan locally, health-check it, and drive it with the Playwright specs in nextjs/e2e. Use when a change needs end-to-end evidence. Screenshots, traces, and logs stay in this skill's evidence directory."
---

# Verify BetterMan

Drive the running app the way a reader does, then keep the evidence here. The behavioral contract is `nextjs/e2e/`. Seeded-page checks and documented counts are `.agents/skills/render-man-page/SKILL.md`. Toolchain, the anonymous Convex loop, and pull-request guards are `AGENTS.md`, `docs/runbooks/e2e-debug.md`, and `docs/agents/`. This skill only sequences those and points Playwright at a directory it owns.

Open one file under `references/features/` for the surface you changed. Walk `references/features/README.md` top to bottom for a broad pass.

## Evidence

`BM_VERIFY_EVIDENCE` is `<repo>/.agents/skills/verify-betterman/evidence` (gitignored). Launch replaces that directory. Screenshots, traces, the HTML report, and command logs go there. Cleanup leaves the directory in place.

Run Playwright from `nextjs/`. The root `pnpm next:e2e` script inserts a `--`, and Playwright then treats later flags as file names.

## Install

From the repo root, with Node 26 and pnpm 10.34 on `PATH` (see `AGENTS.md`):

```bash
pnpm install --frozen-lockfile
bash scripts/install-playwright-ci.sh
```

The CI installer needs GNU `timeout` (or `gnutimeout`) and apt. When those are missing and Chromium is already installed, use the fallback in `AGENTS.md`:

```bash
pnpm -C nextjs exec playwright install chromium
```

## Launch

The specs run against the production server from the `e2e` job in `.github/workflows/ci.yml`: `next build`, then `next start`. `pnpm app:up` does that against a seeded local Convex deployment and returns when the app answers. The servers keep running, so never start them in the foreground. `next dev` is the wrong server for this drive: man-page CSP checks expect no Next dev runtime.

```bash
set -euo pipefail
export PATH="${NVM_DIR:-$HOME/.nvm}/versions/node/v26.5.1/bin:${HOME}/.local/bin:${PATH}"
cd "$(git rev-parse --show-toplevel)"
EVIDENCE="$(pwd)/.agents/skills/verify-betterman/evidence"
rm -rf "$EVIDENCE"
mkdir -p "$EVIDENCE"
chmod 700 "$EVIDENCE"
trap 'cp .local-app/*.log "$EVIDENCE/"' EXIT
pnpm app:up 2>&1 | tee "$EVIDENCE/launch.log"
```

Run it again after an edit. It repeats only the steps whose inputs changed, and takes under a second when none did. `--rebuild` and `--reseed` force a step. A failed step exits 1 with the end of its log.

It refuses to start when `CONVEX_DEPLOY_KEY`, `CONVEX_DEPLOYMENT_TOKEN` or `CONVEX_SELF_HOSTED_URL` is set, or `CONVEX_DEPLOYMENT` names a cloud deployment, as Convex resolves them from the shell, `.env.local` and `.env`, because it pushes functions and sets env vars there. It also refuses a port that something else holds. Stop this checkout's `pnpm next:dev` first. Leave a server from another checkout alone and pass `--port` instead, then use that port in the URLs below.

If `git status` shows `convex/_generated` drift, the committed copy is stale. Report it. Do not include it in this skill's change.

## Health

```bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
EVIDENCE="$(pwd)/.agents/skills/verify-betterman/evidence"
curl -fsS -o "$EVIDENCE/robots.txt" -w "%{http_code}\n" http://127.0.0.1:3000/robots.txt | tee "$EVIDENCE/health-robots.status"
curl -fsS http://127.0.0.1:3000/api/v1/info | tee "$EVIDENCE/info.json"
echo
node --input-type=module -e 'import fs from "node:fs"; const info=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if (!(info.pageCount>0)) { console.error(info); process.exit(1) } console.log("pageCount", info.pageCount, "release", info.datasetReleaseId)' "$EVIDENCE/info.json" | tee "$EVIDENCE/health-info.txt"
curl -fsS -G http://127.0.0.1:3000/api/v1/search --data-urlencode "q=tar" --data-urlencode "limit=5" | tee "$EVIDENCE/search-tar.json"
echo
node --input-type=module -e 'import fs from "node:fs"; const body=fs.readFileSync(process.argv[1],"utf8"); if (!body.includes("tar")) { console.error(body.slice(0,500)); process.exit(1) } console.log("search tar ok")' "$EVIDENCE/search-tar.json"
```

A missing `RATE_LIMIT_TAG_KEY` on the Next process answers 429. The value has to match the Convex env set during launch.

## Drive

One config layers screenshots and this evidence directory onto `nextjs/playwright.config.ts`. The product config stays the contract. `--config` is passed twice on purpose: the `e2e` script pins the product file, and the later flag selects the skill file. `evidence.config.ts` sits outside `nextjs/` lint and tsconfig coverage on purpose.

```bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
EVIDENCE="$(pwd)/.agents/skills/verify-betterman/evidence"
CONFIG="$(pwd)/.agents/skills/verify-betterman/evidence.config.ts"
export BM_VERIFY_EVIDENCE="$EVIDENCE"
export E2E_BASE_URL="http://127.0.0.1:3000"
pnpm -C nextjs e2e --config "$CONFIG" 2>&1 | tee "$EVIDENCE/e2e.log"
```

A passing run stores a screenshot for each test that opens a page (request-only tests have none) under `evidence/test-results/` and the HTML report under `evidence/playwright-report/`. Traces are kept when a test fails (`trace: retain-on-failure`). A later run rewrites the HTML report, so cite the summary from `evidence/e2e.log`.

Capture a trace of a passing reader path as well:

```bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
EVIDENCE="$(pwd)/.agents/skills/verify-betterman/evidence"
CONFIG="$(pwd)/.agents/skills/verify-betterman/evidence.config.ts"
export BM_VERIFY_EVIDENCE="$EVIDENCE"
export E2E_BASE_URL="http://127.0.0.1:3000"
pnpm -C nextjs e2e --config "$CONFIG" --trace on --output "$EVIDENCE/home-trace" e2e/home.spec.ts 2>&1 | tee "$EVIDENCE/home-trace.log"
```

For one feature, pass that spec's path (see the feature file), for example `e2e/search.spec.ts`.

## Render a man page

When the server from Launch is already healthy, follow the Render and Counts sections of `.agents/skills/render-man-page/SKILL.md`. Use this server. Do not start `pnpm next:dev` on port 3000 while it is running.

## Clean up

```bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
pnpm app:down
git status --short -- nextjs/next-env.d.ts convex/_generated
echo "evidence remains at $(pwd)/.agents/skills/verify-betterman/evidence"
```

`app:down` stops only the servers `app:up` recorded, with their children. It undoes Next's rewrite of the generated `nextjs/next-env.d.ts` when that file was clean before the build and has not changed since.

## Report

Name the base URL, the `pageCount` line, the Playwright summary line from `evidence/e2e.log`, and any failed spec. Point at the evidence directory. For a rendering or count change, add the render-man-page report. A pull request's Proof section cites the head SHA (`docs/agents/pr-guards.md`).
