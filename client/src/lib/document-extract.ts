// Browser- and Node-safe text extraction for binary office/PDF documents.
//
// Supported formats:
//   - PDF (.pdf) via lazy-loaded pdfjs-dist (same-origin Vite worker, no eval)
//   - Word (.docx) via fflate + OOXML walker (headings, paragraphs, tables, notes)
//   - Excel (.xlsx, .xlsm) via fflate + OOXML sheet parser (shared strings, dates, CSV)
//   - PowerPoint (.pptx) via fflate + slide/notes extractor
//   - OpenDocument (.odt, .ods, .odp) via fflate + content.xml extractor
//   - Rich Text (.rtf) via lightweight pure-TS RTF stripper
//
// Everything runs without DOMParser so the module is directly unit-testable in
// Vitest's default Node environment while staying lightweight and CSP-compliant
// in production (`default-src 'self'; script-src 'self'`).

import { unzipSync, type Unzipped } from 'fflate'

/** Maximum raw binary file size accepted for document extraction (15 MB). */
export const MAX_DOCUMENT_BYTES = 15_000_000
/** Maximum characters emitted into the prompt from one extracted document. */
export const MAX_EXTRACTED_CHARS = 120_000

const MAX_ZIP_ENTRY_BYTES = 20_000_000
const MAX_ZIP_TOTAL_BYTES = 40_000_000
const MAX_ODS_REPEAT = 200

export type DocumentFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'odt' | 'ods' | 'odp' | 'rtf'

export type DocumentExtractErrorReason = 'too-large' | 'empty' | 'unreadable' | 'unsupported'

export class DocumentExtractError extends Error {
  reason: DocumentExtractErrorReason

  constructor(reason: DocumentExtractErrorReason, message?: string) {
    super(message ?? reason)
    this.reason = reason
  }
}

export interface ExtractedDocument {
  text: string
  truncated: boolean
  format: DocumentFormat
}

const utf8Decoder = new TextDecoder('utf-8')

// ── Shared text / XML utilities ─────────────────────────────────────────────

export function decodeXmlEntities(input: string): string {
  if (!input.includes('&')) return input
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: {
        const isHex = entity.startsWith('#x') || entity.startsWith('#X')
        const code = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10)
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
        try {
          return String.fromCodePoint(code)
        } catch {
          return match
        }
      }
    }
  })
}

function getAttr(attrs: string, name: string): string | undefined {
  // Match either exact attribute name or namespace-prefixed (e.g. r:id, w:val)
  const re = new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
  const m = re.exec(attrs)
  if (!m) return undefined
  return decodeXmlEntities(m[1] ?? m[2] ?? '')
}

function stripTags(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, ''))
}

function finalizeText(
  raw: string,
  format: DocumentFormat,
  extraNote?: string,
  maxChars = MAX_EXTRACTED_CHARS,
): ExtractedDocument {
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (!normalized) {
    throw new DocumentExtractError('empty')
  }

  if (normalized.length <= maxChars && !extraNote) {
    return { text: normalized, truncated: false, format }
  }

  let cut = normalized.slice(0, maxChars)
  if (normalized.length > maxChars) {
    const lastNewline = cut.lastIndexOf('\n')
    if (lastNewline > maxChars * 0.7) {
      cut = cut.slice(0, lastNewline)
    }
  }
  const suffix = extraNote
    ?? `[... truncated at ${maxChars.toLocaleString('en-US')} characters to fit model context limits ...]`
  return {
    text: `${cut.trimEnd()}\n\n${suffix}`,
    truncated: true,
    format,
  }
}

function safeUnzip(bytes: Uint8Array, wantEntry: (name: string) => boolean): Unzipped {
  let totalInflated = 0
  try {
    return unzipSync(bytes, {
      filter(file) {
        if (!wantEntry(file.name)) return false
        if (file.originalSize > MAX_ZIP_ENTRY_BYTES) {
          throw new DocumentExtractError('too-large')
        }
        totalInflated += file.originalSize
        if (totalInflated > MAX_ZIP_TOTAL_BYTES) {
          throw new DocumentExtractError('too-large')
        }
        return true
      },
    })
  } catch (err) {
    if (err instanceof DocumentExtractError) throw err
    throw new DocumentExtractError('unreadable')
  }
}

