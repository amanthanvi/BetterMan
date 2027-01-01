# Pull request guards

`.github/workflows/pr-diff-guards.yml`, `.github/workflows/pr-proof.yml` and
`.github/workflows/required-checks.yml` check every pull request. The first
two listen for `edited`: correcting the Proof or Budget section reruns the
relevant body checks without another commit.

## Whitespace

`scripts/check-pr-whitespace.sh <base-sha> [head-sha]` runs `git diff --check`
on the three-dot diff from the merge base of those commits. That is the pull
request change set. It fails on trailing whitespace, a new blank line at end
of file, and conflict markers. A Markdown hard line break is two trailing
spaces, so `git diff --check` flags those too.

```bash
bash scripts/check-pr-whitespace.sh origin/main HEAD
```

The workflow passes `github.event.pull_request.base.sha` and
`github.event.pull_request.head.sha`. The head SHA is the branch tip, not the
merge commit GitHub checks out for the job.

## Test-runner config mixed with application code

`scripts/check-mixed-test-config.mjs` fails when one diff touches both of these:

- Test-runner config: `vitest.config.*`, `vitest.workspace.*`, `playwright.config.*`, `jest.config.*`, `jest.setup.*`, `karma.conf.*`, `cypress.config.*`, `pytest.ini`, `tox.ini`, `.mocharc.*`, `conftest.py`, a changed `[tool.pytest*]` or `[tool.coverage*]` section in `pyproject.toml` (the rest of that file, including a dependency bump, is not test-runner config), a changed test script in `package.json` (`test`, `e2e`, `ops:test`, `*:test`, `*:e2e`, or `test:*`, including extra colons such as `test:unit:watch` and `next:unit:test`, and its `pre` or `post` lifecycle hook such as `pretest`, `posttest`, or `pretest:watch`; `next:lint` and `prebuild` are not one), or a changed line in `.github/workflows/ci.yml` that invokes `vitest`, `playwright`, `pytest`, `jest`, or `pnpm convex:test`, `pnpm next:test`, `pnpm next:e2e`, `pnpm ingest:test`, `pnpm ops:test`, `pnpm -C nextjs e2e`, or `pnpm -C nextjs test`.
- Application code: `convex/` outside `*.test.ts` and `*.spec.ts`, `ingestion/ingestion/`, or `nextjs/` outside `e2e/`, `*.test.*`, `*.spec.*`, and markdown. A `nextjs/README.md` edit is documentation. `package.json` and `pyproject.toml` are manifests, including `nextjs/package.json`, so they are not application code.

The extracted Playwright setup also counts as test-runner config:
`.github/actions/setup-playwright/action.yml`, `scripts/prefetch-playwright-ci.sh`,
and `scripts/install-playwright-ci.sh`. Additions, deletions, and renames count.
An action pin-only update in the composite action stays allowed when it keeps
the same action names and changes only their refs and version comments. Changes
to inputs, commands, or the actions being called count as setup changes.

A harness-only change, a test-only change, and an action pin bump in `ci.yml` stay allowed. Docs are not application code.

`pyproject.toml` and `package.json` are compared from the merge base of the base and head commits, the same commit as `git diff base...head`, not from the base ref alone.

Not detected: a top-level TOML dotted key (`tool.pytest.ini_options` or `tool.coverage.run` under `[tool]` or at the root), and a helper script that a test script calls. `"test": "node scripts/run-tests.mjs"` does not make `scripts/run-tests.mjs` test-runner config. Only a changed script whose name is `test`, `e2e`, `ops:test`, `*:test`, `*:e2e`, or `test:*`, or its `pre`/`post` hook, counts.

The label `test-config-change` skips this failure. Apply it only when the mix is intentional, and say why in the pull request body. The label has to exist on the repository before GitHub will accept it.

Labels are passed as `PR_LABELS_JSON` (`toJSON` of the label names) so a label cannot be split on a comma.

## Performance budget changes

