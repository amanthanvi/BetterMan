#!/usr/bin/env node
// Decide which ci.yml jobs a pull request can affect.
//
// Writes `web` and `ingestion` ("true" or "false") to $GITHUB_OUTPUT:
//   web        nextjs, performance_budgets and e2e
//   ingestion  the ingestion job
// Only "false" skips anything, and ci.yml runs a job when the output is missing, so every
// doubt runs more, not less: a push to main, a pull request into another branch (it can be
// retargeted to main without a new run), a checkout that is not a merge commit, a git error,
// an empty diff, or a path not listed below. ci_contracts and dependency_review
// always run.

import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Ingestion files that web tests, the performance fixture or Convex tests read. A change to
// one runs the web jobs too; ci-scope.test.mjs fails when a web file reads another one.
export const SHARED_INGESTION = ['ingestion/tests/fixtures/', 'ingestion/data/']

const DOCS = [/^docs\//, /^\.agents\//, /^\.greptile\//, /^[^/]+\.md$/, /^LICENSE$/]
// No web test, build or fixture reads these. ci.yml itself and everything else in .github
// (the Playwright action, for one) do count as web changes.
const OTHER_AUTOMATION = [/^\.github\/workflows\/(?!ci\.yml$)[^/]+\.ya?ml$/, /^\.github\/dependabot\.yml$/]
const matches = (patterns, file) => patterns.some((pattern) => pattern.test(file))

export const everything = (reason) => ({ web: true, ingestion: true, reason })

export function scopeFor(files) {
  if (!files.length) return everything('the diff lists no files')
  const isDocs = (file) => matches(DOCS, file)
  const isIngestion = (file) => file.startsWith('ingestion/') && !SHARED_INGESTION.some((shared) => file.startsWith(shared))
  const web = files.filter((file) => !isDocs(file) && !isIngestion(file) && !matches(OTHER_AUTOMATION, file))
  const code = files.filter((file) => !isDocs(file))
  return {
    web: web.length > 0,
    ingestion: code.length > 0,
    reason: web.length ? `web jobs run for ${web[0]}` : code.length ? 'no file the web jobs use changed' : 'only documentation changed',
  }
}

// actions/checkout leaves a pull request on GitHub's merge commit. Its first parent is the
// base branch, so this diff is exactly what merging would change.
export function changedFiles(git) {
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/).slice(1)
  if (parents.length !== 2) throw new Error(`expected a merge commit, found ${parents.length} parent(s)`)
  return git(['diff', '--name-only', '--no-renames', '-z', parents[0], 'HEAD']).split('\0').filter(Boolean)
}

// Not GITHUB_BASE_REF: in a GitHub stack that says main for every pull request, whatever it targets.
export function baseRefOf(eventPath) {
  try {
    return JSON.parse(readFileSync(eventPath, 'utf8')).pull_request.base.ref
  } catch {
    return undefined // Unknown counts as another branch, so every job runs.
  }
}

export function decide(eventName, baseRef, git) {
  if (eventName !== 'pull_request') return everything(`${eventName || 'unknown event'} runs every job`)
  if (baseRef !== 'main') return everything('the base branch is not main')
  try {
    return scopeFor(changedFiles(git))
  } catch (error) {
    return everything(`could not read the diff: ${String(error.message).split('\n')[0]}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const { web, ingestion, reason } = decide(process.env.GITHUB_EVENT_NAME, baseRefOf(process.env.GITHUB_EVENT_PATH), git)
  const lines = `web=${web}\ningestion=${ingestion}\n`
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines)
  // JSON keeps a file name with a newline from starting a workflow command.
  console.log(`${lines}reason=${JSON.stringify(reason)}`)
}