function readZipXml(entries: Unzipped, name: string): string | null {
  const buf = entries[name]
  return buf ? utf8Decoder.decode(buf) : null
}

function naturalNumberSuffix(path: string): number {
  const m = /(\d+)(?:\.[^.]+)?$/.exec(path)
  return m ? Number.parseInt(m[1]!, 10) : 0
}

function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

// ── Word (.docx) ────────────────────────────────────────────────────────────

function extractWordParagraph(pXml: string): string {
  let headingPrefix = ''
  const styleMatch = /<w:pStyle\b([^>]*)\/?>/.exec(pXml)
  if (styleMatch) {
    const val = (getAttr(styleMatch[1]!, 'w:val') ?? '').toLowerCase()
    const levelMatch = /(?:heading|t[ií]tulo|titre|berschrift)\s*(\d)/.exec(val)
    if (levelMatch) {
      const level = Math.min(6, Math.max(1, Number.parseInt(levelMatch[1]!, 10)))
      headingPrefix = `${'#'.repeat(level)} `
    } else if (val === 'title' || val === 'titulo' || val === 'título') {
      headingPrefix = '# '
    }
  }

  let out = ''
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/?>/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      out += decodeXmlEntities(m[1])
    } else if (m[2] === 'tab') {
      out += '\t'
    } else {
      out += '\n'
    }
  }
  const trimmed = out.trim()
  return trimmed ? `${headingPrefix}${trimmed}` : ''
}

function extractWordTable(tblXml: string): string {
  const rows: string[][] = []
  const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g
  let rm: RegExpExecArray | null
  while ((rm = rowRe.exec(tblXml)) !== null) {
    const cells: string[] = []
    const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g
    let cm: RegExpExecArray | null
    while ((cm = cellRe.exec(rm[1]!)) !== null) {
      const parts: string[] = []
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
      let pm: RegExpExecArray | null
      while ((pm = pRe.exec(cm[1]!)) !== null) {
        const text = extractWordParagraph(pm[1]!)
        if (text) parts.push(text)
      }
      cells.push(escapeMarkdownCell(parts.join(' ')))
    }
    if (cells.some(c => c.length > 0)) rows.push(cells)
  }
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map(r => r.length))
  const pad = (r: string[]) => [...r, ...Array<string>(Math.max(0, colCount - r.length)).fill('')]
  const header = `| ${pad(rows[0]!).join(' | ')} |`
  const sep = `| ${Array<string>(colCount).fill('---').join(' | ')} |`
  const body = rows.slice(1).map(r => `| ${pad(r).join(' | ')} |`)
  return [header, sep, ...body].join('\n')
}

function extractWordBody(xml: string): string {
  // Walk top-level <w:p> and <w:tbl> blocks in document order without regex
  // backtracking across nested tables.
  const bodyStart = xml.indexOf('<w:body')
  const bodySlice = bodyStart === -1 ? xml : xml.slice(bodyStart)
  const blocks: string[] = []
  const tagRe = /<(\/?)w:(tbl|p)\b[^>]*(\/?)>/g
  let tblDepth = 0
  let tblStart = -1
  let pDepth = 0
  let pStart = -1
  let m: RegExpExecArray | null

  while ((m = tagRe.exec(bodySlice)) !== null) {
    const isClose = m[1] === '/'
    const name = m[2]
    const isSelfClose = m[3] === '/'

    if (name === 'tbl') {
      if (isSelfClose) continue
      if (!isClose) {
        if (tblDepth === 0) tblStart = m.index
        tblDepth++
      } else if (tblDepth > 0) {
        tblDepth--
        if (tblDepth === 0 && tblStart >= 0) {
          const tableMd = extractWordTable(bodySlice.slice(tblStart, m.index + m[0].length))
          if (tableMd) blocks.push(tableMd)
          tblStart = -1
        }
      }
      continue
    }

    if (name === 'p' && tblDepth === 0) {
      if (isSelfClose) continue
      if (!isClose) {
        if (pDepth === 0) pStart = m.index + m[0].length
        pDepth++
      } else if (pDepth > 0) {
        pDepth--
        if (pDepth === 0 && pStart >= 0) {
          const para = extractWordParagraph(bodySlice.slice(pStart, m.index))
          if (para) blocks.push(para)
          pStart = -1
        }
      }
    }
  }

  return blocks.join('\n\n')
}

