// Fails CI when the `vercel` CLI package is in the production dependency
// closure of the workspace. Reads package.json files and pnpm-lock.yaml only
// (no install, no YAML dependency), so the lockfile parser is line based and
// assumes this pnpm lockfile v9 shape, two-space indented:
//
//   lockfileVersion: '9.0'
//   importers:
//     <importer path, '.' for the root>:                    # has a package.json
//       dependencies | optionalDependencies | devDependencies:
//         <name>:
//           specifier: <range>
//           version: <version>(<peers>)                     # or <realName>@<version> for an alias
//   snapshots:
//     <name>@<version>(<peers>):                            # or `{}` when it has no dependencies
//       dependencies | optionalDependencies:
//         <name>: <version>(<peers>)                        # or <realName>@<version> for an alias
//
// Keys and values may be single or double quoted; CRLF line endings are fine.
// The check fails closed: unknown lockfile versions, empty sections and edges
// that point outside the graph are errors, never a pass.
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const unq = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2')
const pkgName = (key) => key.slice(0, key.indexOf('@', 1))
const SUPPORTED_LOCKFILE = /^9\.\d+$/
const PROD_SECTIONS = ['dependencies', 'optionalDependencies']

// An alias stores `realName@version` as the value; a plain dependency stores
// just the version. Peer suffixes `(peer@1.0.0)` are ignored when telling them
// apart, and `@scope/pkg@1.0.0` counts as a name because its second `@` is at
// index 1 or later.
export function snapshotKey(name, value) {
  const v = unq(value)
  if (v.startsWith('link:')) return null
  return v.split('(')[0].includes('@') ? v : `${name}@${v}`
}

// Parses the sections above into { lockfileVersion, importers, roots, graph, unresolved }.
export function parseLock(lock) {
  const importers = [], roots = [], graph = new Map()
  let lockfileVersion = '', section = '', owner = '', mode = ''
  for (const line of lock.replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^( *)(.*?)(?::(?: (.*))?)?$/.exec(line)
    const indent = m[1].length, text = m[2], value = m[3] ?? ''
    if (!text || text.startsWith('#')) continue
    if (indent === 0) {
      section = text
      if (text === 'lockfileVersion') lockfileVersion = unq(value)
      continue
    }
    if (indent === 2) {
      owner = unq(text)
      mode = ''
      if (section === 'importers') importers.push(owner)
      if (section === 'snapshots') graph.set(owner, [])
      continue
    }
    if (indent === 4) { mode = PROD_SECTIONS.includes(unq(text)) ? 'dep' : ''; continue }
    if (mode !== 'dep') continue
    if (section === 'snapshots' && indent === 6) graph.get(owner).push({ name: unq(text), key: snapshotKey(unq(text), value) })
    if (section === 'importers' && indent === 6) roots.push({ owner, name: unq(text), key: null })
    if (section === 'importers' && indent === 8 && text === 'version') roots.at(-1).key = snapshotKey(roots.at(-1).name, value)
  }
  const unresolved = []
  for (const r of roots) if (r.key && !graph.has(r.key)) unresolved.push(`importer ${r.owner} > ${r.name} > ${r.key}`)
  for (const [from, edges] of graph) for (const e of edges) if (e.key && !graph.has(e.key)) unresolved.push(`${from} > ${e.name} > ${e.key}`)
  return { lockfileVersion, importers, roots, graph, unresolved }
}

export const importerManifestPath = (importer) => (importer === '.' ? 'package.json' : `${importer}/package.json`)

// Returns the dependency path from an importer to `target`, or null when it is unreachable.
export function findProdPath({ roots, graph }, target = 'vercel') {
  const seen = new Set()
  const walk = (key, trail) => {
    if (seen.has(key)) return null
    seen.add(key)
    if (pkgName(key) === target) return [...trail, key]
    for (const next of graph.get(key) ?? []) {
      const hit = next.key && walk(next.key, [...trail, key])
      if (hit) return hit
    }
    return null
  }
  for (const root of roots) {
    const hit = root.key && walk(root.key, [])
    if (hit) return hit
  }
  return null
}

const isVercelSpec = (name, spec) => name === 'vercel' || /^npm:vercel(@|$)/.test(String(spec))

export function check({ manifests, lock }) {
  const errors = []
  const parsed = parseLock(lock)
  if (!SUPPORTED_LOCKFILE.test(parsed.lockfileVersion)) {
    errors.push(`pnpm-lock.yaml lockfileVersion ${JSON.stringify(parsed.lockfileVersion)} is not one this check was written for (9.x); update scripts/check-vercel-prod-closure.mjs`)
  }
  if (!parsed.importers.length) errors.push('pnpm-lock.yaml has no importers section entries; the check cannot tell what is a root')
  if (!parsed.graph.size) errors.push('pnpm-lock.yaml has no snapshots section entries; the check cannot walk the dependency graph')
  for (const importer of parsed.importers) {
    if (!(importerManifestPath(importer) in manifests)) errors.push(`${importerManifestPath(importer)} is missing for importer ${importer}`)
  }
  for (const [file, pkg] of Object.entries(manifests)) {
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        if (isVercelSpec(name, spec)) errors.push(`${file} lists vercel in ${field}${name === 'vercel' ? '' : ` as ${name} (${spec})`}`)
      }
    }
  }
  for (const u of parsed.unresolved) errors.push(`pnpm-lock.yaml dependency does not resolve to a snapshot: ${u}`)
  const path = findProdPath(parsed)
  if (path) errors.push(`vercel is in the production closure: ${path.join(' > ')}`)
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = (f) => new URL(`../${f}`, import.meta.url)
  const lock = readFileSync(file('pnpm-lock.yaml'), 'utf8')
  const manifests = {}
  for (const importer of parseLock(lock).importers) {
    const f = importerManifestPath(importer)
    if (existsSync(file(f))) manifests[f] = JSON.parse(readFileSync(file(f), 'utf8'))
  }
  const errors = check({ manifests, lock })
  for (const e of errors) console.error(e)
  if (errors.length) process.exitCode = 1
  else console.log('vercel is not in the production dependency closure.')
}
