import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { BlockNode, InlineNode } from '../../lib/docModel'
import { DocRenderer, SKIP_OFFSCREEN_MIN_BLOCKS } from './DocRenderer'
import { tServer } from '../../lib/i18n/testing'

const paragraph = (...inlines: InlineNode[]): BlockNode[] => [{ type: 'paragraph', inlines }]
const text = (value: string): InlineNode => ({ type: 'text', text: value })
const render = (blocks: BlockNode[]) => renderToStaticMarkup(<DocRenderer blocks={blocks} urlDistro={null} urlLang={null} t={tServer} />)

describe('DocRenderer long manuals', () => {
  it('defers only long unwrapped lists, keeping their anchors and prose in the HTML', () => {
    const item = { termInlines: [text('--file')], definitionBlocks: paragraph(text('Read the file.')) }
    const items = Array.from({ length: 10 }, (_, i) => ({ ...item, id: `flag-${i}` }))
    const list: BlockNode = { type: 'definition_list', items }
    const html = render([list])
    expect(html).toContain('<dl class="bm-long-list"')
    expect(html).toContain('<dt id="flag-0">--file</dt><dd><p>Read the file.</p></dd>')
    expect(render([{ ...list, items: items.slice(1) }])).not.toContain('bm-long-list')
    expect(render([{ type: 'list', ordered: false, items: [[list]] }])).not.toContain('bm-long-list')
    expect(render([{ type: 'list', ordered: true, items: items.map(it => it.definitionBlocks) }])).toContain('<ol class="bm-long-list"')
    expect(render([list, ...Array(SKIP_OFFSCREEN_MIN_BLOCKS).fill(paragraph(text('body'))[0])])).not.toContain('bm-long-list')
  })
})

it('emits ordinary text directly alongside formatted runs', () => {
  expect(render(paragraph(text('Use '), { type: 'code', text: '--file' }, text('.'))))
    .toContain('<p>Use <code>--file</code>.</p>')
})

describe('DocRenderer plain-text URLs', () => {
  it('links validated URLs in text and table cells as external links', () => {
    const html = render([
      ...paragraph(text('Report bugs at https://www.gnu.org/software/tar/. Not http://host/.')),
      { type: 'table', headers: ['Site'], rows: [['https://curl.se/docs/']] },
    ])
    expect(html).toContain('<a href="https://www.gnu.org/software/tar/" target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('<a href="https://curl.se/docs/"')
    expect(html).not.toContain('href="http://host/"')
    expect(html).toContain('</a><span>. Not http://host/.</span>')
  })

  it('does not nest links inside existing links', () => {
    const html = render(
      paragraph(
        { type: 'link', linkType: 'external', href: 'https://example.org/', inlines: [text('https://example.org/')] },
        { type: 'link', linkType: 'internal', href: '/man/curl/1', inlines: [text('see https://curl.se/')] },
      ),
    )
    expect(html.match(/<a /g)).toHaveLength(2)
  })
})

describe('DocRenderer printed addresses', () => {
  const link = (href: string, label: string) => render(paragraph({ type: 'link', linkType: 'external', href, inlines: [text(label)] }))

  it('marks an outside link whose text hides its address, so print sets the address after it', () => {
    expect(link('https://www.gnu.org/software/tar/manual/', 'the tar manual')).toContain('data-bm-print-url="true"')
  })

  it('leaves a link whose text is its address, with or without the scheme or a trailing slash', () => {
    for (const label of ['https://curl.se/docs/', 'curl.se/docs', 'HTTPS://CURL.SE/docs']) {
      expect(link('https://curl.se/docs/', label), label).not.toContain('data-bm-print-url')
    }
    expect(render(paragraph(text('See https://curl.se/docs/ for more.')))).not.toContain('data-bm-print-url')
  })
})

describe('DocRenderer cross-references', () => {
  const xref = paragraph({ type: 'link', linkType: 'internal', href: '/man/gzip/1', inlines: [text('gzip(1)')] })
  const hrefFor = (urlDistro: 'debian' | 'ubuntu' | null) =>
    renderToStaticMarkup(<DocRenderer blocks={xref} urlDistro={urlDistro} urlLang={null} t={tServer} />).match(/href="([^"]+)"/)?.[1]

  it("carries the page URL's distro, Debian included, and stays bare on a bare page", () => {
    expect(hrefFor(null)).toBe('/man/gzip/1')
    expect(hrefFor('debian')).toBe('/man/gzip/1?distro=debian')
    expect(hrefFor('ubuntu')).toBe('/man/gzip/1?distro=ubuntu')
  })
})
