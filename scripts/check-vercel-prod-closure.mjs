import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const unq = (s) => s.trim().replace(/^'(.*)'$/, '$1')
const pkgName = (key) => key.slice(0, key.indexOf('@', 1))

// Walks pnpm-lock.yaml (importers' production and optional deps, then snapshots)
// and returns the dependency path to `vercel`, or null when it is unreachable.
export function findProdPath(lock, target = 'vercel') {
  const roots = [], graph = new Map()
  let section = '', owner = '', mode = ''
  for (const line of lock.split('\n')) {
    const m = /^( *)(.*?)(?::(?: (.*))?)?$/.exec(line)
    const indent = m[1].length, text = m[2], value = m[3]
    if (!text) continue
    if (indent === 0) { section = text; continue }
    if (indent === 2) { owner = unq(text); mode = ''; if (section === 'snapshots') graph.set(owner, []); continue }
    if (indent === 4) { mode = /^(optionalD|d)ependencies$/.test(text) ? 'dep' : ''; continue }
    if (mode !== 'dep') continue
    if (section === 'snapshots' && indent === 6) graph.get(owner).push(`${unq(text)}@${unq(value)}`)
    if (section === 'importers' && indent === 6) roots.push({ name: unq(text) })
    if (section === 'importers' && indent === 8 && text === 'version') roots.at(-1).key = `${roots.at(-1).name}@${unq(value)}`
  }
  const seen = new Set()
  const walk = (key, trail) => {
    if (seen.has(key)) return null
    seen.add(key)
    if (pkgName(key) === target) return [...trail, key]
    for (const next of graph.get(key) ?? []) { const hit = walk(next, [...trail, key]); if (hit) return hit }
    return null
  }
  for (const root of roots.filter((r) => r.key)) { const hit = walk(root.key, []); if (hit) return hit }
  return null
}

export function check({ manifests, lock }) {
  const errors = []
  for (const [file, pkg] of Object.entries(manifests)) {
    for (const field of ['dependencies', 'optionalDependencies']) {
      if (pkg[field]?.vercel) errors.push(`${file} lists vercel in ${field}`)
    }
  }
  const path = findProdPath(lock)
  if (path) errors.push(`vercel is in the production closure: ${path.join(' > ')}`)
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
  const errors = check({
    manifests: Object.fromEntries(['package.json', 'nextjs/package.json'].map((f) => [f, JSON.parse(read(f))])),
    lock: read('pnpm-lock.yaml'),
  })
  for (const e of errors) console.error(e)
  if (errors.length) process.exitCode = 1
  else console.log('vercel is not in the production dependency closure.')
}
