import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { REUSABLE, testedJobs } from './ci-tested.mjs'

const id = (digit) => String(digit).repeat(40)
const [sha, head, parent, tree] = [id(1), id(2), id(3), id(4)]
const repo = 'o/r'
const job = (name, conclusion = 'success', extra = {}) => ({ name, conclusion, head_sha: head, ...extra })
const scenario = (change = () => {}) => {
  const world = {
    input: { event: 'push', ref: 'refs/heads/main', repo, sha, tree, parents: [parent], changed: ['nextjs/a.ts'] },
    events: [{ event: 'review_requested' }, { event: 'merged' }],
    pulls: [{ number: 7, merged_at: 'now', merge_commit_sha: sha, base: { ref: 'main' }, head: { sha: head, ref: 'topic', repo: { full_name: repo } } }],
    fromBranch: [{ number: 7 }],
    commit: { sha: head, tree: { sha: tree } },
    compare: { behind_by: 0, merge_base_commit: { sha: parent } },
    runs: [{ id: 50, run_number: 5, head_sha: head, event: 'pull_request', status: 'completed', conclusion: 'success', head_branch: 'topic', head_repository: { full_name: repo } }],
    jobs: { 50: [...REUSABLE.map((name) => job(name)), job('ci_contracts'), job('scope')] },
  }
  change(world)
  const get = async (path) => {
    if (path === `/repos/${repo}/commits/${sha}/pulls`) return world.pulls
    if (path === `/repos/${repo}/pulls?state=all&per_page=100&head=o%3Atopic`) return world.fromBranch
    if (path === `/repos/${repo}/issues/7/events?per_page=100`) return world.events
    if (path === `/repos/${repo}/git/commits/${head}`) return world.commit
    if (path === `/repos/${repo}/compare/${parent}...${head}`) return world.compare
    if (path.startsWith(`/repos/${repo}/actions/workflows/ci.yml/runs?`)) return { workflow_runs: world.runs, total_count: world.runTotal ?? world.runs.length }
    const run = /\/actions\/runs\/(\d+)\/jobs/.exec(path)
    if (run) return { jobs: world.jobs[run[1]], total_count: world.total ?? world.jobs[run[1]].length }
    throw new Error(`unexpected request ${path}`)
  }
  return testedJobs({ ...world.input, get }).then((result) => result.jobs)
}

