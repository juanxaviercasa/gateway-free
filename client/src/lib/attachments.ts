// Playground file attachments (#325 + document extraction support).
//
// Three attachment kinds:
//   - images (png/jpeg/webp/gif) → downscaled in the browser and sent as an
//     OpenAI `image_url` data-URI content part, which the server already
//     accepts and routes to a vision-capable model (server/src/lib/content.ts).
//   - documents (pdf/docx/xlsx/xlsm/pptx/odt/ods/odp/rtf) → text/tables are
//     extracted in the browser (up to MAX_DOCUMENT_BYTES raw, capped at
//     MAX_EXTRACTED_CHARS extracted text) and inlined into the prompt.
//   - text/code files (txt/md/csv/tsv/json/log/xml/yaml/html/py/js/ts/sql/...) →
//     inlined directly into the message text as a fenced block labelled with
//     the filename.
//
// The caps below exist because every request leaves through a FREE-TIER
// provider: base64 images inflate the prompt ~33%, and free tiers have small
// per-request body limits and tight token budgets.

import {
  DocumentExtractError,
  MAX_DOCUMENT_BYTES,
  MAX_EXTRACTED_CHARS,
  extractDocumentBytes,
  type DocumentFormat,
} from './document-extract'

export { MAX_DOCUMENT_BYTES, MAX_EXTRACTED_CHARS }

/** Longest edge, in pixels, an attached image is downscaled to. */
export const MAX_IMAGE_EDGE = 1024
/** Cap for one encoded image data URI (~1.2 MB ≈ 0.9 MB of pixels). */
export const MAX_IMAGE_BYTES = 1_200_000
/** Cap for all images on a single message. */
export const MAX_TOTAL_IMAGE_BYTES = 3_000_000
/** Cap for one plain-text/code file, before inlining it into the prompt. */
export const MAX_TEXT_BYTES = 128_000
/** Attachments allowed on a single message. */
export const MAX_ATTACHMENTS = 5

export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif']

export const DOCUMENT_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'xlsm', 'pptx', 'odt', 'ods', 'odp', 'rtf']
export const DOCUMENT_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel.sheet.macroenabled.12',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/rtf',
  'text/rtf',
]

export const TEXT_EXTENSIONS = [
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log',
  'xml', 'yaml', 'yml', 'toml', 'ini',
  'html', 'htm', 'css',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx',
  'py', 'sql', 'sh', 'ps1', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'php', 'rb',
  'tex', 'srt', 'vtt',
]

/** `accept` for the file input — mirrors what classifyFile() lets through. */
export const ACCEPT_ATTRIBUTE = [
  ...IMAGE_MIME_TYPES,
  ...IMAGE_EXTENSIONS.map(e => `.${e}`),
  ...DOCUMENT_MIME_TYPES,
  ...DOCUMENT_EXTENSIONS.map(e => `.${e}`),
  ...TEXT_EXTENSIONS.map(e => `.${e}`),
].join(',')

export type AttachmentKind = 'image' | 'text' | 'document'

export interface Attachment {
  id: string
  kind: AttachmentKind
  name: string
  /** Downscaled data URI — images only. */
  dataUrl?: string
  /** Decoded UTF-8 or extracted document text — text & document files. */
  text?: string
  /** True when extracted document text was truncated to fit context limits. */
  truncated?: boolean
}

/** OpenAI multimodal content parts, exactly as the proxy expects them. */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

const MIME_TO_DOC_FORMAT: Record<string, DocumentFormat> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
}

const EXT_TO_DOC_FORMAT: Record<string, DocumentFormat> = {
  pdf: 'pdf',
  docx: 'docx',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  pptx: 'pptx',
  odt: 'odt',
  ods: 'ods',
  odp: 'odp',
  rtf: 'rtf',
}

export function documentFormatFor(file: { name: string; type?: string }): DocumentFormat | null {
  const ext = fileExtension(file.name)
  if (ext in EXT_TO_DOC_FORMAT) return EXT_TO_DOC_FORMAT[ext]!
  const type = (file.type ?? '').toLowerCase()
  if (type in MIME_TO_DOC_FORMAT) return MIME_TO_DOC_FORMAT[type]!
  return null
}

// Type sniffing is extension-first because browsers report inconsistent MIME
// types for text-like and Office files (empty string for .md,
// application/vnd.ms-excel for .csv on Windows, generic octet-stream for
// .docx/.xlsx). Anything we don't recognize is rejected loudly rather than
// guessed at.
export function classifyFile(file: { name: string; type?: string }): AttachmentKind | null {
  const type = (file.type ?? '').toLowerCase()
  const ext = fileExtension(file.name)
  if (IMAGE_MIME_TYPES.includes(type) || IMAGE_EXTENSIONS.includes(ext)) return 'image'
  if (documentFormatFor(file) !== null) return 'document'
  if (TEXT_EXTENSIONS.includes(ext)) return 'text'
  if (!type && ext === '') return null
  if (type.startsWith('text/')) return 'text'
  if (type === 'application/json' || type === 'application/xml' || type === 'application/javascript') return 'text'
  return null
}

