// Fails CI when the `vercel` CLI package is in the production dependency
// closure of the workspace. pnpm answers the question, nothing is parsed here.
// The repository is never written: the workspace manifests, `pnpm-lock.yaml`,
// `pnpm-workspace.yaml`, `.npmrc`, `.pnpmfile.cjs` and `patches/` are copied to a
// temporary directory, so pnpm sees no `node_modules` and rewrites only the copy.
// In that copy:
//
//   1. `pnpm install --frozen-lockfile --lockfile-only --offline`: the lockfile
//      matches every workspace manifest. Without this a stale lockfile would
//      hide a new production dependency.
//   2. Positive control: `pnpm --config.lockfile-only=true why vercel -r --json`
//      (no `--prod`) must find vercel
//      (a dev dependency today). An empty answer means the query no longer
//      works, so the check fails instead of passing on silence. If vercel was
//      removed as a dev dependency on purpose, update or retire this check in
//      the same pull request.
//   3. The same query with `--prod` lists every
//      path from a workspace project's `dependencies` or `optionalDependencies`
//      (peers pnpm auto-installs included) to a package named vercel, however it
//      is aliased. Empty means the closure is clean. `why` reads
//      `node_modules/.pnpm/lock.yaml` in preference to `pnpm-lock.yaml` when it
//      exists; the copy has none, and the config forces `pnpm-lock.yaml` anyway.
//
// Any non-zero exit, empty or unparseable output is a failure. The message names
// pnpm's `ERR_PNPM_*` code and the first lines of its stderr.
//
// Not covered: a package that ships vercel inside its own tarball
// (`bundledDependencies`) never appears in the lockfile graph. A `link:`
// dependency on a directory that is not a workspace project has no entry in the
// lockfile graph either, so vercel reached through one passes unseen. A `file:`
// dependency is judged by what the lockfile recorded for it, not by its
// directory today. The repository has no `link:` or `file:` dependency.
import { execFile } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TIMEOUT_MS = 120_000
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROJECTS = ['ls', '-r', '--depth', '-1', '--json']
const FROZEN = ['install', '--frozen-lockfile', '--lockfile-only', '--offline', '--ignore-scripts']
export const whyArgs = (prod) => ['--config.lockfile-only=true', 'why', 'vercel', '-r', '--json', '--depth', '1000', ...(prod ? ['--prod'] : [])]

// Runs pnpm without a shell; never rejects. `failure` is 'not-found', 'timeout' or 'exit' when it failed.
export const runPnpm = (args, cwd = REPO_ROOT) =>
  new Promise((resolve) => {
    execFile('pnpm', args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const failure = !error ? null : error.code === 'ENOENT' ? 'not-found' : error.killed ? 'timeout' : 'exit'
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, failure, stdout, stderr })
    })
  })

// One line saying why a pnpm call failed: reason, ERR_PNPM_* code, first lines of stderr (never the environment).
export function describeFailure(result) {
  const reason = result.failure === 'not-found' ? 'pnpm was not found on PATH'
    : result.failure === 'timeout' ? `pnpm timed out after ${TIMEOUT_MS / 1000} s`
      : `pnpm exited with code ${result.code}`
  const code = /ERR_PNPM_[A-Z_]+/.exec(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)?.[0]
  const lines = String(result.stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5).map((l) => l.slice(0, 200))
  return `${reason}${code ? ` (${code})` : ''}${lines.length ? `: ${lines.join(' | ')}` : ''}`
}

// Turns `pnpm why --json` output into dependency paths, or throws when the output is not trusted.
export function vercelPaths(result) {
  if (result.code !== 0) throw new Error(describeFailure(result))
  let entries
  try { entries = JSON.parse(result.stdout) } catch { throw new Error('pnpm printed output that is not JSON') }
  if (!Array.isArray(entries)) throw new Error('pnpm printed JSON that is not a list')
  const paths = []
  const walk = (node, trail) => {
    const here = [`${node.name}${node.depField ? ` (${node.depField})` : ''}`, ...trail]
    if (node.dependents?.length) for (const d of node.dependents) walk(d, here)
    else paths.push(here.join(' > '))
  }
  for (const entry of entries) if (entry.name === 'vercel') walk(entry, [])
  return paths
}

// Copies what pnpm needs to compare manifests and lockfile into the fresh directory `dir`.
function stage(root, dir, projectDirs) {
  const files = new Set(['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc', '.pnpmfile.cjs', 'patches'])
  for (const p of projectDirs) files.add(join(relative(realpathSync(root), realpathSync(p)), 'package.json'))
  for (const f of files) {
    if (f.startsWith('..')) throw new Error(`workspace project outside the repository: ${f}`)
    if (!existsSync(join(root, f))) continue
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    if (f === 'patches') cpSync(join(root, f), join(dir, f), { recursive: true })
    else copyFileSync(join(root, f), join(dir, f))
  }
}

export async function check(run = runPnpm, root = REPO_ROOT) {
  const listed = await run(PROJECTS, root)
  let dir
  try {
    if (listed.code !== 0) return [`pnpm could not list the workspace projects: ${describeFailure(listed)}`]
    let projects
    try { projects = JSON.parse(listed.stdout).map((p) => p.path) } catch { return ['pnpm printed a workspace project list that is not JSON'] }
    dir = mkdtempSync(join(tmpdir(), 'vercel-closure-'))
    try { stage(root, dir, projects) } catch (e) { return [e.message] }

    const frozen = await run(FROZEN, dir)
    if (frozen.code !== 0) return [`pnpm-lock.yaml is not up to date with the workspace manifests, or pnpm could not read it: ${describeFailure(frozen)}; run pnpm install`]
    let control
    try { control = vercelPaths(await run(whyArgs(false), dir)) } catch (e) { return [`positive control failed: ${e.message}`] }
    if (!control.length) return ['positive control failed: `pnpm why vercel` finds no vercel anywhere, so the production query cannot be trusted; if vercel was removed as a dev dependency on purpose, update or retire this check in the same pull request']
    let prod
    try { prod = vercelPaths(await run(whyArgs(true), dir)) } catch (e) { return [`production query failed: ${e.message}`] }
    return prod.map((p) => `vercel is in the production closure: ${p}`)
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = await check()
  for (const e of errors) console.error(e)
  if (errors.length) process.exitCode = 1
  else console.log('vercel is not in the production dependency closure.')
}
