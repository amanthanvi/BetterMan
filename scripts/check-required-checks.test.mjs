import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { jobContexts, missingRequiredChecks } from './check-required-checks.mjs'

const rules = (...contexts) => [
  { type: 'deletion' },
  { type: 'required_status_checks', parameters: { required_status_checks: contexts.map((context) => ({ context })) } },
]
const workflow = `name: ci
on:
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

test('reads job ids and custom names directly under jobs only', () => {
  assert.deepEqual(jobContexts(workflow), ['build', 'Lint code', 'unit'])
})

test('reports nothing when every required check has a job, by id or custom name', () => {
  assert.deepEqual(missingRequiredChecks(rules('build', 'Lint code', 'unit'), [workflow]), [])
})

test('reports a required check with no job, including an id hidden by a custom name', () => {
  assert.deepEqual(missingRequiredChecks(rules('build', 'container_build', 'lint', 'nope'), [workflow]), ['container_build', 'lint', 'nope'])
})

test('finds jobs across several workflow files', () => {
  assert.deepEqual(missingRequiredChecks(rules('build', 'other_job'), [workflow, 'jobs:\n  other_job:\n    runs-on: x\n']), [])
})

test('reports nothing when no rule requires status checks', () => {
  assert.deepEqual(missingRequiredChecks([{ type: 'deletion' }, { type: 'non_fast_forward' }], [workflow]), [])
})

test('fails closed on a malformed payload or workflow', () => {
  for (const bad of [null, {}, 'x', [{ type: 'required_status_checks' }], [{ type: 'required_status_checks', parameters: { required_status_checks: [{}] } }], [{ type: 'required_status_checks', parameters: { required_status_checks: 'build' } }]]) {
    assert.throws(() => missingRequiredChecks(bad, [workflow]), /Rules payload|no readable contexts/)
  }
  assert.throws(() => missingRequiredChecks(rules('build'), ['jobs:\n\tbuild:\n']), /none were parsed/)
})

test('reads the real ci.yml', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.ok(['ci_contracts', 'e2e'].every((context) => jobContexts(ci).includes(context)))
})