export function extractDocx(bytes: Uint8Array, maxChars = MAX_EXTRACTED_CHARS): ExtractedDocument {
  const entries = safeUnzip(bytes, name =>
    name === 'word/document.xml'
    || name === 'word/footnotes.xml'
    || name === 'word/endnotes.xml'
    || /^word\/(?:header|footer)\d+\.xml$/i.test(name),
  )

  const docXml = readZipXml(entries, 'word/document.xml')
  if (!docXml) throw new DocumentExtractError('unreadable')

  const sections: string[] = []
  const mainBody = extractWordBody(docXml)
  if (mainBody) sections.push(mainBody)

  for (const extraName of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const extraXml = readZipXml(entries, extraName)
    if (!extraXml) continue
    const notes: string[] = []
    const noteRe = /<w:(?:footnote|endnote)\b([^>]*)>([\s\S]*?)<\/w:(?:footnote|endnote)>/g
    let nm: RegExpExecArray | null
    while ((nm = noteRe.exec(extraXml)) !== null) {
      const type = getAttr(nm[1]!, 'w:type')
      if (type === 'separator' || type === 'continuationSeparator') continue
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
      const noteParts: string[] = []
      let pm: RegExpExecArray | null
      while ((pm = pRe.exec(nm[2]!)) !== null) {
        const t = extractWordParagraph(pm[1]!)
        if (t) noteParts.push(t)
      }
      if (noteParts.length > 0) notes.push(noteParts.join(' '))
    }
    if (notes.length > 0) {
      sections.push(`---\n${notes.join('\n')}`)
    }
  }

  return finalizeText(sections.join('\n\n'), 'docx', undefined, maxChars)
}

// ── Excel (.xlsx / .xlsm) ───────────────────────────────────────────────────

function columnLettersToIndex(letters: string): number {
  let index = 0
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64)
  }
  return index - 1
}

function isBuiltInExcelDateFmt(id: number): boolean {
  return (id >= 14 && id <= 22) || (id >= 45 && id <= 47)
}

function looksLikeExcelDateFormat(code: string): boolean {
  // Strip quoted literals and bracketed locale/color tokens before checking.
  const stripped = code
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .toLowerCase()
  if (/[#0?]/.test(stripped)) return false
  return /[ymd]/.test(stripped) || /h.*s/.test(stripped)
}

function parseXlsxDateStyles(stylesXml: string | null): Set<number> {
  const dateStyleIndices = new Set<number>()
  if (!stylesXml) return dateStyleIndices

  const customDateFmtIds = new Set<number>()
  const numFmtRe = /<numFmt\b([^>]*)\/?>/g
  let m: RegExpExecArray | null
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const id = Number.parseInt(getAttr(m[1]!, 'numFmtId') ?? '', 10)
    const code = getAttr(m[1]!, 'formatCode') ?? ''
    if (Number.isFinite(id) && looksLikeExcelDateFormat(code)) {
      customDateFmtIds.add(id)
    }
  }

  const xfsMatch = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)
  if (!xfsMatch) return dateStyleIndices

  const xfRe = /<xf\b([^>]*)(?:\/>|>[\s\S]*?<\/xf>)/g
  let idx = 0
  while ((m = xfRe.exec(xfsMatch[1]!)) !== null) {
    const numFmtId = Number.parseInt(getAttr(m[1]!, 'numFmtId') ?? '', 10)
    if (Number.isFinite(numFmtId) && (isBuiltInExcelDateFmt(numFmtId) || customDateFmtIds.has(numFmtId))) {
      dateStyleIndices.add(idx)
    }
    idx++
  }

  return dateStyleIndices
}

