import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fetchRules, main, missingRequiredChecks, parseJobs, readWorkflows, workflowEvents } from './check-required-checks.mjs'

const requiredRule = (...contexts) => ({ type: 'required_status_checks', parameters: { required_status_checks: contexts.map((context) => ({ context })) } })
const rules = (...contexts) => [{ type: 'deletion' }, requiredRule(...contexts)]
const file = (name, text) => ({ file: name, text })
const workflow = `name: ci
on:
  pull_request:
  push:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: not-a-job
  lint:
    name: "Lint code" # shown in the checks list
    runs-on: ubuntu-latest
  test:
    name: unit
    steps:
      - run: echo
other:
  fake_job:
    name: nope
`
const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
const liveChecks = ['ci_contracts', 'dependency_review', 'e2e', 'ingestion', 'nextjs', 'performance_budgets']
const withOn = (on, jobs = 'jobs:\n  build:\n    runs-on: x\n') => `name: w\n${on}\n${jobs}`
const checks = (found) => found.map(({ check }) => check)

test('reads job ids and custom names directly under jobs only', () => {
  assert.deepEqual(parseJobs(workflow).jobs.map((job) => job.context), ['build', 'Lint code', 'unit'])
})

test('reads the top-level on: as a mapping, a list or a scalar', () => {
  for (const [on, events] of [
    ['on:\n  pull_request:\n  push:\n    branches: [main]', ['pull_request', 'push']],
    ['on:\n    pull_request:\n      branches: [main]\n    schedule:\n    - cron: "0 6 * * 1" # weekly', ['pull_request', 'schedule']],
    ['on: # triggers\n  workflow_dispatch:\n  # pull_request:', ['workflow_dispatch']],
    ['on:\n  - push\n  - pull_request # also here', ['push', 'pull_request']],
    ['on: [push, pull_request]', ['push', 'pull_request']],
    ['on: ["push", \'pull_request_target\'] # both', ['push', 'pull_request_target']],
    ['on: pull_request', ['pull_request']],
    ['"on":\n  push:', ['push']],
  ]) assert.deepEqual([...workflowEvents(withOn(on))], events, on)
})

test('does not understand a one-line mapping, an empty or odd on:, or a missing one', () => {
  for (const on of ['on: {pull_request: {}}', 'on: []', 'on:', 'on:\n  - {push: {}}', 'on:\n  - push\n  pull_request:', 'on: [push,\n  pull_request]', '']) {
    assert.equal(workflowEvents(withOn(on)), null, on)
  }
})

test('reports nothing when every required check has a job on pull requests, by id or custom name', () => {
  assert.deepEqual(missingRequiredChecks(rules('build', 'Lint code', 'unit'), [file('w.yml', workflow)]), [])
})

test('reports a required check with no job, including an id hidden by a custom name', () => {
  const found = missingRequiredChecks(rules('build', 'container_build', 'lint', 'nope'), [file('w.yml', workflow)])
  assert.deepEqual(checks(found), ['container_build', 'lint', 'nope'])
  assert.match(found[0].reason, /no job produces it/)
})

test('finds jobs across several workflow files', () => {
  assert.deepEqual(missingRequiredChecks(rules('build', 'other_job'), [file('a.yml', workflow), file('b.yml', withOn('on: pull_request', 'jobs:\n  other_job:\n    runs-on: x\n'))]), [])
})

test('ignores a job whose workflow does not run on pull requests', () => {
  const push = withOn('on:\n  push:\n    branches: [main]\n  schedule:\n    - cron: "0 6 * * 1"', 'jobs:\n  scorecards:\n    runs-on: x\n')
  const [found] = missingRequiredChecks(rules('scorecards'), [file('ci.yml', workflow), file('scorecards.yml', push)])
  assert.equal(found.check, 'scorecards')
  assert.match(found.reason, /"scorecards" is in scorecards\.yml, which does not run on pull requests/)
  assert.deepEqual(missingRequiredChecks(rules('scorecards'), [file('p.yml', push.replace('push:', 'pull_request_target:'))]), [])
})

test('fails closed for an unreadable on: only when it holds the check, and ignores it otherwise', () => {
  const odd = withOn('on: {pull_request: {}}', 'jobs:\n  build:\n    runs-on: x\n')
  const [found] = missingRequiredChecks(rules('build'), [file('odd.yml', odd)])
  assert.match(found.reason, /"build" is in odd\.yml, whose `on:` could not be read/)
  assert.deepEqual(missingRequiredChecks(rules('unit'), [file('odd.yml', odd), file('w.yml', workflow)]), [])
  assert.deepEqual(missingRequiredChecks(rules('build'), [file('odd.yml', odd), file('w.yml', workflow)]), [])
})

