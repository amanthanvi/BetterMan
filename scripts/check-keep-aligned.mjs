#!/usr/bin/env node
/**
 * Fail when hand-copied cross-language constants diverge.
 * Error messages name the file that owns the value.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

function oneMatch(source, pattern, label) {
  const match = source.match(pattern)
  if (!match) throw new Error(`${label}: pattern not found`)
  return match[1]
}

export function checkKeepAligned({
  generatedLayer = read('convex/_generatedLayer.ts'),
  generatedStore = read('ingestion/ingestion/generated/store.py'),
  optionFlags = read('convex/_optionFlags.ts'),
  ingestRunner = read('ingestion/ingestion/ingest_runner.py'),
} = {}) {
  const tsVersion = Number(
    oneMatch(
      generatedLayer,
      /export const GENERATED_CONTRACT_VERSION = (\d+);/,
      'convex/_generatedLayer.ts GENERATED_CONTRACT_VERSION',
    ),
  )
  const pyVersion = Number(
    oneMatch(
      generatedStore,
      /^GENERATED_CONTRACT_VERSION = (\d+)$/m,
      'ingestion/ingestion/generated/store.py GENERATED_CONTRACT_VERSION',
    ),
  )
  assert.equal(
    pyVersion,
    tsVersion,
    `GENERATED_CONTRACT_VERSION diverged: store.py has ${pyVersion}, _generatedLayer.ts has ${tsVersion}. ` +
      'Bump both together, then deploy Convex before the next generated-layer run.',
  )

  assert.match(
    generatedStore,
    /self\.limits\(\)\["candidatesPerPage"\]/,
    'generated/store.py must use contract limits["candidatesPerPage"] instead of a copied CANDIDATE_PAGE_SIZE',
  )
  assert.match(
    generatedStore,
    /self\.limits\(\)\["inputsPerRequest"\]/,
    'generated/store.py must use contract limits["inputsPerRequest"] instead of a copied INPUT_BATCH',
  )
  assert.match(
    generatedStore,
    /self\.limits\(\)\["recordsPerRequest"\]/,
    'generated/store.py must use contract limits["recordsPerRequest"] instead of a copied RECORD_BATCH',
  )
  assert.doesNotMatch(
    generatedStore,
    /^(CANDIDATE_PAGE_SIZE|INPUT_BATCH|RECORD_BATCH) = /m,
    'generated/store.py must not redefine CANDIDATE_PAGE_SIZE, INPUT_BATCH, or RECORD_BATCH; read limits from GET /ingest/generated/contract',
  )

  const tsRows = Number(
    oneMatch(
      optionFlags,
      /export const MAX_OPTION_FLAG_ROWS_PER_PAGE = (\d+);/,
      'convex/_optionFlags.ts MAX_OPTION_FLAG_ROWS_PER_PAGE',
    ),
  )
  const pyRows = Number(
    oneMatch(
      ingestRunner,
      /^\s*max_option_rows = (\d+)\s*$/m,
      'ingestion/ingestion/ingest_runner.py max_option_rows',
    ),
  )
  assert.equal(
    pyRows,
    tsRows,
    `max_option_rows diverged: ingest_runner.py has ${pyRows}, _optionFlags.ts has ${tsRows}. ` +
      'Change MAX_OPTION_FLAG_ROWS_PER_PAGE and max_option_rows together.',
  )

  return {
    generatedContractVersion: tsVersion,
    maxOptionFlagRowsPerPage: tsRows,
  }
}

function main() {
  const result = checkKeepAligned()
  console.log(
    `Keep-aligned constants passed (generatedContractVersion=${result.generatedContractVersion}, maxOptionFlagRowsPerPage=${result.maxOptionFlagRowsPerPage}).`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