function formatExcelSerialDate(serial: number, date1904: boolean): string {
  // Excel 1900 system starts at 1899-12-30 (accounts for 1900 leap-year bug);
  // Excel 1904 (Mac) starts at 1904-01-01.
  const epochDays = date1904 ? 24107 : 25569
  const utcMs = Math.round((serial - epochDays) * 86_400_000)
  const d = new Date(utcMs)
  if (Number.isNaN(d.getTime())) return String(serial)
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0')
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const frac = Math.abs(serial % 1)
  if (frac > 1e-6) {
    const hh = String(d.getUTCHours()).padStart(2, '0')
    const mi = String(d.getUTCMinutes()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
  }
  return `${yyyy}-${mm}-${dd}`
}

function parseSharedStrings(xml: string | null): string[] {
  if (!xml) return []
  const strings: string[] = []
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let sm: RegExpExecArray | null
  while ((sm = siRe.exec(xml)) !== null) {
    // Drop phonetic guides (<rPh>...</rPh>) so CJK ruby text isn't duplicated.
    const body = sm[1]!.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '')
    let text = ''
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
    let tm: RegExpExecArray | null
    while ((tm = tRe.exec(body)) !== null) {
      text += decodeXmlEntities(tm[1]!)
    }
    strings.push(text)
  }
  return strings
}

function resolveXlsxSheets(entries: Unzipped): { sheets: { name: string; path: string }[]; date1904: boolean } {
  const workbookXml = readZipXml(entries, 'xl/workbook.xml')
  const relsXml = readZipXml(entries, 'xl/_rels/workbook.xml.rels')
  const date1904 = workbookXml ? /<workbookPr\b[^>]*date1904\s*=\s*"(?:1|true)"/i.test(workbookXml) : false

  const relTargets = new Map<string, string>()
  if (relsXml) {
    const relRe = /<Relationship\b([^>]*)\/?>/g
    let rm: RegExpExecArray | null
    while ((rm = relRe.exec(relsXml)) !== null) {
      const id = getAttr(rm[1]!, 'Id')
      const target = getAttr(rm[1]!, 'Target')
      if (!id || !target) continue
      const normalized = target.replace(/\\/g, '/').replace(/^\/+/, '')
      relTargets.set(id, normalized.startsWith('xl/') ? normalized : `xl/${normalized}`)
    }
  }

  const sheets: { name: string; path: string }[] = []
  if (workbookXml) {
    const sheetRe = /<sheet\b([^>]*)\/?>/g
    let sm: RegExpExecArray | null
    while ((sm = sheetRe.exec(workbookXml)) !== null) {
      const name = getAttr(sm[1]!, 'name') ?? `Sheet ${sheets.length + 1}`
      const relId = getAttr(sm[1]!, 'r:id') ?? getAttr(sm[1]!, 'id')
      const target = relId ? relTargets.get(relId) : undefined
      if (target && entries[target]) {
        sheets.push({ name, path: target })
      }
    }
  }

  if (sheets.length === 0) {
    const fallbackPaths = Object.keys(entries)
      .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => naturalNumberSuffix(a) - naturalNumberSuffix(b))
    for (let i = 0; i < fallbackPaths.length; i++) {
      sheets.push({ name: `Sheet ${i + 1}`, path: fallbackPaths[i]! })
    }
  }

  return { sheets, date1904 }
}