const matrixReason = 'a strategy: matrix, which appends " (<values>)" to the check name'
const matrixJobs = `jobs:
  matrix:
    strategy:
      matrix:
        os: [a, b]
  named:
    name: static
    strategy:
      matrix:
        os: [a, b]
  reuse:
    uses: ./.github/workflows/other.yml
  dyn:
    name: build \${{ matrix.os }}
  quoted:
    "name": quoted-name
  alias:
    name: &shared aliased
`

test('does not count a job with a matrix, a reusable workflow or an unreadable name as a producer', () => {
  assert.deepEqual(parseJobs(withOn('on: pull_request', matrixJobs)).jobs.map((job) => [job.id, job.context, job.unresolved]), [
    ['matrix', 'matrix', matrixReason],
    ['named', 'static', matrixReason],
    ['reuse', 'reuse', 'a reusable workflow (uses:)'],
    ['dyn', 'build ${{ matrix.os }}', 'a name built from an expression'],
    ['quoted', 'quoted', 'a name it cannot read'],
    ['alias', 'alias', 'a name it cannot read'],
  ])
  const found = missingRequiredChecks(rules('matrix (a)', 'reuse / inner', 'dyn', 'quoted', 'alias', 'static', 'static (a)', 'named / x', 'named'), [file('w.yml', withOn('on: pull_request', matrixJobs))])
  assert.deepEqual(checks(found), ['matrix (a)', 'reuse / inner', 'dyn', 'quoted', 'alias', 'static', 'static (a)', 'named / x', 'named'])
  assert.match(found[0].reason, /"matrix" in w\.yml has a strategy: matrix.*so its check names cannot be verified/)
})

test('a matrix job with a static name emits "<name> (<values>)", never "<name>"', () => {
  const jobs = 'jobs:\n  ci_contracts:\n    name: ci_contracts\n    strategy:\n      matrix:\n        shard: [1, 2]\n    runs-on: x\n'
  const [found] = missingRequiredChecks(rules('ci_contracts'), [file('w.yml', withOn('on: pull_request', jobs))])
  assert.match(found.reason, /"ci_contracts" in w\.yml has a strategy: matrix/)
})

test('a required check whose job gains a strategy: fails with the unresolved reason', () => {
  const withStrategy = ci.replace(/^ {2}nextjs:\n/m, '  nextjs:\n    strategy:\n      matrix:\n        shard: [1, 2]\n')
  assert.notEqual(withStrategy, ci)
  const found = missingRequiredChecks(rules(...liveChecks), [file('ci.yml', withStrategy)])
  assert.deepEqual(checks(found), ['nextjs'])
  assert.match(found[0].reason, /"nextjs" in ci\.yml has a strategy: matrix/)
})

test('an indent-2 line that is not a job header ends the current job', () => {
  const anchored = `${ci.trimEnd()}\n  smoke: &smoke_tpl\n    name: Smoke test\n    uses: ./.github/workflows/x.yml\n    strategy:\n      matrix: {}\n`
  assert.deepEqual(missingRequiredChecks(rules(...liveChecks), [file('ci.yml', anchored)]), [])
  const parsed = parseJobs(anchored)
  assert.equal(parsed.unreadable, true)
  assert.deepEqual(parsed.jobs.find((job) => job.id === 'e2e'), { id: 'e2e', context: 'e2e', unresolved: '' })
  const [found] = missingRequiredChecks(rules('Smoke test'), [file('ci.yml', anchored)])
  assert.match(found.reason, /no job produces it; these workflow files could not be fully read and might hold it: ci\.yml/)
})

test('a workflow with no readable jobs is ignored unless a required check has no other producer', () => {
  const unreadable = [
    file('four.yml', 'on: pull_request\njobs:\n    build:\n        runs-on: x\n'),
    file('empty.yml', 'on: pull_request\njobs: {}\n'),
    file('anchors.yml', 'on: pull_request\njobs:\n  one: &one\n    runs-on: x\n'),
  ]
  assert.deepEqual(missingRequiredChecks(rules('build'), [file('w.yml', workflow), ...unreadable]), [])
  const [found] = missingRequiredChecks(rules('ghost'), [file('w.yml', workflow), ...unreadable])
  assert.match(found.reason, /no job produces it; these workflow files could not be fully read and might hold it: four\.yml, empty\.yml, anchors\.yml/)
})