`scripts/check-perf-budget-changes.mjs --base <sha> [--head <sha>]` checks the
three-dot PR diff and reads old values from its merge base. Committing a newly
recorded baseline does not approve it: every edit to `perf-budgets.json`,
including its initial addition, metadata changes, formatting, or tighter limits,
requires explicit acknowledgement. Diagnostics identify baseline increases,
relative or absolute tolerance increases, cap increases or removal, hard metrics
becoming report-only, `combine: "max"` changing to a sum when that widens the
limit, removed metrics, and invalid or removed metric fields.

These measurement and enforcement changes require the same acknowledgement:

- Any added, edited, deleted, or renamed `scripts/perf-*` path or
  `scripts/check-perf-budgets.mjs`. A rename out of a protected path still counts.
- A change to the root `package.json` script `perf:check`, including removal.
  Unrelated manifest edits do not count.
- A changed line mentioning `perf:check` in `.github/workflows/ci.yml`, including
  removal of its invocation, or any change to the `performance_budgets` job
  (including conditions and `continue-on-error`). Changes in other jobs do not count.
- Changes to the guard itself, its test, or `.github/workflows/pr-diff-guards.yml`,
  which could otherwise remove the gate.

The PR must have both the exact label `perf-budget-change` and an exact,
case-sensitive `## Budget` heading in its body. In that section, explain the
cost being accepted and why it is justified. The automated minimum is eight
words and 40 letters, without TODO, TBD, or FIXME placeholders. Empty sections,
HTML comments, fenced examples, and text in another section do not qualify.
Reviewers assess the explanation's substance; a length check cannot establish
that the trade-off is justified.

```markdown
## Budget

The larger fixture covers realistic manuals and accepts extra bytes to preserve representative coverage.
```

`PR_LABELS_JSON` carries the JSON array of label names and `PR_BODY` carries the
body through structured workflow environment values, without shell interpolation.
Label and body edits rerun `diff_guards`. The ordinary performance measurement
check still runs; this guard makes changes to its rules explicit.

## Proof section

`scripts/check-proof-sha.mjs` reads the pull request body from the `PR_BODY` environment variable. That avoids interpolating the body into the shell. The check fails unless all of the following are true:

- The author is not `dependabot[bot]`. That login is skipped even when the body has no Proof section. Other dependency updates are not skipped.
- A markdown ATX heading at any level has the text `Proof` and nothing else. Case does not matter. Up to three leading spaces are allowed before the hashes. `## Proof of work` does not count.
- That section contains the full 40-character head SHA. The match is case-insensitive and the digest must be its own token, so a 7-character prefix or the same digits inside a longer hex string do not count. A SHA on a nested heading line counts. Lines inside a fenced code block are not headings, so a shell comment does not end the section.
- The SHA sits in the Proof section. A copy in another section does not count. Nested headings stay inside the section until the next heading of the same or higher level outside a fence.

The SHA is `github.event.pull_request.head.sha`. After another commit, update the body. The Proof workflow runs on `edited`, so that update does not need a commit. The squash commit on `main` is a different SHA and is not what this check compares.

```markdown
## Proof

0123456789abcdef0123456789abcdef01234567
```

## Required checks without a job

`scripts/check-required-checks.mjs` reads the rules that apply to `main`
(`GET /repos/{repo}/rules/branches/main`) and fails when a required status
check name is not produced by a job that runs on pull requests.

It does not prevent anything. The ruleset on `main` has no bypass actors, so a
pull request that deletes or renames a required job cannot merge anyway:
GitHub shows the check as expected and waits for a run that never comes. The
guard turns that silent wait into a failed check that names the missing check
and says why; update the `fleet-merge-gate` ruleset first, then merge.

A job counts only if it is in a `.github/workflows/*.yml` or `*.yaml` file whose
top-level `on:` has a `pull_request` or `pull_request_target` trigger (mapping,
list or scalar form). A job's check name is its `name:` if set, else its id.
Dropping `pull_request:` from `ci.yml` is reported the same way.

It runs from its own workflow, `.github/workflows/required-checks.yml`, on
pull requests and pushes to `main`, so it still runs when a pull request
breaks `ci.yml`: removes its `pull_request:` trigger or deletes a job there,
including `ci_contracts`. The job, `required_checks`, is not itself a required
check, so an outage of the rules API shows red but does not block merging. Not
covered: a pull request that deletes or disables the guard's own workflow.

