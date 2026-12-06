#!/usr/bin/env node

import { readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const workflowDir = new URL('../.github/workflows/', import.meta.url)
const attempts = 3
const timeoutMs = 10_000

// Narrow line parser, not YAML. Assumes 2-space indentation: job ids are the keys
// at indent 2 under the top-level `jobs:`, and a job's `name:` is a key at indent 4.
// A check context is the job's `name` (quotes and a trailing comment stripped) or,
// without one, its id. Matrix-expanded and `${{ }}` names are not resolved.
export function jobContexts(workflow) {
  const contexts = []
  let inJobs = false
  for (const line of workflow.split(/\r?\n/)) {
    if (/^\S/.test(line) && !line.startsWith('#')) inJobs = /^jobs:\s*(#.*)?$/.test(line)
    else if (!inJobs) continue
    const id = line.match(/^ {2}(['"]?)([\w-]+)\1:\s*(#.*)?$/)
    if (id) contexts.push(id[2])
    const name = line.match(/^ {4}name:\s*(?:"([^"]*)"|'([^']*)'|([^#'"\s][^#]*?))\s*(?:#.*)?$/)
    if (name && contexts.length) contexts[contexts.length - 1] = name[1] ?? name[2] ?? name[3]
  }
  return contexts
}

// `rules` is the GET /repos/{owner}/{repo}/rules/branches/{branch} payload.
// Returns the required check names that no job in `workflows` produces; throws on
// a payload or workflow that cannot be read, so a bad input never passes.
export function missingRequiredChecks(rules, workflows) {
  if (!Array.isArray(rules)) throw new Error('Rules payload is not an array')
  const required = []
  for (const rule of rules) {
    if (rule?.type !== 'required_status_checks') continue
    const checks = rule.parameters?.required_status_checks
    if (!Array.isArray(checks) || checks.some((check) => typeof check?.context !== 'string' || !check.context)) {
      throw new Error('A required_status_checks rule has no readable contexts')
    }
    required.push(...checks.map((check) => check.context))
  }
  const produced = new Set()
  for (const workflow of workflows) {
    if (/^jobs:/m.test(workflow) && !jobContexts(workflow).length) throw new Error('A workflow declares jobs but none were parsed')
    for (const context of jobContexts(workflow)) produced.add(context)
  }
  return [...new Set(required)].filter((context) => !produced.has(context))
}

async function fetchRules(url, token) {
  let failure
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/vnd.github+json', ...(token && { Authorization: `Bearer ${token}` }) },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.status === 200) return await response.json()
      failure = `HTTP ${response.status}`
    } catch (error) {
      failure = error?.name ?? 'request error'
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
  }
  throw new Error(`Could not read the branch rules from ${url} after ${attempts} attempts (${failure})`)
}

async function main() {
  const { GITHUB_REPOSITORY: repo, GITHUB_API_URL: api = 'https://api.github.com', GITHUB_TOKEN: token } = process.env
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set')
  const rules = await fetchRules(`${api}/repos/${repo}/rules/branches/main?per_page=100`, token)
  const workflows = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).map((file) => readFileSync(new URL(file, workflowDir), 'utf8'))
  const missing = missingRequiredChecks(rules, workflows)
  if (missing.length) {
    throw new Error(`The ruleset on main requires status checks that no workflow job produces: ${missing.join(', ')}. Update the ruleset first, then remove or rename the job.`)
  }
  console.log('Every status check the ruleset on main requires has a workflow job.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
