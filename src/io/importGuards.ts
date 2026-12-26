// Safety limits for Excel files a user loads into the tool. A workbook may come
// from anyone (email, WhatsApp), so its contents are treated as untrusted: the
// size, sheet and row limits stop a crafted file from freezing the browser tab,
// and the key check stops cell text from reaching JavaScript object internals.
import type { Row, Workbook, Worksheet } from 'exceljs'

export const IMPORT_LIMITS = {
  /** Size of the .xlsx itself. A normal OxyCost export is well under 1 MB. */
  fileBytes: 5 * 1024 * 1024,
  /** Total size once unzipped (a tiny .xlsx can expand to gigabytes). */
  unzippedBytes: 25 * 1024 * 1024,
  zipEntries: 300,
  sheets: 20,
  rows: 50_000,
  cols: 200,
  /** Units of one source type (PSA plants, tanks, and so on) in one sheet. */
  unitsPerSource: 200,
  /** Custom PSA capacities in the state planner. */
  customCapacities: 50,
  textLength: 200,
} as const

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024))

export const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

export function assertFileSize(bytes: number): void {
  if (bytes > IMPORT_LIMITS.fileBytes) {
    throw new Error(`This file is too large (${mb(bytes)} MB). The limit is ${mb(IMPORT_LIMITS.fileBytes)} MB.`)
  }
}

const NOT_XLSX = 'This file is not a readable .xlsx workbook.'
const TOO_BIG = `This workbook is too large once unpacked (limit ${mb(IMPORT_LIMITS.unzippedBytes)} MB).`

/**
 * Walk the zip directory and unpack each entry with a running byte count, so an
 * archive that expands far beyond its file size is refused before ExcelJS sees
 * it. The sizes written in the file are not trusted, only used to fail early.
 */
async function assertArchiveSize(bytes: Uint8Array): Promise<void> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.byteLength - 22
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--
  if (end < 0) throw new Error(NOT_XLSX)
  const count = v.getUint16(end + 10, true)
  if (count > IMPORT_LIMITS.zipEntries) throw new Error(TOO_BIG)

  const entries: { start: number; size: number; method: number }[] = []
  let p = v.getUint32(end + 16, true)
  let declared = 0
  try {
    for (let i = 0; i < count; i++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error(NOT_XLSX)
      const local = v.getUint32(p + 42, true)
      declared += v.getUint32(p + 24, true)
      entries.push({
        start: local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true),
        size: v.getUint32(p + 20, true),
        method: v.getUint16(p + 10, true),
      })
      p += 46 + v.getUint16(p + 28, true) + v.getUint16(p + 30, true) + v.getUint16(p + 32, true)
    }
  } catch {
    throw new Error(NOT_XLSX)
  }
  if (declared > IMPORT_LIMITS.unzippedBytes) throw new Error(TOO_BIG)
  if (typeof DecompressionStream === 'undefined') return // old browser: declared sizes only

  let total = 0
  for (const e of entries) {
    if (e.method !== 8) {
      total += e.size
    } else {
      const packed = new Blob([bytes.slice(e.start, e.start + e.size)])
      const reader = packed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > IMPORT_LIMITS.unzippedBytes) break
        }
      } catch {
        throw new Error(NOT_XLSX)
      }
      if (total > IMPORT_LIMITS.unzippedBytes) void reader.cancel().catch(() => {})
    }
    if (total > IMPORT_LIMITS.unzippedBytes) throw new Error(TOO_BIG)
  }
}

/** Open an untrusted workbook within the limits above. */
export async function loadWorkbookSafely(buf: ArrayBuffer): Promise<Workbook> {
  assertFileSize(buf.byteLength)
  // In a browser this is always an ArrayBuffer; Node (tests) may pass a Buffer.
  await assertArchiveSize(ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf))
  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  // ExcelJS expands every cell of a merged range, validation range, column span
  // or named range, so one line such as "A1:XFD1048576" would hang the tab. The
  // import only reads cell values, so none of these are loaded.
  Object.defineProperty(wb.definedNames, 'model', { get: () => [], set: () => {} })
  const options = {
    maxRows: IMPORT_LIMITS.rows,
    maxCols: IMPORT_LIMITS.cols,
    ignoreNodes: ['mergeCells', 'dataValidations', 'cols', 'conditionalFormatting', 'extLst', 'tableParts', 'drawing', 'picture'],
  }
  try {
    await wb.xlsx.load(buf, options)
  } catch (e) {
    if (/^Max (row|column) count/.test((e as Error).message)) {
      throw new Error(`This workbook has too many rows or columns (limit ${IMPORT_LIMITS.rows} rows per sheet).`)
    }
    throw new Error(NOT_XLSX)
  }
  if (wb.worksheets.length > IMPORT_LIMITS.sheets) {
    throw new Error(`This workbook has too many sheets (limit ${IMPORT_LIMITS.sheets}).`)
  }
  return wb
}

const FORBIDDEN_KEY = /(^|[.[\]:])(__proto__|constructor|prototype)($|[.[\]:])/

/** The keyed input rows of a sheet: hidden column A = key, column C = value. */
export function readKeyedCells(ws: Worksheet): Map<string, unknown> {
  const cells = new Map<string, unknown>()
  // Not ws.eachRow(): it steps through every row number up to the last one, so a
  // single row numbered 999999999 takes many seconds. This visits real rows only.
  for (const row of Object.values((ws as unknown as { _rows: Row[] })._rows)) {
    const key = row.getCell(1).value
    if (typeof key !== 'string' || !key) continue
    if (FORBIDDEN_KEY.test(key)) throw new Error('This workbook contains a field name that is not allowed.')
    cells.set(key, row.getCell(3).value)
  }
  return cells
}

/** Finite number from a cell. Blank reads as 0; anything unreadable is null. */
export function finiteNumber(cell: unknown): number | null {
  if (cell === null || cell === undefined || cell === '') return 0
  const raw = typeof cell === 'object' && 'result' in cell ? (cell as { result: unknown }).result : cell
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  const v = typeof raw === 'number' ? raw : Number(raw.replace(/[₹,\s%]/g, ''))
  return Number.isFinite(v) ? v : null
}

export const shortText = (s: string): string => s.trim().slice(0, IMPORT_LIMITS.textLength)
