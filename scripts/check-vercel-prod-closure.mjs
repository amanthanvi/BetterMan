// Fails CI when the `vercel` CLI package is in the production dependency
// closure of the workspace. pnpm answers the question, nothing is parsed here:
//
//   1. `pnpm install --frozen-lockfile --lockfile-only --offline`: the lockfile
//      matches every workspace manifest. Without this a stale lockfile would
//      hide a new production dependency. Writes nothing, needs no node_modules.
//   2. `pnpm why vercel --prod -r --json`: reads pnpm-lock.yaml (no node_modules)
//      and lists every path from a workspace project's `dependencies` or
//      `optionalDependencies` (peers pnpm auto-installs included) to a package
//      named vercel, however it is aliased. Empty means the closure is clean.
//   3. Positive control: the same query without `--prod` must still find vercel
//      (a dev dependency today). An empty answer there means the query no longer
//      works, so the check fails instead of passing on silence.
//
// Any non-zero exit, empty or unparseable output is a failure.
//
// Not covered: a package that ships vercel inside its own tarball
// (`bundledDependencies`) never appears in the lockfile graph, and the check
// reads the lockfile, not node_modules.
import { execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TIMEOUT_MS = 120_000
const FROZEN = ['install', '--frozen-lockfile', '--lockfile-only', '--offline', '--ignore-scripts']
const WHY = ['why', 'vercel', '-r', '--json', '--depth', '1000']

// Runs pnpm (default: in the repository root) without a shell; never rejects.
export const runPnpm = (args, cwd = fileURLToPath(new URL('..', import.meta.url))) =>
  new Promise((resolve) => {
    execFile('pnpm', args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout }))
  })

// Turns `pnpm why --json` output into dependency paths, or throws when the output is not trusted.
export function vercelPaths(result) {
  if (result.code !== 0) throw new Error(`pnpm exited with code ${result.code}`)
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

export async function check(run = runPnpm) {
  const frozen = await run(FROZEN)
  if (frozen.code !== 0) return [`pnpm-lock.yaml is not up to date with the workspace manifests, or pnpm could not read it (pnpm exited with code ${frozen.code}); run pnpm install`]
  let control
  try { control = vercelPaths(await run(WHY)) } catch (e) { return [`positive control failed: ${e.message}`] }
  if (!control.length) return ['positive control failed: `pnpm why vercel` finds no vercel anywhere, so the production query cannot be trusted']
  let prod
  try { prod = vercelPaths(await run([...WHY, '--prod'])) } catch (e) { return [`production query failed: ${e.message}`] }
  return prod.map((p) => `vercel is in the production closure: ${p}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = await check()
  for (const e of errors) console.error(e)
  if (errors.length) process.exitCode = 1
  else console.log('vercel is not in the production dependency closure.')
}
