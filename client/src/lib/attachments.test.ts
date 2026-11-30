import { describe, it, expect } from 'vitest'
import {
  ACCEPT_ATTRIBUTE,
  MAX_IMAGE_EDGE,
  attachmentImages,
  classifyFile,
  composeText,
  dataUrlBytes,
  documentFormatFor,
  fenceLanguage,
  fitWithin,
  inlineTextAttachment,
  toMessageContent,
  type Attachment,
} from './attachments'

/** What PlaygroundPage sends: the composed text plus its image data URIs. */
const contentFor = (text: string, attachments: Attachment[] = []) =>
  toMessageContent(composeText(text, attachments), attachmentImages(attachments))

const png = (name = 'shot.png'): Attachment => ({
  id: name, kind: 'image', name, dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
})

describe('classifyFile', () => {
  it('accepts the four image types the composer offers (by MIME or extension)', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(classifyFile({ name: 'a.bin', type })).toBe('image')
    }
    for (const name of ['a.png', 'b.jpg', 'c.jpeg', 'd.webp', 'e.gif']) {
      expect(classifyFile({ name, type: '' })).toBe('image')
    }
  })

  it('accepts PDF, Word, Excel, PowerPoint, OpenDocument, and RTF files as documents', () => {
    const cases: [string, string, string][] = [
      ['paper.pdf', 'application/pdf', 'pdf'],
      ['paper.pdf', '', 'pdf'],
      ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
      ['report.docx', 'application/octet-stream', 'docx'],
      ['book.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
      ['macro.xlsm', '', 'xlsx'],
      ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
      ['writer.odt', '', 'odt'],
      ['calc.ods', '', 'ods'],
      ['slides.odp', '', 'odp'],
      ['memo.rtf', 'application/rtf', 'rtf'],
    ]
    for (const [name, type, expectedFormat] of cases) {
      expect(classifyFile({ name, type })).toBe('document')
      expect(documentFormatFor({ name, type })).toBe(expectedFormat)
    }
  })

  it('includes office and PDF extensions in ACCEPT_ATTRIBUTE so OS file pickers show them', () => {
    for (const ext of ['.pdf', '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf', '.txt', '.csv']) {
      expect(ACCEPT_ATTRIBUTE).toContain(ext)
    }
  })

  it('accepts text and code files by extension even when the browser reports no MIME type', () => {
    for (const name of ['notes.txt', 'README.md', 'rows.csv', 'rows.tsv', 'body.json', 'server.log', 'app.py', 'query.sql', 'config.yaml']) {
      expect(classifyFile({ name, type: '' })).toBe('text')
    }
  })

  it('rejects unsupported binary archive and media formats', () => {
    expect(classifyFile({ name: 'archive.zip', type: 'application/zip' })).toBeNull()
    expect(classifyFile({ name: 'clip.mp4', type: 'video/mp4' })).toBeNull()
    expect(classifyFile({ name: 'installer.exe', type: 'application/octet-stream' })).toBeNull()
  })
})

describe('fitWithin', () => {
  it('never scales up', () => {
    expect(fitWithin(320, 200)).toEqual({ width: 320, height: 200 })
  })

  it('caps the longest edge and preserves the aspect ratio', () => {
    expect(fitWithin(4000, 2000)).toEqual({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE / 2 })
    expect(fitWithin(2000, 4000)).toEqual({ width: MAX_IMAGE_EDGE / 2, height: MAX_IMAGE_EDGE })
  })
})

describe('inlineTextAttachment', () => {
  it('labels the block with the filename and a language hint', () => {
    expect(fenceLanguage('rows.csv')).toBe('csv')
    expect(fenceLanguage('report.docx')).toBe('markdown')
    expect(fenceLanguage('sheet.xlsx')).toBe('csv')
    expect(fenceLanguage('paper.pdf')).toBe('text')
    expect(inlineTextAttachment('rows.csv', 'a,b\n1,2')).toBe('rows.csv:\n```csv\na,b\n1,2\n```')
  })

  it('widens the fence so a markdown file cannot break out of it', () => {
    const inlined = inlineTextAttachment('doc.md', 'text\n```js\ncode()\n```')
    expect(inlined.startsWith('doc.md:\n````markdown\n')).toBe(true)
    expect(inlined.endsWith('\n````')).toBe(true)
  })
})

describe('message content', () => {
  it('stays a plain string when nothing is attached', () => {
    expect(contentFor('hello')).toBe('hello')
    expect(contentFor('hello', [])).toBe('hello')
  })

  it('inlines text and document files into the string, still without an array envelope', () => {
    expect(contentFor('summarize', [
      { id: '1', kind: 'text', name: 'notes.txt', text: 'line one' },
      { id: '2', kind: 'document', name: 'report.pdf', text: 'pdf text' },
    ])).toBe('summarize\n\nnotes.txt:\n```text\nline one\n```\n\nreport.pdf:\n```text\npdf text\n```')
  })

  it('emits the OpenAI multimodal array once an image is attached', () => {
    expect(contentFor('what is this?', [png()])).toEqual([
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ])
  })

  it('omits the text part when the message is images only', () => {
    expect(contentFor('   ', [png()])).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ])
  })

  it('keeps every image, in attach order, alongside inlined text and document files', () => {
    const content = contentFor('compare', [
      png('a.png'),
      { id: 't', kind: 'text', name: 'notes.md', text: 'ctx' },
      { id: 'd', kind: 'document', name: 'ventas.xlsx', text: '### Sheet: Q1\nMes,Total\nEne,100' },
      png('b.png'),
    ]) as Exclude<ReturnType<typeof contentFor>, string>
    expect(content.map(p => p.type)).toEqual(['text', 'image_url', 'image_url'])
    expect((content[0] as { text: string }).text).toContain('notes.md:\n```markdown\nctx\n```')
    expect((content[0] as { text: string }).text).toContain('ventas.xlsx:\n```csv\n### Sheet: Q1\nMes,Total\nEne,100\n```')
  })

  it('drops images that never finished encoding', () => {
    expect(contentFor('hi', [{ id: 'x', kind: 'image', name: 'x.png' }])).toBe('hi')
  })

  it('rebuilds history turns from the stored text + image URIs', () => {
    // How PlaygroundPage replays earlier turns: the transcript keeps the text
    // and the data URIs, and the request envelope is rebuilt from them.
    expect(toMessageContent('earlier turn', ['data:image/jpeg;base64,zz'])).toEqual([
      { type: 'text', text: 'earlier turn' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,zz' } },
    ])
    expect(toMessageContent('plain turn')).toBe('plain turn')
  })
})

describe('dataUrlBytes', () => {
  it('measures the decoded payload, not the URI', () => {
    // 4 base64 chars per 3 bytes; the "data:...;base64," prefix is excluded.
    expect(dataUrlBytes(`data:image/png;base64,${'A'.repeat(400)}`)).toBe(300)
  })
})
