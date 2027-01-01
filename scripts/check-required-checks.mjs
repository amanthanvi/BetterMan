#!/usr/bin/env node

import { readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const workflowDir = new URL('../.github/workflows/', import.meta.url)
const attempts = 3
const timeoutMs = 10_000
const pullRequestEvents = ['pull_request', 'pull_request_target']
const noRequiredChecks = 'The ruleset protecting main returned no required status checks. This is unexpected: the ruleset may be disabled, in evaluate mode, or no longer target main.'

// Narrow line readers, not YAML. There is no parser dependency, so they read the text
// and assume a conventional layout:
// - `on:` is a top-level key (a quoted "on" is accepted) holding a scalar (`on: push`),
//   a one-line list (`on: [push, pull_request]`), a block list, or a block mapping.
//   A one-line mapping (`on: {push: {}}`), a multi-line flow list, and a missing `on:`
//   are not understood (null).
// - Job ids are keys at indent 2 under the top-level `jobs:`; a job's `name:`, `uses:`
//   and `strategy:` are keys at indent 4. A check context is the job's `name` (quotes
//   and a comment, which needs whitespace before `#`, stripped) or, without one, its id.
//   Any other indent-2 line under `jobs:` (an anchored id, say) ends the current job and
//   its lines belong to nothing.
// Anything the readers cannot resolve is never counted as producing a check. A job with
// a `strategy:` (GitHub appends " (<matrix values>)" to its name), a `uses:`, or a name
// that is an expression, quoted key, block scalar or alias is `unresolved`; a check is
// matched to it by id or name, alone or followed by " (" or " / ". A workflow whose
// `on:` is unreadable, or whose jobs are missing or partly unreadable, is ignored
// unless a required check has no other producer; that check's failure then says so
// and lists the file. Limits (ci.yml has one today: job-level `if:`, on dependency_review
// for pushes and on the jobs scripts/ci-scope.mjs can skip; GitHub reports those as passed):
// - `paths:`, `branches:`, `branches-ignore:` and `types:` under `pull_request:` and a
//   job-level `if:` are not evaluated, so a job that a pull request can skip still counts.
// - A job id written with an anchor or another unreadable form is not seen.
export function workflowEvents(workflow) {
  const lines = workflow.split(/\r?\n/)
  const start = lines.findIndex((line) => /^(['"]?)on\1\s*:/.test(line))
  if (start < 0) return null
  const inline = lines[start].replace(/^(['"]?)on\1\s*:/, '').replace(/(^|\s)#.*$/, '').trim()
  if (inline) {
    const flow = inline.match(/^\[([^[\]{}]*)\]$/)
    const names = (flow ? flow[1].split(',') : [inline]).map((name) => name.trim().replace(/^(['"])(.*)\1$/, '$2'))
    return names.every((name) => /^\w+$/.test(name)) ? new Set(names) : null
  }
  const events = new Set()
  let indent
  let mode
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue
    if (/^\S/.test(line)) break
    const leading = line.match(/^ */)[0].length
    indent ??= leading
    if (leading < indent) return null
    if (leading > indent) continue
    const key = line.match(/^ *(['"]?)(\w+)\1:(\s|$)/)
    const item = line.match(/^ *-\s+(['"]?)(\w+)\1\s*(#.*)?$/)
    mode ??= key ? 'mapping' : item ? 'list' : null
    // A mapping may hold `- cron: ...` lines at the key's own indent; skip those.
    if (mode === 'mapping' && key) events.add(key[2])
    else if (mode === 'list' && item) events.add(item[2])
    else if (mode !== 'mapping') return null
  }
  return events.size ? events : null
}

export function parseJobs(workflow) {
  const jobs = []
  let inJobs = false
  let current = null
  let unreadable = false
  for (const line of workflow.split(/\r?\n/)) {
    if (/^\S/.test(line) && !line.startsWith('#')) {
      inJobs = /^jobs:\s*(#.*)?$/.test(line)
      current = null
      continue
    }
    if (!inJobs || /^\s*(#.*)?$/.test(line)) continue
    if (/^ {2}\S/.test(line)) {
      const id = line.match(/^ {2}(['"]?)([\w-]+)\1:\s*(#.*)?$/)
      current = id ? { id: id[2], name: undefined, reasons: [] } : null
      if (current) jobs.push(current)
      else unreadable = true
      continue
    }
    if (!current) continue
    const name = line.match(/^ {4}name:\s*(?:"([^"]*)"|'([^']*)'|([^\s#'"&*|>!][^\n]*?))\s*(?:\s#.*)?$/)
    if (name) current.name = name[1] ?? name[2] ?? name[3]
    else if (/^ {4}['"]?name['"]?\s*:/.test(line)) current.reasons.push('a name it cannot read')
    if (/^ {4}uses:/.test(line)) current.reasons.push('a reusable workflow (uses:)')
    if (/^ {4}strategy:/.test(line)) current.reasons.push('a strategy: matrix, which appends " (<values>)" to the check name')
  }
  const declared = /^jobs:/m.test(workflow)
  return {
    unreadable: unreadable || (declared && !jobs.length),
    jobs: jobs.map(({ id, name, reasons }) => {
      if (name?.includes('${{')) reasons.push('a name built from an expression')
      return { id, context: name ?? id, unresolved: [...new Set(reasons)].join(', ') }
    }),
  }
}

function requiredContexts(rules) {
  if (!Array.isArray(rules)) throw new Error('Rules payload is not an array')
  const required = []
  for (const rule of rules) {
    if (rule?.type !== 'required_status_checks') continue
    const checks = rule.parameters?.required_status_checks
    if (!Array.isArray(checks) || !checks.length || checks.some((check) => typeof check?.context !== 'string' || !check.context)) {
      throw new Error('A required_status_checks rule has no readable contexts')
    }
    required.push(...checks.map((check) => check.context))
  }
  if (!required.length) throw new Error(noRequiredChecks)
  return [...new Set(required)]
}

// `rules` is the GET /repos/{owner}/{repo}/rules/branches/{branch} payload and
// `workflows` is `[{ file, text }]`. Returns `[{ check, reason }]` for each required
// check that no job can produce on a pull request: the job must be resolved and its
// workflow must have a `pull_request` or `pull_request_target` trigger. Throws on a
// payload that cannot be read or that requires nothing, so a bad input never passes.
export function missingRequiredChecks(rules, workflows) {
  const required = requiredContexts(rules)
  const parsed = workflows.map(({ file, text }) => {
    const { jobs, unreadable } = parseJobs(text)
    const events = workflowEvents(text)
    return { file, jobs, unreadable, events, pullRequest: pullRequestEvents.some((event) => events?.has(event)) }
  })
  const unreadableFiles = parsed.filter(({ unreadable }) => unreadable).map(({ file }) => file)
  return required.flatMap((check) => {
    const reasons = []
    for (const { file, jobs, events, pullRequest } of parsed) {
      for (const job of jobs) {
        const matches = job.unresolved
          ? [job.id, job.context].some((name) => check === name || check.startsWith(`${name} (`) || check.startsWith(`${name} / `))
          : job.context === check
        if (!matches) continue
        if (!events) reasons.push(`its job "${job.id}" is in ${file}, whose \`on:\` could not be read`)
        else if (!pullRequest) reasons.push(`its job "${job.id}" is in ${file}, which does not run on pull requests`)
        else if (job.unresolved) reasons.push(`its job "${job.id}" in ${file} has ${job.unresolved}, so its check names cannot be verified`)
        else return []
      }
    }
    if (!reasons.length) reasons.push('no job produces it')
    if (unreadableFiles.length) reasons.push(`these workflow files could not be fully read and might hold it: ${unreadableFiles.join(', ')}`)
    return [{ check, reason: reasons.join('; ') }]
  })
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Only the error name and the HTTP status reach a message, never a message or header
// that could carry the token. `redirect: 'error'` fails closed on a redirect.
export async function fetchRules(url, token, { fetchFn = fetch, sleep = defaultSleep } = {}) {
  let failure
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchFn(url, {
        headers: { Accept: 'application/vnd.github+json', ...(token && { Authorization: `Bearer ${token}` }) },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.status !== 200) failure = `HTTP ${response.status}`
      else {
        const payload = await response.json()
        if (Array.isArray(payload)) return payload
        failure = 'the payload is not an array'
      }
    } catch (error) {
      failure = error?.name ?? 'request error'
    }
    if (attempt < attempts) await sleep(attempt * 1000)
  }
  throw new Error(`Could not read the branch rules from ${url} after ${attempts} attempts (${failure})`)
}

export function readWorkflows(dir = workflowDir) {
  return readdirSync(dir).filter((file) => /\.ya?ml$/.test(file)).map((file) => ({ file, text: readFileSync(new URL(file, dir), 'utf8') }))
}

export async function main({ env = process.env, fetchFn, sleep, workflows = readWorkflows(), log = console.log } = {}) {
  const { GITHUB_REPOSITORY: repo, GITHUB_API_URL: api = 'https://api.github.com', GITHUB_TOKEN: token } = env
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
  const rules = await fetchRules(`${api}/repos/${repo}/rules/branches/main?per_page=100`, token, { fetchFn, sleep })
  const missing = missingRequiredChecks(rules, workflows)
  if (missing.length) {
    const detail = missing.map(({ check, reason }) => `${check} (${reason})`).join('; ')
    throw new Error(`The ruleset on main requires status checks that no job produces on pull requests: ${detail}. Update the ruleset first, then remove or rename the job.`)
  }
  log('Every status check the ruleset on main requires has a job on pull requests.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