export function extractXlsx(bytes: Uint8Array, maxChars = MAX_EXTRACTED_CHARS): ExtractedDocument {
  const entries = safeUnzip(bytes, name =>
    name === 'xl/workbook.xml'
    || name === 'xl/_rels/workbook.xml.rels'
    || name === 'xl/sharedStrings.xml'
    || name === 'xl/styles.xml'
    || /^xl\/worksheets\/[^/]+\.xml$/i.test(name),
  )

  const { sheets, date1904 } = resolveXlsxSheets(entries)
  if (sheets.length === 0) throw new DocumentExtractError('unreadable')

  const sharedStrings = parseSharedStrings(readZipXml(entries, 'xl/sharedStrings.xml'))
  const dateStyles = parseXlsxDateStyles(readZipXml(entries, 'xl/styles.xml'))

  const outputParts: string[] = []
  let charCount = 0
  let hitBudget = false

  for (const sheet of sheets) {
    if (hitBudget) break
    const sheetXml = readZipXml(entries, sheet.path)
    if (!sheetXml) continue

    const rows: string[] = []
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    let rm: RegExpExecArray | null

    while ((rm = rowRe.exec(sheetXml)) !== null) {
      const cells: string[] = []
      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g
      let cm: RegExpExecArray | null
      let nextCol = 0

      while ((cm = cellRe.exec(rm[1]!)) !== null) {
        const attrs = cm[1]!
        const inner = cm[2] ?? ''
        const ref = getAttr(attrs, 'r')
        const lettersMatch = ref ? /^([A-Z]+)/i.exec(ref) : null
        const colIdx = lettersMatch ? columnLettersToIndex(lettersMatch[1]!.toUpperCase()) : nextCol
        nextCol = colIdx + 1

        if (colIdx < 0 || colIdx > 2000) continue
        while (cells.length <= colIdx) cells.push('')

        const cellType = getAttr(attrs, 't') ?? ''
        const styleIdx = Number.parseInt(getAttr(attrs, 's') ?? '', 10)

        let value = ''
        if (cellType === 'inlineStr') {
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g
          let tm: RegExpExecArray | null
          while ((tm = tRe.exec(inner)) !== null) {
            value += decodeXmlEntities(tm[1]!)
          }
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]!) : ''
          if (cellType === 's') {
            const idx = Number.parseInt(rawVal, 10)
            value = Number.isFinite(idx) ? (sharedStrings[idx] ?? '') : ''
          } else if (cellType === 'b') {
            value = rawVal === '1' ? 'TRUE' : rawVal === '0' ? 'FALSE' : rawVal
          } else if (cellType === 'str' || cellType === 'e') {
            value = rawVal
          } else if (rawVal !== '') {
            const num = Number(rawVal)
            if (Number.isFinite(num) && Number.isFinite(styleIdx) && dateStyles.has(styleIdx) && num > 0 && num < 2_958_466) {
              value = formatExcelSerialDate(num, date1904)
            } else {
              value = rawVal
            }
          }
        }

        cells[colIdx] = value
      }

      while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
      if (cells.length === 0 || cells.every(c => c.trim() === '')) continue

      const line = cells.map(csvCell).join(',')
      rows.push(line)
      charCount += line.length + 1
      if (charCount > maxChars + 2000) {
        hitBudget = true
        break
      }
    }

    if (rows.length > 0) {
      outputParts.push(`### Sheet: ${sheet.name}\n${rows.join('\n')}`)
    }
  }

  return finalizeText(
    outputParts.join('\n\n'),
    'xlsx',
    hitBudget ? `[... spreadsheet truncated at ${maxChars.toLocaleString('en-US')} characters to fit model context limits ...]` : undefined,
    maxChars,
  )
}

// ── PowerPoint (.pptx) ──────────────────────────────────────────────────────

function extractDrawingParagraphs(xml: string): string {
  const lines: string[] = []
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
  let pm: RegExpExecArray | null
  while ((pm = pRe.exec(xml)) !== null) {
    let line = ''
    const tokRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/?>/g
    let tm: RegExpExecArray | null
    while ((tm = tokRe.exec(pm[1]!)) !== null) {
      if (tm[1] !== undefined) line += decodeXmlEntities(tm[1])
      else line += '\n'
    }
    const trimmed = line.trim()
    if (trimmed) lines.push(trimmed)
  }
  return lines.join('\n')
}

export function extractPptx(bytes: Uint8Array, maxChars = MAX_EXTRACTED_CHARS): ExtractedDocument {
  const entries = safeUnzip(bytes, name =>
    /^ppt\/slides\/slide\d+\.xml$/i.test(name)
    || /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(name),
  )

  const slidePaths = Object.keys(entries)
    .filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => naturalNumberSuffix(a) - naturalNumberSuffix(b))

  if (slidePaths.length === 0) throw new DocumentExtractError('unreadable')

  const slides: string[] = []
  for (const slidePath of slidePaths) {
    const num = naturalNumberSuffix(slidePath)
    const slideXml = readZipXml(entries, slidePath)
    if (!slideXml) continue
    const text = extractDrawingParagraphs(slideXml)
    const notesXml = readZipXml(entries, `ppt/notesSlides/notesSlide${num}.xml`)
    const notesText = notesXml ? extractDrawingParagraphs(notesXml) : ''
    const parts: string[] = []
    if (text) parts.push(text)
    if (notesText && notesText !== String(num)) parts.push(`[Notes]: ${notesText}`)
    if (parts.length > 0) {
      slides.push(`--- Slide ${num} ---\n${parts.join('\n\n')}`)
    }
  }

  return finalizeText(slides.join('\n\n'), 'pptx', undefined, maxChars)
}

