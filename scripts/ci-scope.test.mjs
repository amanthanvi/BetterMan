import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decide, scopeFor, SHARED_INGESTION } from './ci-scope.mjs'

const flags = ({ web, ingestion }) => [web && 'web', ingestion && 'ingestion'].filter(Boolean).join(' ')

for (const [files, expected] of [
  [['docs/ARCHITECTURE.md', 'README.md', '.agents/skills/x/SKILL.md', 'LICENSE'], ''],
  [['ingestion/ingestion/mandoc_parser.py', 'ingestion/tests/test_util.py', 'CHANGELOG.md'], 'ingestion'],
  [['ingestion/uv.lock', 'ingestion/pyproject.toml'], 'ingestion'],
  [['.github/workflows/update-docs.yml'], 'ingestion'],
  [['.github/dependabot.yml'], 'ingestion'],
  // Files the web tests read.
  [['ingestion/tests/fixtures/golden/tar.1.json'], 'web ingestion'],
  [['ingestion/data/debian-trixie.json'], 'web ingestion'],
  // One web file is enough, whatever else changed.
  [['docs/x.md', 'ingestion/ingestion/cli.py', 'nextjs/lib/docModel.ts'], 'web ingestion'],
  [['convex/schema.ts'], 'web ingestion'],
  [['nextjs/content/concepts/pipes.md'], 'web ingestion'],
  [['nextjs/README.md'], 'web ingestion'],
  [['scripts/perf-fixture.ts'], 'web ingestion'],
  [['.github/actions/setup-playwright/action.yml'], 'web ingestion'],
  [['a-new-top-level-file.toml'], 'web ingestion'],
  [['pnpm-lock.yaml'], 'web ingestion'],
  [['nextjs/package.json'], 'web ingestion'],
  [['patches/x.patch'], 'web ingestion'],
  [['.github/workflows/ci.yml'], 'web ingestion'],
  [['docsx/a.md', 'ingestion-old/x.py'], 'web ingestion'],
  [[], 'web ingestion'],
]) test(`scope of ${files.join(', ') || 'an empty diff'}: ${expected || 'nothing'}`, () => assert.equal(flags(scopeFor(files)), expected))

const root = mkdtempSync(join(tmpdir(), 'ci-scope-'))
const outside = mkdtempSync(join(tmpdir(), 'ci-scope-files-')) // Not in the repository, where commit() would add them.
after(() => { for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true }) })
const git = (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const commit = (file, text) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); git(['add', '-A']); git(['commit', '-qm', file]) }

test('reads the pull request side of a merge commit, and runs everything otherwise', () => {
  git(['init', '-q', '-b', 'main'])
  commit('nextjs/a.ts', '1')
  git(['checkout', '-qb', 'topic'])
  commit('docs/a.md', '1')
  assert.equal(flags(decide('pull_request', 'main', git)), 'web ingestion', 'an ordinary commit is not a merge')
  git(['checkout', '-q', 'main'])
  commit('nextjs/b.ts', 'only on main')
  git(['merge', '-q', '--no-ff', '-m', 'merge', 'topic'])
  assert.equal(flags(decide('pull_request', 'main', git)), '', 'a change on main is not part of the pull request')
  for (const event of ['push', 'workflow_dispatch', undefined]) assert.equal(flags(decide(event, 'main', git)), 'web ingestion')
  for (const base of ['topic-base', '', undefined]) assert.equal(flags(decide('pull_request', base, git)), 'web ingestion', 'a base that is not main')
  // A file moved out of nextjs/ still counts as a web change.
  git(['checkout', '-qb', 'move'])
  mkdirSync(join(root, 'docs'), { recursive: true })
  git(['mv', 'nextjs/a.ts', 'docs/moved.md'])
  git(['commit', '-qm', 'move'])
  git(['checkout', '-q', 'main'])
  git(['merge', '-q', '--no-ff', '-m', 'merge 2', 'move'])
  assert.equal(flags(decide('pull_request', 'main', git)), 'web ingestion')
})
test('works as a copy outside the repository, as ci.yml runs it', () => {
  const copy = join(outside, 'copy.mjs'), output = join(outside, 'output')
  writeFileSync(copy, readFileSync(new URL('ci-scope.mjs', import.meta.url)))
  writeFileSync(output, '')
  execFileSync(process.execPath, [copy], { cwd: root, env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: output } })
  assert.equal(readFileSync(output, 'utf8'), 'web=true\ningestion=true\n')
})
test('takes the base branch from the event, not from GITHUB_BASE_REF', () => {
  const event = join(outside, 'event.json'), output = join(outside, 'output')
  const run = (base) => {
    writeFileSync(output, '')
    writeFileSync(event, base)
    execFileSync(process.execPath, [fileURLToPath(new URL('ci-scope.mjs', import.meta.url))], { cwd: root, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output } })
    return readFileSync(output, 'utf8')
  }
  const on = (ref) => JSON.stringify({ pull_request: { base: { ref } } })
  git(['checkout', '-qB', 'docs-only', 'main'])
  commit('docs/event.md', '1')
  git(['checkout', '-q', 'main'])
  git(['merge', '-q', '--no-ff', '-m', 'merge 3', 'docs-only'])
  assert.equal(run(on('main')), 'web=false\ningestion=false\n')
  for (const other of [on('lower-pull-request'), '{}', 'not json']) assert.equal(run(other), 'web=true\ningestion=true\n', other)
})
test('a git failure runs everything', () => {
  assert.equal(flags(decide('pull_request', 'main', () => { throw new Error('no git') })), 'web ingestion')
})