test('lists the jobs that passed on identical files', async () => assert.deepEqual(await scenario(), REUSABLE))
test('a job that was skipped, failed, missing or duplicated in the pull request runs on main', async () => {
  for (const change of [
    (jobs) => { jobs[3] = job('e2e', 'skipped') }, (jobs) => { jobs[3] = job('e2e', 'failure') }, (jobs) => { jobs[3] = job('e2e', null) },
    (jobs) => { jobs.splice(3, 1) }, (jobs) => { jobs.push(job('e2e', 'failure')) }, (jobs) => { jobs[3] = job('e2e', 'success', { head_sha: id(9) }) },
  ]) assert.deepEqual(await scenario((w) => change(w.jobs[50])), ['nextjs', 'ingestion', 'performance_budgets'])
})
test('uses the newest run, never an older green one', async () => {
  const newer = { id: 60, run_number: 6, head_sha: head, event: 'pull_request', status: 'completed', conclusion: 'failure', head_branch: 'topic', head_repository: { full_name: repo } }
  assert.deepEqual(await scenario((w) => { w.runs.push(newer); w.jobs[60] = [job('nextjs')] }), ['nextjs'])
  assert.deepEqual(await scenario((w) => { w.runs.push({ ...newer, conclusion: 'cancelled' }); w.jobs[60] = [job('nextjs'), job('e2e', 'cancelled')] }), ['nextjs'])
  assert.deepEqual(await scenario((w) => { w.runs.push({ ...newer, status: 'in_progress' }) }), [])
  // Runs of a fork or of another event say nothing about this pull request.
  for (const other of [{ head_repository: { full_name: 'x/r' } }, { head_repository: null }, { event: 'push' }]) {
    assert.deepEqual(await scenario((w) => { w.runs = [{ ...w.runs[0], ...other }] }), [])
    assert.deepEqual(await scenario((w) => { w.runs.push({ ...newer, ...other }); w.jobs[60] = [] }), REUSABLE)
  }
})
test('a job runs when main has to save its new cache', async () => {
  assert.deepEqual(await scenario((w) => { w.input.changed.push('ingestion/uv.lock') }), ['nextjs', 'performance_budgets', 'e2e'])
  assert.deepEqual(await scenario((w) => { w.input.changed.push('pnpm-lock.yaml') }), ['nextjs', 'ingestion', 'performance_budgets'])
})
for (const [name, change] of Object.entries({
  'a pull request event': (w) => { w.input.event = 'pull_request' },
  'another branch': (w) => { w.input.ref = 'refs/heads/topic' },
  'a merge commit': (w) => { w.input.parents = [parent, head] },
  'a direct push': (w) => { w.pulls = [] },
  'a pull request that only contains the commit': (w) => { w.pulls[0].merge_commit_sha = id(8) },
  'an unmerged pull request': (w) => { w.pulls[0].merged_at = null },
  'two pull requests': (w) => { w.pulls.push(structuredClone(w.pulls[0])) },
  'another base branch': (w) => { w.pulls[0].base.ref = 'release' },
  'a fork': (w) => { w.pulls[0].head.repo.full_name = 'x/r' },
  'a deleted fork': (w) => { w.pulls[0].head.repo = null },
  // The second pull request's green run against another base must not count.
  'a change to ci.yml': (w) => { w.input.changed.push('.github/workflows/ci.yml') },
  'a change to a shared action': (w) => { w.input.changed.push('.github/actions/setup-playwright/action.yml') },
  'a change to these rules': (w) => { w.input.changed.push('scripts/ci-tested.mjs') },
  'a second pull request from the same branch': (w) => { w.fromBranch.push({ number: 8 }) },
  'an answer about another pull request': (w) => { w.fromBranch = [{ number: 8 }] },
  'another branch at the same commit': (w) => { w.runs.push({ ...w.runs[0], id: 61, run_number: 9, head_branch: 'copy' }) },
  'a truncated run list': (w) => { w.runTotal = 150 },
  'a changed base branch': (w) => { w.events.push({ event: 'base_ref_changed' }) },
  'an automatically changed base branch': (w) => { w.events.push({ event: 'automatic_base_change_succeeded' }) },
  'a long event list': (w) => { w.events = Array.from({ length: 100 }, () => ({ event: 'mentioned' })) },
  'an answer about another commit': (w) => { w.commit.sha = id(9) },
  'different files': (w) => { w.commit.tree.sha = id(5) },
  'a branch behind main': (w) => { w.compare.behind_by = 1 },
  'another merge base': (w) => { w.compare.merge_base_commit.sha = id(6) },
  'no ci run': (w) => { w.runs = [] },
  'an unfinished run': (w) => { w.runs[0].status = 'in_progress' },
  'a run of another commit': (w) => { w.runs[0].head_sha = id(7) },
  'a truncated job list': (w) => { w.total = 200 },
})) test(`lists nothing for ${name}`, async () => assert.deepEqual(await scenario(change), []))

test('ci.yml: only the reusable jobs can be skipped, and a missing answer skips none', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  for (const [, body] of workflow.matchAll(/^ {2}(\w+:\n(?: {4}.*\n|\s*\n)+)/gm)) {
    const name = body.split(':')[0]
    const reuse = body.includes(`!contains(fromJSON(needs.scope.outputs.tested || '[]'), '${name}')`)
    assert.equal(reuse, REUSABLE.includes(name), name)
  }
  // A re-run must not replace a failure on main with a skip.
  assert.match(workflow, /- id: tested\n {8}if: \$\{\{ github\.event_name == 'push' && github\.run_attempt == 1 \}\}/)
})
