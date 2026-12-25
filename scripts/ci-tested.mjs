#!/usr/bin/env node
// List the ci.yml jobs that already passed, in the merged pull request, on exactly the files
// now on main. Writes `tested`, a JSON array of job names, to $GITHUB_OUTPUT.
//
// `main` requires branches to be up to date, so a squash merge usually puts a commit on main
// whose git tree is the pull request's. A job is listed only when all of this holds:
//   - this is a push to main, and one merged pull request produced this commit
//   - the pull request came from this repository, not a fork
//   - its head commit and this commit have the same tree hash, so every file is identical
//   - it targeted main all along, and its head already contained the commit main was on before,
//     so the merge commit its CI checked out had that tree too
//   - the newest ci.yml run for that head is this repository's and finished, and the job itself
//     ended in "success" there (a job it skipped, through scripts/ci-scope.mjs for one, runs here)
//   - the pull request changed nothing in .github/ and none of these scripts, so its own CI rules did
//     not decide what its jobs checked
//   - no other pull request used that branch or commit: a run names its head, not its pull request,
//     and one into another branch tested other files
//   - the job's lockfile and setup did not change: only a run on main saves a cache that every later
//     pull request can restore
// Anything else, including any API error, lists nothing and every job runs.

import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const SHA = /^[0-9a-f]{40}$/
// Only these may be skipped. ci_contracts always runs: it checks live repository state.
export const REUSABLE = ['nextjs', 'ingestion', 'performance_budgets', 'e2e']

const SAVES_CACHE = { e2e: /^pnpm-lock\.yaml$/, ingestion: /^ingestion\/uv\.lock$/ }

// `changed` lists the files this commit changes on main.
export async function testedJobs({ event, ref, repo, sha, tree, parents, changed, get }) {
  const none = (reason) => ({ jobs: [], reason })
  if (event !== 'push' || ref !== 'refs/heads/main') return none('not a push to main')
  if (![sha, tree].every((id) => SHA.test(id)) || parents.length !== 1 || !SHA.test(parents[0])) return none('not a squash commit')

  const rules = changed.find((file) => /^(\.github\/|scripts\/ci-)/.test(file))
  if (rules) return none(`${rules} changed`)

  const merged = (await get(`/repos/${repo}/commits/${sha}/pulls`))
    .filter((pull) => pull.merged_at && pull.merge_commit_sha === sha && pull.base?.ref === 'main')
  if (merged.length !== 1) return none(`${merged.length} merged pull requests produced this commit`)
  const { number, head } = merged[0]
  if (head?.repo?.full_name !== repo || !SHA.test(head.sha)) return none(`#${number} came from a fork`)

  const others = await get(`/repos/${repo}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${repo.split('/')[0]}:${head.ref}`)}`)
  if (others.length !== 1 || others[0].number !== number) return none(`#${number} is not the only pull request from its branch`)
  // A run against another base tested other files, and GitHub does not say which base a run had.
  const events = await get(`/repos/${repo}/issues/${number}/events?per_page=100`)
  if (events.length >= 100) return none(`#${number} has more events than one page`)
  if (events.some(({ event: name }) => /base/.test(name))) return none(`#${number} changed its base branch`)

  const commit = await get(`/repos/${repo}/git/commits/${head.sha}`)
  if (commit.sha !== head.sha || commit.tree?.sha !== tree) return none(`#${number} was merged with different files`)
  const { behind_by: behind, merge_base_commit: base } = await get(`/repos/${repo}/compare/${parents[0]}...${head.sha}`)
  if (behind !== 0 || base?.sha !== parents[0]) return none(`#${number} was not up to date with main`)

  const { workflow_runs: runs, total_count: total } = await get(`/repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head.sha}&per_page=100`)
  if (total > runs.length || runs.some((item) => item.head_branch !== head.ref)) return none(`other branches ran ci on #${number}'s commit`)
  const [run] = runs
    .filter((item) => item.head_sha === head.sha && item.event === 'pull_request' && item.head_repository?.full_name === repo)
    .sort((a, b) => b.run_number - a.run_number)
  // Never fall back to an older run: the newest one may have found a failure.
  if (run?.status !== 'completed') return none(`#${number} has no finished ci run`)
  const { jobs, total_count: jobCount } = await get(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`)
  if (jobCount !== jobs.length) return none(`run ${run.id} has more jobs than one page`)
  const passed = REUSABLE.filter((name) => {
    if (changed.some((file) => SAVES_CACHE[name]?.test(file))) return false
    const named = jobs.filter((job) => job.name === name)
    return named.length === 1 && named[0].head_sha === head.sha && named[0].conclusion === 'success'
  })
  return { jobs: passed, reason: `#${number} tested the same files in run ${run.id}` }
}

async function main() {
  const env = process.env
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const get = async (path) => {
    const response = await fetch(`${env.GITHUB_API_URL ?? 'https://api.github.com'}${path}`, {
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(10_000), redirect: 'error',
    })
    if (!response.ok) throw new Error(`GitHub API answered ${response.status}`)
    return response.json()
  }
  let result
  try {
    const [sha, ...parents] = git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ')
    result = await testedJobs({
      event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, repo: env.GITHUB_REPOSITORY, sha, parents, tree: git('rev-parse', 'HEAD^{tree}'),
      changed: git('diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD').split('\0').filter(Boolean), get,
    })
  } catch (error) {
    result = { jobs: [], reason: `could not check: ${String(error.message).split('\n')[0]}` }
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `tested=${JSON.stringify(result.jobs)}\n`)
  console.log(JSON.stringify(result))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