const repo = fileURLToPath(new URL('..', import.meta.url))
// Repository paths named in code: 'ingestion/x', `${root}/docs/x`, root + '/docs/x', '../README.md',
// and bare segments given to join(), also over several lines. Comments and URLs do not count.
const codeOnly = (source) => source.replace(/\/\*[^]*?\*\//g, ' ').replace(/(^|\s)\/\/.*$/gm, ' ').replace(/https?:\/\/[^\s'"`)]*/g, ' ').replace(/\s+/g, ' ')
function repositoryPaths(source) {
  const code = codeOnly(source)
  const paths = [...code.matchAll(/['"`/}]((?:ingestion|docs|\.github|\.agents)\/[^\s'"`,)]*)/g)].map((match) => match[1])
  paths.push(...[...code.matchAll(/\/((?:[A-Z][A-Za-z_-]*\.md|LICENSE))['"`]/g)].map((match) => match[1]))
  for (const [, args] of code.matchAll(/\b(?:join|resolve|URL)\(((?:[^()]|\([^()]*\))*)\)/g)) {
    const parts = [...args.matchAll(/['"`]([^'"`]*)['"`]/g)].map((match) => match[1])
    const at = parts.findIndex((part) => /^(?:ingestion|docs|\.github|\.agents|[A-Z][A-Za-z_-]*\.md|LICENSE)$/.test(part))
    if (at >= 0) paths.push(parts.slice(at).join('/'))
  }
  return paths
}
test('finds repository paths however they are written', () => {
  for (const [code, expected] of [
    ["read('../../ingestion/data/a.json')", 'ingestion/data/a.json'], ['read(`${root}/ingestion/x.py`)', 'ingestion/x.py'],
    ["read(root + '/docs/a.md')", 'docs/a.md'], ["join(root,\n  'ingestion',\n  'x.py')", 'ingestion/x.py'], ["join(dirname(a), '.github', 'b')", '.github/b'],
    ["read('../CHANGELOG.md')", 'CHANGELOG.md'], ["join(root, 'README.md')", 'README.md'], ["new URL('../docs/x', import.meta.url)", 'docs/x'],
  ]) assert.deepEqual(repositoryPaths(code), [expected], code)
  assert.deepEqual(repositoryPaths("// docs/a.md\n/* ingestion/x */ const a = 'https://x.test/docs/b', b = 'docs', c = name !== 'README.md'"), [])
})
test('web code reads no file that CI treats as irrelevant to it', () => {
  const read = (path) => readFileSync(join(repo, path), 'utf8')
  const sources = new Map()
  const walk = (dir) => {
    for (const entry of readdirSync(join(repo, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) { if (!['node_modules', '.next', '_generated', 'public'].includes(entry.name)) walk(path) }
      else if (/\.(m?[jt]sx?)$/.test(entry.name)) sources.set(path, read(path))
    }
  }
  walk('convex')
  walk('nextjs')
  // The scripts web jobs start, and every script those or the web code name.
  const scripts = ['scripts/check-perf-budgets.mjs', 'scripts/perf-fixture.ts', 'scripts/seed-convex-e2e.mjs']
  const queue = [...scripts, ...[...sources.values()].flatMap((code) => [...codeOnly(code).matchAll(/scripts\/[\w/-]+\.(?:mjs|ts)/g)].map((match) => match[0]))]
  for (let path; (path = queue.pop());) {
    if (sources.has(path) || !existsSync(join(repo, path))) continue
    sources.set(path, read(path))
    queue.push(...[...sources.get(path).matchAll(/['"]\.\/([\w/-]+\.(?:mjs|ts))['"]/g)].map((match) => `scripts/${match[1]}`))
  }
  assert.ok(sources.has('scripts/check-convex-indexes.mjs') && sources.has('scripts/perf-metrics.mjs'), 'follows references to scripts')
  const named = [...sources].flatMap(([path, code]) => repositoryPaths(code).map((target) => ({ path, target })))
  assert.ok(named.length >= 10, `expected the known references, found ${named.length}`)
  const outside = named.filter(({ target }) => !SHARED_INGESTION.some((shared) => `${target}/`.startsWith(shared)))
  assert.deepEqual(outside, [], 'a change to this path must run the web jobs: update scripts/ci-scope.mjs')
})

test('ci.yml skips only on an explicit "false", even when the scope job fails', () => {
  const workflow = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8')
  const job = (name) => workflow.split(new RegExp(`^  ${name}:$`, 'm'))[1].split(/^ {2}\w+:$/m)[0]
  for (const name of ['nextjs', 'performance_budgets', 'e2e']) {
    assert.match(job(name), /^ {4}needs: scope\n {4}if: \$\{\{ !cancelled\(\) && needs\.scope\.outputs\.web != 'false' \}\}$/m, name)
  }
  assert.match(job('ingestion'), /^ {4}needs: scope\n {4}if: \$\{\{ !cancelled\(\) && needs\.scope\.outputs\.ingestion != 'false' \}\}$/m)
  for (const name of ['ci_contracts', 'dependency_review']) assert.doesNotMatch(job(name), /needs:/, name)
  assert.match(job('scope'), /git show HEAD\^1:scripts\/ci-scope\.mjs/, 'the rules come from the base branch')
  assert.doesNotMatch(job('scope'), /node scripts\/ci-scope\.mjs/)
})