test('an unquoted name keeps a # that has no whitespace before it', () => {
  const jobs = 'jobs:\n  c:\n    name: Build C# # shown\n  d:\n    name: Plain#2\n  e:\n    name: "Quoted # kept" # gone\n'
  assert.deepEqual(parseJobs(withOn('on: pull_request', jobs)).jobs.map((job) => job.context), ['Build C#', 'Plain#2', 'Quoted # kept'])
})

test('fails closed on a malformed payload or an empty required list', () => {
  for (const bad of [null, {}, 'x', [{ type: 'required_status_checks' }], [requiredRule()], [{ type: 'required_status_checks', parameters: { required_status_checks: [{}] } }], [{ type: 'required_status_checks', parameters: { required_status_checks: 'build' } }]]) {
    assert.throws(() => missingRequiredChecks(bad, [file('w.yml', workflow)]), /Rules payload|no readable contexts/)
  }
})

test('fails closed when the ruleset returns no required status checks', () => {
  for (const empty of [[], [{ type: 'deletion' }, { type: 'non_fast_forward' }]]) {
    assert.throws(() => missingRequiredChecks(empty, [file('w.yml', workflow)]), /ruleset protecting main returned no required status checks.*unexpected/)
  }
})

test('the six checks main requires all resolve to ci.yml and need it to run on pull requests', () => {
  const workflows = readWorkflows()
  assert.ok(workflows.length >= 11)
  assert.deepEqual(missingRequiredChecks(rules(...liveChecks), workflows), [])
  const extras = [file('four.yml', 'on: pull_request\njobs:\n    build:\n        runs-on: x\n'), file('empty.yml', 'on: push\njobs: {}\n'), file('anchored.yml', 'on: pull_request\njobs:\n  one: &one\n    name: e2e\n')]
  assert.deepEqual(missingRequiredChecks(rules(...liveChecks), [...workflows, ...extras]), [])
  assert.deepEqual(checks(missingRequiredChecks(rules(...liveChecks), workflows.filter((entry) => entry.file !== 'ci.yml'))), liveChecks)
})

test('renaming the e2e job in ci.yml is reported', () => {
  const renamed = ci.replace(/^ {2}e2e:$/m, '  end_to_end:')
  assert.notEqual(renamed, ci)
  assert.deepEqual(checks(missingRequiredChecks(rules(...liveChecks), [file('ci.yml', renamed)])), ['e2e'])
})

test('dropping the pull_request trigger from ci.yml fails every required check', () => {
  const dropped = ci.replace(/^ {2}pull_request:\n/m, '')
  assert.notEqual(dropped, ci)
  const found = missingRequiredChecks(rules(...liveChecks), [file('ci.yml', dropped)])
  assert.deepEqual(checks(found), liveChecks)
  assert.ok(found.every(({ reason }) => /does not run on pull requests/.test(reason)))
})

const guardWorkflow = readFileSync(new URL('../.github/workflows/required-checks.yml', import.meta.url), 'utf8')

test('the guard runs from its own pull request workflow, not from ci.yml', () => {
  assert.match(guardWorkflow, /^ {6}- name: Check required status checks have jobs\n {8}env:\n {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}\n {8}run: node scripts\/check-required-checks\.mjs$/m)
  assert.ok(workflowEvents(guardWorkflow).has('pull_request'))
  assert.ok(workflowEvents(guardWorkflow).has('push'))
  assert.doesNotMatch(ci, /check-required-checks/)
})

test('the guard workflow adds no job that collides with a required check', () => {
  const jobs = parseJobs(guardWorkflow)
  assert.equal(jobs.unreadable, false)
  assert.deepEqual(jobs.jobs.map((job) => [job.id, job.context, job.unresolved]), [['required_checks', 'required_checks', '']])
  assert.ok(readWorkflows().some((entry) => entry.file === 'required-checks.yml'))
  assert.ok(!liveChecks.includes('required_checks'))
})

test('with ci.yml off pull requests the guard workflow still runs and reports all six checks', () => {
  const dropped = ci.replace(/^ {2}pull_request:\n/m, '')
  assert.notEqual(dropped, ci)
  const workflows = [file('ci.yml', dropped), file('required-checks.yml', guardWorkflow)]
  assert.ok(workflowEvents(workflows[1].text).has('pull_request'))
  assert.deepEqual(checks(missingRequiredChecks(rules(...liveChecks), workflows)), liveChecks)
  // Deleting ci_contracts, the job that used to host the guard, is reported the same way.
  const noContracts = ci.replace(/^ {2}ci_contracts:\n {4}name: ci_contracts\n/m, '  ci_contracts_gone:\n    name: ci_contracts_gone\n')
  assert.notEqual(noContracts, ci)
  assert.deepEqual(checks(missingRequiredChecks(rules(...liveChecks), [file('ci.yml', noContracts), workflows[1]])), ['ci_contracts'])
})

