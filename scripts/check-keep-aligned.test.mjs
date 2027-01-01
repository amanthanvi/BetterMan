import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { checkKeepAligned } from './check-keep-aligned.mjs'

const generatedLayer = readFileSync(new URL('../convex/_generatedLayer.ts', import.meta.url), 'utf8')
const generatedStore = readFileSync(new URL('../ingestion/ingestion/generated/store.py', import.meta.url), 'utf8')
const optionFlags = readFileSync(new URL('../convex/_optionFlags.ts', import.meta.url), 'utf8')
const ingestRunner = readFileSync(new URL('../ingestion/ingestion/ingest_runner.py', import.meta.url), 'utf8')

test('accepts the checked-in generated-layer and option-flag constants', () => {
  assert.deepEqual(checkKeepAligned(), {
    generatedContractVersion: 3,
    maxOptionFlagRowsPerPage: 400,
    maxLicensesPerRequest: 100,
  })
})

test('fails when GENERATED_CONTRACT_VERSION diverges', () => {
  assert.throws(
    () =>
      checkKeepAligned({
        generatedLayer,
        generatedStore: generatedStore.replace(
          /^GENERATED_CONTRACT_VERSION = 3$/m,
          'GENERATED_CONTRACT_VERSION = 2',
        ),
        optionFlags,
        ingestRunner,
      }),
    /GENERATED_CONTRACT_VERSION diverged/,
  )
})

test('fails when store.py assigns GENERATED_CONTRACT_VERSION twice', () => {
  assert.throws(
    () =>
      checkKeepAligned({
        generatedLayer,
        generatedStore: `${generatedStore}\nGENERATED_CONTRACT_VERSION = 9\n`,
        optionFlags,
        ingestRunner,
      }),
    /2 matches; keep a single assignment/,
  )
})

test('fails when a copied batch-size constant returns', () => {
  const withCopy = `${generatedStore}\nCANDIDATE_PAGE_SIZE = 200\n`
  assert.throws(
    () => checkKeepAligned({ generatedLayer, generatedStore: withCopy, optionFlags, ingestRunner }),
    /must not redefine CANDIDATE_PAGE_SIZE/,
  )
})

test('fails when max_option_rows diverges from MAX_OPTION_FLAG_ROWS_PER_PAGE', () => {
  assert.throws(
    () =>
      checkKeepAligned({
        generatedLayer,
        generatedStore,
        optionFlags,
        ingestRunner: ingestRunner.replace(/^\s*max_option_rows = 400\s*$/m, '    max_option_rows = 399'),
      }),
    /max_option_rows diverged/,
  )
})

test('fails when a required limit key is renamed out of GENERATED_LIMITS', () => {
  assert.throws(
    () =>
      checkKeepAligned({
        generatedLayer: generatedLayer.replace('candidatesPerPage:', 'candidatePageSize:'),
        generatedStore,
        optionFlags,
        ingestRunner,
      }),
    /GENERATED_LIMITS must define candidatesPerPage/,
  )
})

test('fails on the historical store.py that copied batch sizes beside the version', () => {
  const historical = `GENERATED_CONTRACT_VERSION = 3
CANDIDATE_PAGE_SIZE = 200
INPUT_BATCH = 10
RECORD_BATCH = 25

class GeneratedStore:
    def candidates(self):
        limit = CANDIDATE_PAGE_SIZE
`
  assert.throws(
    () => checkKeepAligned({ generatedLayer, generatedStore: historical, optionFlags, ingestRunner }),
    /must use contract limits\["candidatesPerPage"\]/,
  )
})

test('fails when ingestion sends more licenses than the endpoint accepts', () => {
  const debianPublish = (items) => `LICENSE_BATCH_ITEMS = ${items}\n`
  assert.throws(() => checkKeepAligned({ debianPublish: debianPublish(101) }), /LICENSE_BATCH_ITEMS too large/)
  // A smaller batch is always accepted.
  assert.equal(checkKeepAligned({ debianPublish: debianPublish(50) }).maxLicensesPerRequest, 100)
})
