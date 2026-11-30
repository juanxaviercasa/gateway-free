import { describe, it, expect } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import {
  DocumentExtractError,
  MAX_DOCUMENT_BYTES,
  extractDocumentBytes,
  extractDocx,
  extractOpenDocument,
  extractPdf,
  extractPptx,
  extractRtf,
  extractXlsx,
} from './document-extract'

function makeZip(entries: Record<string, string>): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(entries)) {
    files[k] = strToU8(v)
  }
  return zipSync(files)
}

/** Build a minimal, spec-compliant PDF 1.4 buffer with one or more text pages. */
function makeMinimalPdf(pageTexts: string[]): Uint8Array {
  const objects: string[] = []
  const pageObjNums: number[] = []

  // Object 1: Catalog, Object 2: Pages, Object 3: Helvetica Font
  objects.push('<< /Type /Catalog /Pages 2 0 R >>')
  objects.push('') // placeholder for Pages
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  for (const text of pageTexts) {
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    const stream = escaped ? `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET` : ''
    const contentNum = objects.length + 1
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
    const pageNum = objects.length + 1
    pageObjNums.push(pageNum)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`,
    )
  }

  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map(n => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xrefPos = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

describe('extractDocx', () => {
  it('extracts headings, paragraphs, XML entities, tables, and footnotes', () => {
    const docx = makeZip({
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p>
              <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
              <w:r><w:t>Informe Q1 &amp; Ventas</w:t></w:r>
            </w:p>
            <w:p>
              <w:r><w:t>Primera línea</w:t><w:br/><w:t>Segunda línea</w:t></w:r>
            </w:p>
            <w:tbl>
              <w:tr>
                <w:tc><w:p><w:r><w:t>Curso</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>Alumnos</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:p><w:r><w:t>Álgebra</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>120</w:t></w:r></w:p></w:tc>
              </w:tr>
            </w:tbl>
          </w:body>
        </w:document>`,
      'word/footnotes.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
          <w:footnote w:id="1"><w:p><w:r><w:t>Nota al pie verificada</w:t></w:r></w:p></w:footnote>
        </w:footnotes>`,
    })

    const res = extractDocx(docx)
    expect(res.format).toBe('docx')
    expect(res.truncated).toBe(false)
    expect(res.text).toContain('# Informe Q1 & Ventas')
    expect(res.text).toContain('Primera línea\nSegunda línea')
    expect(res.text).toContain('| Curso | Alumnos |\n| --- | --- |\n| Álgebra | 120 |')
    expect(res.text).toContain('Nota al pie verificada')
  })
})

describe('extractXlsx', () => {
  it('extracts named sheets, shared strings, inline strings, booleans, sparse columns, and dates', () => {
    const xlsx = makeZip({
      'xl/workbook.xml': `<?xml version="1.0"?>
        <workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>
            <sheet name="Ventas" sheetId="1" r:id="rId1"/>
            <sheet name="Resumen" sheetId="2" r:id="rId2"/>
          </sheets>
        </workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?>
        <Relationships>
          <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/>
        </Relationships>`,
      'xl/sharedStrings.xml': `<?xml version="1.0"?>
        <sst>
          <si><t>Producto</t></si>
          <si><t>Fecha</t></si>
          <si><t>Activo</t></si>
          <si><t>Curso, Pro</t></si>
        </sst>`,
      'xl/styles.xml': `<?xml version="1.0"?>
        <styleSheet>
          <cellXfs>
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
          </cellXfs>
        </styleSheet>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0"?>
        <worksheet>
          <sheetData>
            <row r="1">
              <c r="A1" t="s"><v>0</v></c>
              <c r="B1" t="s"><v>1</v></c>
              <c r="C1" t="s"><v>2</v></c>
            </row>
            <row r="2">
              <c r="A2" t="s"><v>3</v></c>
              <c r="B2" s="1"><v>45658</v></c>
              <c r="C2" t="b"><v>1</v></c>
            </row>
          </sheetData>
        </worksheet>`,
      'xl/worksheets/sheet2.xml': `<?xml version="1.0"?>
        <worksheet>
          <sheetData>
            <row r="1">
              <c r="A1" t="inlineStr"><is><t>Total</t></is></c>
              <c r="C1"><v>995</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    })

    const res = extractXlsx(xlsx)
    expect(res.format).toBe('xlsx')
    expect(res.truncated).toBe(false)
    expect(res.text).toContain('### Sheet: Ventas')
    expect(res.text).toContain('Producto,Fecha,Activo')
    expect(res.text).toContain('"Curso, Pro",2025-01-01,TRUE')
    expect(res.text).toContain('### Sheet: Resumen\nTotal,,995')
  })
})