const response = (status, body) => ({ status, json: async () => (typeof body === 'string' ? JSON.parse(body) : body) })
const recorder = (...steps) => {
  const calls = []
  const sleeps = []
  const fetchFn = async (url, options) => {
    calls.push({ url, options })
    const step = steps[Math.min(calls.length, steps.length) - 1]
    if (step instanceof Error) throw step
    return step
  }
  return { calls, sleeps, fetchFn, sleep: async (ms) => { sleeps.push(ms) } }
}
const url = 'https://api.example.test/repos/o/r/rules/branches/main?per_page=100'
const payload = rules('build')

test('fetchRules returns a 200 payload and sends no Authorization header without a token', async () => {
  const run = recorder(response(200, payload))
  assert.deepEqual(await fetchRules(url, undefined, run), payload)
  assert.equal(run.calls.length, 1)
  assert.deepEqual(Object.keys(run.calls[0].options.headers), ['Accept'])
})

test('fetchRules sends the token as a bearer header and passes redirect: error and a timeout signal', async () => {
  const run = recorder(response(200, payload))
  await fetchRules(url, 'tok-secret', run)
  assert.equal(run.calls[0].options.headers.Authorization, 'Bearer tok-secret')
  assert.equal(run.calls[0].options.redirect, 'error')
  assert.ok(run.calls[0].options.signal instanceof AbortSignal)
})

test('fetchRules fails with the status after three non-200 attempts and backs off between them', async () => {
  const run = recorder(response(503, []))
  await assert.rejects(fetchRules(url, 'tok-secret', run), (error) => /after 3 attempts \(HTTP 503\)/.test(error.message) && !error.message.includes('tok-secret'))
  assert.equal(run.calls.length, 3)
  assert.deepEqual(run.sleeps, [1000, 2000])
})

test('fetchRules does not fail open on a non-200 whose body is an empty list', async () => {
  await assert.rejects(fetchRules(url, undefined, recorder(response(404, []))), /HTTP 404/)
})

test('fetchRules retries a non-200 and succeeds on a later 200', async () => {
  const run = recorder(response(502, []), response(200, payload))
  assert.deepEqual(await fetchRules(url, undefined, run), payload)
  assert.equal(run.calls.length, 2)
  assert.deepEqual(run.sleeps, [1000])
})

test('fetchRules fails on a thrown network error without echoing its message', async () => {
  const boom = Object.assign(new Error('connect failed with Bearer tok-secret'), { name: 'TypeError' })
  const run = recorder(boom)
  await assert.rejects(fetchRules(url, 'tok-secret', run), (error) => /\(TypeError\)/.test(error.message) && !error.message.includes('tok-secret'))
  assert.equal(run.calls.length, 3)
})

test('fetchRules fails on invalid JSON and on a non-array payload', async () => {
  await assert.rejects(fetchRules(url, undefined, recorder(response(200, '{oops'))), /after 3 attempts \(SyntaxError\)/)
  for (const body of [{}, null, '"text"']) {
    await assert.rejects(fetchRules(url, undefined, recorder(response(200, body))), /the payload is not an array/)
  }
})

test('main passes when the live-shaped rules are all produced and builds the branch rules URL', async () => {
  const run = recorder(response(200, rules(...liveChecks)))
  const logs = []
  await main({ env: { GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'https://api.example.test' }, workflows: readWorkflows(), log: (line) => logs.push(line), ...run })
  assert.equal(run.calls[0].url, url)
  assert.equal(logs.length, 1)
})

test('main fails closed on an unset repository, a failed read, an empty ruleset and a missing job', async () => {
  const base = { env: { GITHUB_REPOSITORY: 'o/r' }, workflows: [file('ci.yml', ci)], log() {} }
  await assert.rejects(main({ ...base, env: {} }), /GITHUB_REPOSITORY is not set/)
  await assert.rejects(main({ ...base, ...recorder(response(500, [])) }), /HTTP 500/)
  await assert.rejects(main({ ...base, ...recorder(response(200, [])) }), /returned no required status checks/)
  await assert.rejects(main({ ...base, ...recorder(response(200, rules('ci_contracts', 'container_build'))) }), /container_build \(no job produces it\)/)
})