// ── OpenDocument (.odt / .ods / .odp) ───────────────────────────────────────

function extractOds(contentXml: string, maxChars: number): ExtractedDocument {
  const sheets: string[] = []
  const tableRe = /<table:table\b([^>]*)>([\s\S]*?)<\/table:table>/g
  let tm: RegExpExecArray | null
  let charCount = 0
  let hitBudget = false

  while ((tm = tableRe.exec(contentXml)) !== null && !hitBudget) {
    const sheetName = getAttr(tm[1]!, 'table:name') ?? `Sheet ${sheets.length + 1}`
    const rows: string[] = []
    const rowRe = /<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/g
    let rm: RegExpExecArray | null

    while ((rm = rowRe.exec(tm[2]!)) !== null) {
      const cells: string[] = []
      const cellRe = /<table:(?:table-cell|covered-table-cell)\b([^>]*)(?:\/>|>([\s\S]*?)<\/table:(?:table-cell|covered-table-cell)>)/g
      let cm: RegExpExecArray | null
      while ((cm = cellRe.exec(rm[1]!)) !== null) {
        const repeatRaw = Number.parseInt(getAttr(cm[1]!, 'table:number-columns-repeated') ?? '1', 10)
        const repeat = Number.isFinite(repeatRaw) && repeatRaw > 0 ? Math.min(repeatRaw, MAX_ODS_REPEAT) : 1
        const inner = cm[2] ?? ''
        const paras: string[] = []
        const pRe = /<text:p\b[^>]*>([\s\S]*?)<\/text:p>/g
        let pm: RegExpExecArray | null
        while ((pm = pRe.exec(inner)) !== null) {
          const val = stripTags(pm[1]!).trim()
          if (val) paras.push(val)
        }
        const cellVal = paras.join(' ')
        // Don't expand huge trailing empty column runs.
        if (!cellVal && repeatRaw > 20) break
        for (let r = 0; r < repeat; r++) cells.push(cellVal)
      }
      while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
      if (cells.length === 0 || cells.every(c => c.trim() === '')) continue
      const line = cells.map(csvCell).join(',')
      rows.push(line)
      charCount += line.length + 1
      if (charCount > maxChars + 2000) {
        hitBudget = true
        break
      }
    }

    if (rows.length > 0) {
      sheets.push(`### Sheet: ${sheetName}\n${rows.join('\n')}`)
    }
  }

  return finalizeText(
    sheets.join('\n\n'),
    'ods',
    hitBudget ? `[... spreadsheet truncated at ${maxChars.toLocaleString('en-US')} characters to fit model context limits ...]` : undefined,
    maxChars,
  )
}

function extractOdfTextBlocks(xml: string): string {
  const blocks: string[] = []
  const blockRe = /<text:(h|p)\b([^>]*)>([\s\S]*?)<\/text:\1>/g
  let m: RegExpExecArray | null
  while ((m = blockRe.exec(xml)) !== null) {
    const tag = m[1]
    const body = m[3]!
      .replace(/<text:tab\b[^>]*\/?>/g, '\t')
      .replace(/<text:line-break\b[^>]*\/?>/g, '\n')
      .replace(/<text:s\b([^>]*)\/?>/g, (_all, a: string) => {
        const count = Number.parseInt(getAttr(a, 'text:c') ?? '1', 10)
        return ' '.repeat(Number.isFinite(count) && count > 0 ? Math.min(count, 20) : 1)
      })
    const text = stripTags(body).trim()
    if (!text) continue
    if (tag === 'h') {
      const lvl = Number.parseInt(getAttr(m[2]!, 'text:outline-level') ?? '1', 10)
      const hashes = '#'.repeat(Number.isFinite(lvl) ? Math.min(6, Math.max(1, lvl)) : 1)
      blocks.push(`${hashes} ${text}`)
    } else {
      blocks.push(text)
    }
  }
  return blocks.join('\n\n')
}

