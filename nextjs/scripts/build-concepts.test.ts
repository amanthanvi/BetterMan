import { createHash } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { Concept, ConceptBlock } from '../lib/concepts'
import { OUTPUT_FILE, buildConcepts, serialize, writeConcepts } from './build-concepts.mjs'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const WORDS = Array.from({ length: 130 }, (_, i) => `word${i}`).join(' ')

function concept(slug: string, { front = '', body = WORDS }: { front?: string; body?: string } = {}) {
  return [
    '---',
    `slug: ${slug}`,
    'title: Example',
    'term: example',
    'summary: An example.',
    'status: pending-owner',
    'generated-by: test-model',
    'generated-on: 2026-10-30',
    'sources:',
    '  - page: signal(7)',
    '    package: manpages 6.9.1-1',
    '    distros: debian, ubuntu',
    '    sections: DESCRIPTION',
    front,
    '---',
    body,
    '',
  ]
    .filter((line) => line !== '')
    .join('\n')
}

function build(files: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-concepts-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text)
  return buildConcepts(dir)
}

describe('build-concepts', () => {
  it('compiles the same bytes every time, whatever order the files were written in', () => {
    const a = build({ 'a.md': concept('a'), 'b.md': concept('b') })
    const b = build({ 'b.md': concept('b'), 'a.md': concept('a') })
    expect(serialize(a)).toBe(serialize(b))
  })

  it('writes the gitignored data file as the serialized build, ending in one newline', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bm-concepts-'))
    dirs.push(dir)
    writeFileSync(path.join(dir, 'example.md'), concept('example'))
    const out = path.join(dir, 'out.json')
    expect(writeConcepts(out, dir)).toBe(out)
    const text = readFileSync(out, 'utf8')
    expect(text).toBe(serialize(buildConcepts(dir)))
    expect(text.endsWith('}\n')).toBe(true)
    expect(JSON.parse(text).concepts.map((c: Concept) => c.slug)).toEqual(['example'])
  })

  it('leaves the data file on disk equal to a fresh build of content/concepts', () => {
    // pretest and prelint write it. A bare or watching vitest against a stale or missing file fails here: run `pnpm concepts:build`.
    expect(readFileSync(OUTPUT_FILE, 'utf8')).toBe(serialize(buildConcepts()))
  })

  it('pins the compiled output of the published explainers', () => {
    // A changed hash in a pull request means the published concept data changed: review the diff of
    // content/concepts and the parser. To update: `pnpm concepts:build`, then
    // `shasum -a 256 nextjs/lib/concepts.generated.json`, and paste the digest here.
    const sha256 = createHash('sha256').update(serialize(buildConcepts())).digest('hex')
    expect(sha256).toBe('7a2f62cb4fdaac53f974a33ded555d42a2d847afd42d089195e0c8dde5ab5ce6')
  })

  describe('writeConcepts', () => {
    function workDir(text = concept('example')) {
      const dir = mkdtempSync(path.join(tmpdir(), 'bm-concepts-'))
      dirs.push(dir)
      writeFileSync(path.join(dir, 'example.md'), text)
      const out = path.join(dir, 'out', 'out.json')
      mkdirSync(path.dirname(out))
      return { dir, out, files: () => readdirSync(path.dirname(out)) }
    }

    // Stats the open file, not its path, so the tests never check a path and then use it.
    function fdStat(file: string) {
      const fd = openSync(file, 'r')
      try {
        return fstatSync(fd)
      } finally {
        closeSync(fd)
      }
    }

    it('does not touch a file that already holds exactly these bytes', () => {
      const { dir, out, files } = workDir()
      writeConcepts(out, dir)
      const old = new Date('2020-01-01T00:00:00Z')
      utimesSync(out, old, old)
      const before = fdStat(out)
      writeConcepts(out, dir)
      const after = fdStat(out)
      expect(after.ino).toBe(before.ino)
      expect(after.mtimeMs).toBe(old.getTime())
      expect(files()).toEqual(['out.json'])
    })

    it('replaces a stale file by renaming a finished one over it, leaving no temp file', () => {
      const { dir, out, files } = workDir()
      writeFileSync(out, '{"concepts":[]}\n')
      const before = fdStat(out)
      writeConcepts(out, dir)
      expect(readFileSync(out, 'utf8')).toBe(serialize(buildConcepts(dir)))
      expect(fdStat(out).ino).not.toBe(before.ino)
      expect(files()).toEqual(['out.json'])
    })

    it('creates a missing file', () => {
      const { dir, out, files } = workDir()
      writeConcepts(out, dir)
      expect(readFileSync(out, 'utf8')).toBe(serialize(buildConcepts(dir)))
      expect(files()).toEqual(['out.json'])
    })

    it('leaves an existing file untouched and no temp file when the build fails', () => {
      const { dir, out, files } = workDir(concept('wrong'))
      writeFileSync(out, 'previous\n')
      expect(() => writeConcepts(out, dir)).toThrow('must match the file name')
      expect(readFileSync(out, 'utf8')).toBe('previous\n')
      expect(files()).toEqual(['out.json'])
    })

    it('removes its temp file when the write cannot complete', () => {
      const { dir, out, files } = workDir()
      mkdirSync(out) // a directory in the way: the final rename fails after the temp file is written
      expect(() => writeConcepts(out, dir)).toThrow()
      expect(files()).toEqual(['out.json'])
    })
  })

  it('stops with the file name when a source breaks the rules, so a build never ships half the data', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bm-concepts-'))
    dirs.push(dir)
    writeFileSync(path.join(dir, 'example.md'), concept('wrong'))
    const out = path.join(dir, 'out.json')
    expect(() => writeConcepts(out, dir)).toThrow('example.md: slug wrong must match the file name')
    expect(() => readFileSync(out)).toThrow()
  })

  it('publishes all twenty, each read by the model panel and skimmed by the owner', () => {
    // A change of status is a reviewed content change; update this list with it.
    const concepts = buildConcepts().concepts as Concept[]
    expect(concepts).toHaveLength(20)
    for (const concept of concepts) {
      expect(concept.status, concept.slug).toBe('approved')
      expect(concept.panelReview, concept.slug).toBe('GPT-6.1 Sol and Grok 4.7, 2026-10-30, corrections applied')
      expect(concept.ownerSkim, concept.slug).toBe('approved 2026-10-30')
    }
  })

  it('refuses approval without both reviews', () => {
    const approved = concept('example').replace('status: pending-owner', 'status: approved')
    expect(() => build({ 'example.md': approved })).toThrow('approved needs panel-review and owner-skim')
    expect(() => build({ 'example.md': approved.replace('generated-on: 2026-10-30', 'generated-on: 2026-10-30\npanel-review: panel') })).toThrow('owner-skim')
    expect(build({ 'example.md': approved.replace('generated-on: 2026-10-30', 'generated-on: 2026-10-30\npanel-review: panel\nowner-skim: approved') }).concepts[0].status).toBe('approved')
  })

  it('parses sources, citations, concept links, code spans, lists and fences into data', () => {
    const body = [
      `See kill(1) and \`kill(1)\`, the *default*, and [[other|the other one]]. ${WORDS}`,
      '',
      '- one',
      '  continued',
      '- two',
      '',
      '```',
      '<script>alert(1)</script>',
      '```',
    ].join('\n')
    const { concepts } = build({ 'example.md': concept('example', { body, front: 'aliases: Foo, bar\nreferences: signal(7)' }), 'other.md': concept('other') })
    const example = concepts[0] as unknown as Concept
    const paragraph = example.body[0] as Extract<ConceptBlock, { type: 'p' }>
    expect(example.sources).toEqual([{ page: { name: 'signal', section: '7' }, package: 'manpages 6.9.1-1', distros: ['debian', 'ubuntu'], sections: 'DESCRIPTION' }])
    expect(example.aliases).toEqual(['foo', 'bar'])
    expect(example.references).toEqual([{ name: 'signal', section: '7' }])
    expect(paragraph.inlines.slice(0, 6)).toEqual([
      { t: 'text', v: 'See ' },
      { t: 'man', name: 'kill', section: '1' },
      { t: 'text', v: ' and ' },
      { t: 'code', v: 'kill(1)' },
      { t: 'text', v: ', the ' },
      { t: 'em', v: 'default' },
    ])
    expect(paragraph.inlines).toContainEqual({ t: 'concept', slug: 'other', v: 'the other one' })
    expect(example.body[1]).toEqual({ type: 'ul', items: [[{ t: 'text', v: 'one continued' }], [{ t: 'text', v: 'two' }]] })
    expect(example.body[2]).toEqual({ type: 'pre', text: '<script>alert(1)</script>' })
  })

  it.each([
    ['a slug that is not the file name', concept('wrong'), 'must match the file name'],
    ['an unknown status', concept('example', { front: 'status: published' }), 'duplicate key status'],
    ['a link to a missing concept', concept('example', { body: `[[nowhere]] ${WORDS}` }), 'names no concept'],
    ['a body that is too short', concept('example', { body: 'Too short.' }), 'keep it between'],
    ['an unknown distro', concept('example').replace('debian, ubuntu', 'debian, gentoo'), 'unknown distro gentoo'],
    ['a bad citation', concept('example', { front: 'related: kill' }), 'expected a man page citation'],
    ['an unknown key', concept('example', { front: 'author: someone' }), 'unknown key author'],
  ])('rejects %s', (_, text, message) => {
    expect(() => build({ 'example.md': text })).toThrow(message)
  })

  it('rejects a status outside the review flow', () => {
    expect(() => build({ 'example.md': concept('example').replace('status: pending-owner', 'status: published') })).toThrow('status is one of')
  })
})
