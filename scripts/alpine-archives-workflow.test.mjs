import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const workflow = read('.github/workflows/alpine-archives.yml')
const importer = read('.github/workflows/update-docs.yml')
const stepsOf = (text) => text.split(/\n {6}- /).slice(1)
const restore = 'bash scripts/restore-alpine-archives.sh "${RUNNER_TEMP}/betterman-alpine/archives"'

test('retaining Alpine packages has no route to production', () => {
  assert.match(workflow, /\npermissions:\n {2}contents: read\n {2}actions: read\n/)
  for (const forbidden of ['secrets.', 'environment:', 'CONVEX', 'ingestion.cli', 'pull_request_target']) {
    assert.ok(!workflow.includes(forbidden), `alpine-archives must not use ${forbidden}`)
  }
  for (const action of workflow.match(/uses: \S+/g)) assert.match(action, /@[0-9a-f]{40}$/, `${action} is pinned`)
})

test('packages are verified, then retained from main, then rehearsed without a network', () => {
  const steps = stepsOf(workflow)
  const at = (text) => {
    const index = steps.findIndex((step) => step.includes(text))
    assert.ok(index >= 0, `missing step: ${text}`)
    return index
  }
  const order = [at(restore), at('scripts.retain_alpine_archives'), at('actions/upload-artifact@'), at('unshare --net')]
  assert.deepEqual(order, order.toSorted((a, b) => a - b))
  assert.match(steps[order[0]], /continue-on-error: true/)
  const upload = steps[order[2]]
  // A pull request may carry unreviewed pins, so only main replaces the retained copy.
  assert.match(upload, /if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/)
  assert.match(upload, /name: alpine-archives\n/)
  assert.match(upload, /if-no-files-found: error/)
  assert.match(upload, /retention-days: 90/)
  assert.match(steps[order[3]], /check_full_archives[\s\S]*--distro alpine --full/)
})

test('a lock change on main refreshes the retained copy before Alpine can drop the new builds', () => {
  assert.match(workflow, / {2}push:\n {4}branches: \[main\]\n {4}paths:\n {6}- "ingestion\/data\/alpine-v\*"\n/)
})

test('the import restores the retained packages first and survives a failed restore', () => {
  const steps = stepsOf(importer)
  const index = steps.findIndex((step) => step.includes(restore))
  assert.ok(index >= 0, 'update-docs.yml restores the retained packages')
  assert.match(steps[index], /if: \$\{\{ needs\.plan\.outputs\.ingest == 'true' && matrix\.full_alpine \}\}/)
  assert.match(steps[index], /continue-on-error: true/)
  const ingest = steps.findIndex((step) => step.startsWith('name: Ingest to Convex staging'))
  assert.ok(index < ingest)
  assert.ok(steps[ingest].includes('BETTERMAN_ALPINE_CACHE_DIR: ${{ runner.temp }}/betterman-alpine/archives\n'))
  assert.match(importer, /\n {2}ingest:\n(?: {4}.*\n| {6}.*\n)*? {4}permissions:\n {6}contents: read\n {6}actions: read\n/)
})

function runRestore(artifacts) {
  const root = mkdtempSync(join(tmpdir(), 'bm-alpine-restore-'))
  try {
    writeFileSync(join(root, 'artifacts.json'), JSON.stringify({ artifacts }))
    writeFileSync(join(root, 'gh'), `#!/usr/bin/env bash
if [[ "$1" == api ]]; then
  exec jq -r "\${@: -1}" "${join(root, 'artifacts.json')}"
fi
echo "$*" > "${join(root, 'download')}"
`)
    chmodSync(join(root, 'gh'), 0o755)
    const run = spawnSync('bash', ['scripts/restore-alpine-archives.sh', join(root, 'archives')], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REPOSITORY: 'owner/repo' },
    })
    assert.equal(run.status, 0, run.stderr)
    const download = join(root, 'download')
    return { out: run.stdout, download: existsSync(download) ? readFileSync(download, 'utf8') : null }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const artifact = (id, created_at, run = {}, expired = false) => ({
  created_at, expired, workflow_run: { id, head_branch: 'main', repository_id: 1, head_repository_id: 1, ...run },
})

test('restore picks the newest live copy that this repository uploaded from main', () => {
  const { download } = runRestore([
    artifact(10, '2026-12-10T00:00:00Z'),
    artifact(20, '2026-12-25T00:00:00Z'),
    artifact(30, '2026-12-26T00:00:00Z', {}, true),
    artifact(40, '2026-12-27T00:00:00Z', { head_branch: 'feature' }),
    artifact(50, '2026-12-28T00:00:00Z', { head_repository_id: 2 }),
  ])
  assert.match(download, /^run download 20 --repo owner\/repo --name alpine-archives --dir /)
})

test('restore without a retained copy warns and leaves the mirrors to serve the import', () => {
  const { out, download } = runRestore([])
  assert.equal(download, null)
  assert.match(out, /::warning::No retained Alpine archives found/)
})