export function extractOpenDocument(
  bytes: Uint8Array,
  format: 'odt' | 'ods' | 'odp',
  maxChars = MAX_EXTRACTED_CHARS,
): ExtractedDocument {
  const entries = safeUnzip(bytes, name => name === 'content.xml')
  const contentXml = readZipXml(entries, 'content.xml')
  if (!contentXml) throw new DocumentExtractError('unreadable')

  if (format === 'ods') return extractOds(contentXml, maxChars)

  if (format === 'odp') {
    const slides: string[] = []
    const pageRe = /<draw:page\b([^>]*)>([\s\S]*?)<\/draw:page>/g
    let pm: RegExpExecArray | null
    let n = 0
    while ((pm = pageRe.exec(contentXml)) !== null) {
      n++
      const text = extractOdfTextBlocks(pm[2]!)
      if (text) slides.push(`--- Slide ${n} ---\n${text}`)
    }
    return finalizeText(slides.join('\n\n'), 'odp', undefined, maxChars)
  }

  return finalizeText(extractOdfTextBlocks(contentXml), 'odt', undefined, maxChars)
}

// ── Rich Text Format (.rtf) ─────────────────────────────────────────────────

const IGNORED_RTF_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header',
  'footer', 'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf',
  'listtable', 'listoverridetable', 'revtbl', 'rsidtbl', 'mmathPr', 'themedata',
  'colorschememapping', 'latentstyles', 'datastore', 'xmlnstbl',
])

const win1252Decoder = new TextDecoder('windows-1252')

export function extractRtf(bytes: Uint8Array, maxChars = MAX_EXTRACTED_CHARS): ExtractedDocument {
  const src = new TextDecoder('latin1').decode(bytes)
  if (!src.trimStart().startsWith('{\\rtf')) {
    throw new DocumentExtractError('unreadable')
  }

  const stack: { uc: number; skip: boolean }[] = []
  let uc = 1
  let skip = false
  let skipChars = 0
  let out = ''
  let i = 0

  while (i < src.length) {
    const ch = src[i]!
    if (ch === '{') {
      stack.push({ uc, skip })
      i++
      continue
    }
    if (ch === '}') {
      const prev = stack.pop()
      if (prev) {
        uc = prev.uc
        skip = prev.skip
      }
      i++
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (ch === '\\') {
      i++
      if (i >= src.length) break
      const next = src[i]!
      if (next === '\\' || next === '{' || next === '}') {
        if (!skip && skipChars === 0) out += next
        else if (skipChars > 0) skipChars--
        i++
        continue
      }
      if (next === '*') {
        skip = true
        i++
        continue
      }
      if (next === '~') {
        if (!skip) out += ' '
        i++
        continue
      }
      if (next === '_') {
        if (!skip) out += '-'
        i++
        continue
      }
      if (next === '\'') {
        const hex = src.slice(i + 1, i + 3)
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (skipChars > 0) {
            skipChars--
          } else if (!skip) {
            out += win1252Decoder.decode(new Uint8Array([Number.parseInt(hex, 16)]))
          }
          i += 3
          continue
        }
        i++
        continue
      }
      if (next === '\r' || next === '\n') {
        if (!skip) out += '\n'
        i++
        continue
      }

      // Control word: ASCII letters followed by optional signed numeric parameter
      const wordMatch = /^([a-zA-Z]+)(-?\d+)? ?/.exec(src.slice(i))
      if (!wordMatch) {
        i++
        continue
      }
      const word = wordMatch[1]!
      const param = wordMatch[2] !== undefined ? Number.parseInt(wordMatch[2], 10) : undefined
      i += wordMatch[0].length

      if (IGNORED_RTF_DESTINATIONS.has(word)) {
        skip = true
      } else if (word === 'uc' && param !== undefined && param >= 0) {
        uc = param
      } else if (word === 'u' && param !== undefined) {
        const code = param < 0 ? param + 65536 : param
        if (!skip) out += String.fromCharCode(code)
        skipChars = uc
      } else if (!skip) {
        if (word === 'par' || word === 'line') out += '\n'
        else if (word === 'tab') out += '\t'
        else if (word === 'emdash') out += '—'
        else if (word === 'endash') out += '–'
        else if (word === 'lquote') out += '‘'
        else if (word === 'rquote') out += '’'
        else if (word === 'ldblquote') out += '“'
        else if (word === 'rdblquote') out += '”'
        else if (word === 'bullet') out += '•'
      }
      continue
    }

    if (skipChars > 0) {
      skipChars--
    } else if (!skip) {
      out += ch
    }
    i++
  }

  return finalizeText(out, 'rtf', undefined, maxChars)
}

