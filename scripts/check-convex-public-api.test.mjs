import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const script = 'scripts/check-convex-public-api.mjs'

function checkWithQuery(t, args) {
  const cwd = mkdtempSync(join(tmpdir(), 'bm-public-api-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  cpSync(join(root, script), join(cwd, script))
  cpSync(join(root, 'convex'), join(cwd, 'convex'), { recursive: true })
  appendFileSync(join(cwd, 'convex/packages.ts'), `\nexport const added = query({\n  args: ${args},\n  handler: async () => null,\n})\n`)
  return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' })
}

test('a new public query may not accept stage, however the key is written', (t) => {
  const allowed = checkWithQuery(t, '{\n    // stage: resolved on the server\n    distro: distroValidator,\n    kind: v.literal("stage:one"),\n  }')
  assert.equal(allowed.status, 0, allowed.stderr)
  for (const args of [
    '{\n    stage: datasetStageValidator,\n    distro: distroValidator,\n  }',
    '{ distro: distroValidator, stage: datasetStageValidator }',
    '{ stage: datasetStageValidator, distro: distroValidator }',
    '{ stage, distro: distroValidator }',
    '{ distro: distroValidator, ["stage"]: datasetStageValidator }',
    '{\n    "stage": v.union(v.literal("staging"), v.literal("prod")),\n  }',
  ]) {
    const result = checkWithQuery(t, args)
    assert.notEqual(result.status, 0, args)
    assert.match(result.stderr, /packages\.ts:added must not accept caller stage/, args)
  }
})
