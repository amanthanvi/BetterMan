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
const LIMIT_KEYS = ['candidatesPerPage', 'inputsPerRequest', 'recordsPerRequest']

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

function exactlyOne(source, pattern, label) {
  const matches = [...source.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))]
  if (matches.length === 0) throw new Error(`${label}: pattern not found`)
  if (matches.length > 1) {
    throw new Error(
      `${label}: ${matches.length} matches; keep a single assignment so the effective value is unambiguous`,
    )
  }
  return matches[0][1]
}

export function checkKeepAligned({
  generatedLayer = read('convex/_generatedLayer.ts'),
  generatedStore = read('ingestion/ingestion/generated/store.py'),
  optionFlags = read('convex/_optionFlags.ts'),
  ingestRunner = read('ingestion/ingestion/ingest_runner.py'),
} = {}) {
  const tsVersion = Number(
    exactlyOne(
      generatedLayer,
      /export const GENERATED_CONTRACT_VERSION = (\d+);/g,
      'convex/_generatedLayer.ts GENERATED_CONTRACT_VERSION',
    ),
  )
  const pyVersion = Number(
    exactlyOne(
      generatedStore,
      /^GENERATED_CONTRACT_VERSION = (\d+)$/gm,
      'ingestion/ingestion/generated/store.py GENERATED_CONTRACT_VERSION',
    ),
  )
  assert.equal(
    pyVersion,
    tsVersion,
    `GENERATED_CONTRACT_VERSION diverged: store.py has ${pyVersion}, _generatedLayer.ts has ${tsVersion}. ` +
      'Bump both together, then deploy Convex before the next generated-layer run.',
  )

  const limitsBlock = generatedLayer.match(/export const GENERATED_LIMITS = \{([\s\S]*?)\n\} as const/)?.[1]
  if (!limitsBlock) throw new Error('convex/_generatedLayer.ts GENERATED_LIMITS: object not found')
  for (const key of LIMIT_KEYS) {
    assert.match(
      limitsBlock,
      new RegExp(`^\\s*${key}:\\s*\\d+,?\\s*$`, 'm'),
      `convex/_generatedLayer.ts GENERATED_LIMITS must define ${key}; ` +
        `store.py reads limits["${key}"] from GET /ingest/generated/contract`,
    )
    assert.match(
      generatedStore,
      new RegExp(`self\\.limits\\(\\)\\["${key}"\\]`),
      `generated/store.py must use contract limits["${key}"] instead of a copied batch-size constant`,
    )
  }
  assert.doesNotMatch(
    generatedStore,
    /^(CANDIDATE_PAGE_SIZE|INPUT_BATCH|RECORD_BATCH) = /m,
    'generated/store.py must not redefine CANDIDATE_PAGE_SIZE, INPUT_BATCH, or RECORD_BATCH; read limits from GET /ingest/generated/contract',
  )

  const tsRows = Number(
    exactlyOne(
      optionFlags,
      /export const MAX_OPTION_FLAG_ROWS_PER_PAGE = (\d+);/g,
      'convex/_optionFlags.ts MAX_OPTION_FLAG_ROWS_PER_PAGE',
    ),
  )
  const pyRows = Number(
    exactlyOne(
      ingestRunner,
      /^\s*max_option_rows = (\d+)\s*$/gm,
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