The check fails closed. A `200` response with no rules, or with no
`required_status_checks` rule, fails with a message that the ruleset returned
no required checks: the ruleset may be disabled, in evaluate mode, or no longer
target `main`. A redirect fails, as does a network error, timeout (10 s),
non-200 status, invalid JSON or non-array payload, each after three attempts.

The read needs no extra permission: the repository is public, so the endpoint
answers without authentication. The workflow grants only `contents: read`, for
checkout, and the step sends the job's `GITHUB_TOKEN` only to avoid the shared
unauthenticated rate limit. A fork pull request's
read-only token is enough. The token is never put in an error message.

The workflow reader is a narrow line parser, not YAML (2-space indentation, no
parser dependency). Documented limits. `ci.yml` has one of these today, a
job-level `if:`, and none of the others. On `dependency_review` it skips pushes
and not pull requests. On `nextjs`, `performance_budgets`, `e2e` and `ingestion`
it skips a pull request that cannot affect the job (see below):

- Filters are not evaluated: `paths:`, `branches:`, `branches-ignore:` and
  `types:` under `pull_request:`, and a job-level `if:`. A required job behind
  one of them still counts, although a pull request that a filter under
  `pull_request:` skips would wait for the check forever. GitHub reports a job
  skipped by a job-level `if:` as passed, so that one does not block.
- A job with `strategy:` (GitHub names its checks `<name> (<matrix values>)`,
  even when `name:` is set), a job with `uses:` (a reusable workflow), and a
  name built from `${{ }}` or written as a quoted key, block scalar or alias are
  not resolved. Such a job never counts as a producer, so a required check that
  only it could produce fails and says why.
- A job id written with an anchor or another unreadable form is not seen, and
  the lines under it belong to no job.
- A line at indent 0 or 2 inside a multi-line quoted string or flow collection
  of a job ends that job early, so a later `name:`, `strategy:` or `uses:` on
  it is not read.
- A workflow whose `on:` cannot be read (a one-line mapping, a multi-line flow
  list) is ignored unless it holds a job that matches a required check with no
  other producer, which then fails. A workflow whose jobs cannot be read (4-space indentation,
  `jobs: {}`, an unreadable job id) is ignored unless a required check has no
  other producer; that check's failure then lists the files that could not be
  read.

Run it locally with
`GITHUB_REPOSITORY=amanthanvi/BetterMan node scripts/check-required-checks.mjs`.

## Jobs a pull request skips

The `scope` job in `ci.yml` runs the base branch's copy of `scripts/ci-scope.mjs`, so
a pull request cannot loosen its own rules. The script reads the files the pull
request changes and sets two outputs:

| Output | "false" when | Skips |
| --- | --- | --- |
| `web` | Only documentation, `ingestion/` files no web test reads, workflows other than `ci.yml`, or `.github/dependabot.yml` changed | `nextjs`, `performance_budgets`, `e2e` |
| `ingestion` | Only documentation changed | `ingestion` |

Only an explicit "false" skips. A path the script does not know, a git error, a
failed `scope` job, or a base branch other than `main` runs everything: retargeting
a pull request to `main` does not start a new run. The script reads the base from the
event, because `GITHUB_BASE_REF` says `main` for every pull request in a GitHub stack. `ci_contracts` and
`dependency_review` run on every pull request. If you cancel a run by hand while
`scope` is running, GitHub reports the skipped jobs as passed, so re-run it before
merging.

On a push to `main`, path rules do not apply. Instead `scripts/ci-tested.mjs` skips
a job that already passed in the merged pull request on exactly the same files: the
pull request's head has the new commit's git tree, already contained the previous
`main`, never changed its base branch, and no other pull request used its branch or
commit. A job the pull request skipped runs on `main`. So does everything after a
direct push, a merge from a fork, an API error, or a change in `.github/` or
`scripts/ci-*`, `e2e` when `pnpm-lock.yaml` changed, and `ingestion` when
`ingestion/uv.lock` changed. "Re-run all jobs" on
the `main` run runs every job.

Web tests read `ingestion/tests/fixtures/` and `ingestion/data/`, so changes there run
the web jobs too. `scripts/ci-scope.test.mjs` fails when web code starts
reading another path on these lists.