describe('extractPptx', () => {
  it('orders slides numerically and includes speaker notes', () => {
    const pptx = makeZip({
      'ppt/slides/slide10.xml': `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Slide Diez</a:t></a:r></a:p></p:sld>`,
      'ppt/slides/slide2.xml': `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Slide Dos</a:t></a:r></a:p></p:sld>`,
      'ppt/notesSlides/notesSlide2.xml': `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>Explicar ejemplo</a:t></a:r></a:p></p:notes>`,
    })

    const res = extractPptx(pptx)
    expect(res.format).toBe('pptx')
    const idx2 = res.text.indexOf('--- Slide 2 ---')
    const idx10 = res.text.indexOf('--- Slide 10 ---')
    expect(idx2).toBeGreaterThanOrEqual(0)
    expect(idx10).toBeGreaterThan(idx2)
    expect(res.text).toContain('[Notes]: Explicar ejemplo')
  })
})

describe('extractOpenDocument', () => {
  it('extracts ODT headings and paragraphs', () => {
    const odt = makeZip({
      'content.xml': `<office:document-content>
        <text:h text:outline-level="2">Resumen</text:h>
        <text:p>Contenido principal</text:p>
      </office:document-content>`,
    })
    const res = extractOpenDocument(odt, 'odt')
    expect(res.text).toBe('## Resumen\n\nContenido principal')
  })

  it('extracts ODS spreadsheets with repeated columns', () => {
    const ods = makeZip({
      'content.xml': `<office:document-content>
        <table:table table:name="Datos">
          <table:table-row>
            <table:table-cell><text:p>A</text:p></table:table-cell>
            <table:table-cell table:number-columns-repeated="2"><text:p>B</text:p></table:table-cell>
          </table:table-row>
        </table:table>
      </office:document-content>`,
    })
    const res = extractOpenDocument(ods, 'ods')
    expect(res.text).toBe('### Sheet: Datos\nA,B,B')
  })
})

describe('extractRtf', () => {
  it('strips control words and decodes Spanish accents', () => {
    const rtf = new TextEncoder().encode(
      '{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Evaluaci\\\'f3n del a\\u241?o\\par Segunda l\\\'ednea}',
    )
    const res = extractRtf(rtf)
    expect(res.format).toBe('rtf')
    expect(res.text).toBe('Evaluación del año\nSegunda línea')
  })
})

describe('extractPdf', () => {
  it('extracts text across multiple PDF pages using pdfjs-dist', async () => {
    const pdf = makeMinimalPdf(['Hello PDF World', 'Second Page Content'])
    const res = await extractPdf(pdf)
    expect(res.format).toBe('pdf')
    expect(res.truncated).toBe(false)
    expect(res.text).toContain('--- Page 1 ---')
    expect(res.text).toContain('Hello PDF World')
    expect(res.text).toContain('--- Page 2 ---')
    expect(res.text).toContain('Second Page Content')
  })

  it('throws empty when a PDF has no selectable text layer', async () => {
    const blankPdf = makeMinimalPdf([''])
    await expect(extractPdf(blankPdf)).rejects.toMatchObject({ reason: 'empty' })
  })
})

describe('limits and errors', () => {
  it('truncates long extracted documents cleanly and marks truncated=true', () => {
    const bigBody = Array.from({ length: 40 }, (_, i) => `<w:p><w:r><w:t>Linea ${i} contenido largo de prueba</w:t></w:r></w:p>`).join('')
    const docx = makeZip({ 'word/document.xml': `<w:document><w:body>${bigBody}</w:body></w:document>` })
    const res = extractDocx(docx, 120)
    expect(res.truncated).toBe(true)
    expect(res.text).toContain('truncated at 120 characters')
  })

  it('rejects files over MAX_DOCUMENT_BYTES before parsing', async () => {
    const fakeHuge = new Uint8Array(MAX_DOCUMENT_BYTES + 1)
    await expect(extractDocumentBytes(fakeHuge, 'pdf')).rejects.toBeInstanceOf(DocumentExtractError)
    await expect(extractDocumentBytes(fakeHuge, 'pdf')).rejects.toMatchObject({ reason: 'too-large' })
  })

  it('throws unreadable on corrupt zip or PDF bytes', async () => {
    const junk = new TextEncoder().encode('not a real zip or pdf')
    await expect(extractDocumentBytes(junk, 'docx')).rejects.toMatchObject({ reason: 'unreadable' })
    await expect(extractDocumentBytes(junk, 'pdf')).rejects.toMatchObject({ reason: 'unreadable' })
  })
})