/** Scale (w, h) down so the longest edge is at most `maxEdge`; never scales up. */
export function fitWithin(width: number, height: number, maxEdge = MAX_IMAGE_EDGE): { width: number; height: number } {
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return { width, height }
  const scale = maxEdge / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

const FENCE_LANGUAGE: Record<string, string> = {
  md: 'markdown', markdown: 'markdown',
  docx: 'markdown', odt: 'markdown',
  xlsx: 'csv', xlsm: 'csv', ods: 'csv',
  json: 'json', csv: 'csv', tsv: 'tsv', log: 'text', txt: 'text',
  pdf: 'text', pptx: 'text', odp: 'text', rtf: 'text',
  xml: 'xml', yaml: 'yaml', yml: 'yaml', toml: 'toml', ini: 'ini',
  html: 'html', htm: 'html', css: 'css',
  js: 'javascript', jsx: 'jsx', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'tsx',
  py: 'python', sql: 'sql', sh: 'bash', ps1: 'powershell',
  java: 'java', c: 'c', cpp: 'cpp', h: 'c', cs: 'csharp',
  go: 'go', rs: 'rust', php: 'php', rb: 'ruby',
  tex: 'latex', srt: 'text', vtt: 'text',
}

export function fenceLanguage(name: string): string {
  return FENCE_LANGUAGE[fileExtension(name)] ?? 'text'
}

// Inlined as a fenced block so the model sees the filename AND a boundary; the
// fence is widened past any run of backticks inside the file so pasted markdown
// can't break out of it.
export function inlineTextAttachment(name: string, text: string): string {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${name}:\n${fence}${fenceLanguage(name)}\n${text.replace(/\s+$/, '')}\n${fence}`
}

/**
 * The user-visible message text: what was typed, followed by one fenced block
 * per text-like or extracted document attachment. Text lives in the prompt
 * itself, so the chat transcript shows exactly what the model was given.
 */
export function composeText(text: string, attachments: Attachment[] = []): string {
  return [
    text.trim(),
    ...attachments
      .filter(a => a.kind === 'text' || a.kind === 'document')
      .map(a => inlineTextAttachment(a.name, a.text ?? '')),
  ].filter(Boolean).join('\n\n')
}

/** The data URIs of the attachments that made it through image encoding. */
export function attachmentImages(attachments: Attachment[] = []): string[] {
  return attachments.flatMap(a => (a.kind === 'image' && a.dataUrl ? [a.dataUrl] : []))
}

/**
 * Build the `content` field for a message. Stays a plain string when there are
 * no images (the shape the Playground has always sent); becomes the OpenAI
 * multimodal array as soon as one image is attached — which is exactly what
 * server/src/lib/content.ts normalizes and what the vision router keys on.
 */
export function toMessageContent(text: string, images: string[] = []): string | ContentPart[] {
  if (images.length === 0) return text
  return [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...images.map(url => ({ type: 'image_url' as const, image_url: { url } })),
  ]
}

/** Approximate decoded byte size of a data URI (base64 is 4 chars per 3 bytes). */
export function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  const payload = comma === -1 ? dataUrl : dataUrl.slice(comma + 1)
  return Math.floor((payload.length * 3) / 4)
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${Math.round(bytes / 100_000) / 10} MB`
  return `${Math.round(bytes / 1000)} KB`
}

// ── Browser-only readers ────────────────────────────────────────────────────
// Kept in this module so the Playground page stays a view: everything below
// touches the DOM (canvas/FileReader) and is exercised by hand, while the pure
// helpers above carry the unit tests.

export type AttachmentErrorReason = 'unsupported' | 'too-large' | 'unreadable' | 'empty'

export class AttachmentError extends Error {
  reason: AttachmentErrorReason

  constructor(reason: AttachmentErrorReason, message?: string) {
    super(message ?? reason)
    this.reason = reason
  }
}

async function encode(canvas: HTMLCanvasElement, sourceType: string): Promise<string> {
  // PNG/WebP sources keep an alpha-preserving encode first; if that lands over
  // the per-image cap we fall back to progressively cheaper JPEG (a flattened
  // screenshot is far better than a rejected attachment).
  const attempts: [string, number | undefined][] = sourceType === 'image/png' || sourceType === 'image/webp'
    ? [['image/png', undefined], ['image/jpeg', 0.82], ['image/jpeg', 0.6]]
    : [['image/jpeg', 0.82], ['image/jpeg', 0.6]]
  let last = ''
  for (const [type, quality] of attempts) {
    last = canvas.toDataURL(type, quality)
    if (dataUrlBytes(last) <= MAX_IMAGE_BYTES) return last
  }
  throw new AttachmentError('too-large')
}

/** Downscale an image file to MAX_IMAGE_EDGE and return it as a data URI. */
export async function readImageAttachment(file: File): Promise<string> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new AttachmentError('unreadable')
  }
  const { width, height } = fitWithin(bitmap.width, bitmap.height)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new AttachmentError('unreadable')
  ctx.drawImage(bitmap, 0, 0, width, height)
  bitmap.close?.()
  return encode(canvas, (file.type ?? '').toLowerCase())
}

/** Read a text-like file, rejecting anything over MAX_TEXT_BYTES. */
export async function readTextAttachment(file: File): Promise<string> {
  if (file.size > MAX_TEXT_BYTES) throw new AttachmentError('too-large')
  try {
    return await file.text()
  } catch {
    throw new AttachmentError('unreadable')
  }
}

/** Extract text/tables from a PDF or Office document (up to MAX_DOCUMENT_BYTES). */
export async function readDocumentAttachment(file: File): Promise<{ text: string; truncated: boolean }> {
  const format = documentFormatFor(file)
  if (!format) throw new AttachmentError('unsupported')
  if (file.size > MAX_DOCUMENT_BYTES) throw new AttachmentError('too-large')
  try {
    const buffer = await file.arrayBuffer()
    const extracted = await extractDocumentBytes(new Uint8Array(buffer), format)
    return { text: extracted.text, truncated: extracted.truncated }
  } catch (err) {
    if (err instanceof DocumentExtractError) {
      throw new AttachmentError(err.reason)
    }
    throw new AttachmentError('unreadable')
  }
}