// ── PDF (.pdf) ──────────────────────────────────────────────────────────────

let pdfWorkerConfigured = false

async function loadPdfJs() {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // In the browser, point PDF.js at our Vite-emitted same-origin worker asset
  // so it satisfies the server's strict CSP (`default-src 'self'; script-src 'self'`).
  if (!pdfWorkerConfigured && typeof window !== 'undefined') {
    const workerModule = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
    pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default
    pdfWorkerConfigured = true
  }
  return pdfjs
}

interface PdfTextItem {
  str: string
  hasEOL?: boolean
  transform?: number[]
}

function pageItemsToText(items: unknown[]): string {
  const lines: string[] = []
  let currentLine = ''
  let lastY: number | null = null

  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || !('str' in raw)) continue
    const item = raw as PdfTextItem
    const text = item.str
    const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number'
      ? item.transform[5]
      : null

    if (y !== null && lastY !== null && Math.abs(y - lastY) > 4 && currentLine.trim()) {
      lines.push(currentLine.trimEnd())
      currentLine = ''
    }

    if (text) {
      if (currentLine && !currentLine.endsWith(' ') && !text.startsWith(' ')) {
        currentLine += ' '
      }
      currentLine += text
    }

    if (item.hasEOL) {
      lines.push(currentLine.trimEnd())
      currentLine = ''
      lastY = null
    } else if (y !== null) {
      lastY = y
    }
  }

  if (currentLine.trim()) lines.push(currentLine.trimEnd())
  return lines.join('\n').trim()
}

export async function extractPdf(bytes: Uint8Array, maxChars = MAX_EXTRACTED_CHARS): Promise<ExtractedDocument> {
  const pdfjs = await loadPdfJs()
  // Clone the buffer because PDF.js transfers the underlying ArrayBuffer to its worker.
  const loadingTask = pdfjs.getDocument({
    data: bytes.slice(),
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  })

  let pdf: Awaited<typeof loadingTask.promise> | null = null
  try {
    pdf = await loadingTask.promise
    const totalPages = pdf.numPages
    const pages: string[] = []
    let charCount = 0
    let truncatedAtPage: number | null = null

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const page = await pdf.getPage(pageNum)
      try {
        const content = await page.getTextContent()
        const pageText = pageItemsToText(content.items)
        if (pageText) {
          const block = totalPages > 1 ? `--- Page ${pageNum} ---\n${pageText}` : pageText
          pages.push(block)
          charCount += block.length + 2
        }
      } finally {
        page.cleanup()
      }

      if (charCount > maxChars && pageNum < totalPages) {
        truncatedAtPage = pageNum
        break
      }
    }

    const extraNote = truncatedAtPage !== null
      ? `[... truncated after page ${truncatedAtPage} of ${totalPages} at ${maxChars.toLocaleString('en-US')} characters to fit model context limits ...]`
      : undefined
    return finalizeText(pages.join('\n\n'), 'pdf', extraNote, maxChars)
  } catch (err) {
    if (err instanceof DocumentExtractError) throw err
    throw new DocumentExtractError('unreadable')
  } finally {
    if (pdf) {
      await pdf.destroy().catch(() => {})
    }
  }
}

// ── Top-level dispatcher ────────────────────────────────────────────────────

export async function extractDocumentBytes(
  bytes: Uint8Array,
  format: DocumentFormat,
  maxChars = MAX_EXTRACTED_CHARS,
): Promise<ExtractedDocument> {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new DocumentExtractError('too-large')
  }
  switch (format) {
    case 'pdf': return extractPdf(bytes, maxChars)
    case 'docx': return extractDocx(bytes, maxChars)
    case 'xlsx': return extractXlsx(bytes, maxChars)
    case 'pptx': return extractPptx(bytes, maxChars)
    case 'odt':
    case 'ods':
    case 'odp':
      return extractOpenDocument(bytes, format, maxChars)
    case 'rtf': return extractRtf(bytes, maxChars)
  }
}
