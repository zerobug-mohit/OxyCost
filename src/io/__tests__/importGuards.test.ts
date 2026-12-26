import { afterEach, describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import { importFacilityWorkbook, importFacilityWorkbookBuffer } from '../facilityWorkbook'
import { importStateWorkbook, importStateWorkbookBuffer } from '../stateWorkbook'
import { IMPORT_LIMITS } from '../importGuards'
import { initialStateInputs } from '../../state-engine'

type Row = [string, unknown]

/** A workbook with the machine key in column A and the value in column C. */
async function sheet(rows: Row[]): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('x')
  for (const [k, v] of rows) ws.addRow([k, '', v])
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer
}

/** Rewrite one part of a valid workbook, to build files Excel would never write. */
async function patched(rows: Row[], part: string, edit: (xml: string) => string): Promise<ArrayBuffer> {
  const zip = await JSZip.loadAsync(await sheet(rows))
  const before = await zip.file(part)!.async('string')
  const after = edit(before)
  expect(after).not.toBe(before)
  zip.file(part, after)
  return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
}

const SHEET = 'xl/worksheets/sheet1.xml'
const STATE_ROW: Row = ['rates.electricityTariff', 9]
const FAC_ROW: Row = ['demandDirect', 500]

describe('prototype pollution through workbook keys', () => {
  const cleanKeys = Object.getOwnPropertyNames(Object.prototype).sort()
  afterEach(() => {
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(cleanKeys)
  })

  it.each([
    'rates.__proto__.polluted',
    'rates.constructor.polluted',
    'rates.constructor.prototype',
    'overrides.__proto__.polluted',
    'overrides.<10.__proto__',
    'direct.psaByCapacity.__proto__.polluted',
    'direct.lmoTanksByKl.__proto__',
    'direct.facilitiesByTier.prototype',
    'direct.__proto__',
    'counts.__proto__',
    'beds.constructor',
  ])('state import refuses %s', async (key) => {
    await expect(importStateWorkbookBuffer(await sheet([STATE_ROW, [key, 1]]))).rejects.toThrow(/not allowed/)
  })

  it.each([
    'psa[0].__proto__',
    'shared.__proto__',
    'wardsDemand.ward.__proto__.flow.0',
    'wardsDemand.ward.constructor.flow.0',
    'wardsDemand.wardPatients.__proto__',
    'wardsDemand.season.__proto__',
  ])('facility import refuses %s', async (key) => {
    await expect(importFacilityWorkbookBuffer(await sheet([FAC_ROW, [key, 1]]))).rejects.toThrow(/not allowed/)
  })

  it('demand overrides keep only known areas with finite numbers', async () => {
    const json = '{"__proto__":{"polluted":1},"constructor":2,"Nowhere":3,"Amritsar":5,"Amritsar:sampled":"6","Barnala":null}'
    const r = await importStateWorkbookBuffer(await sheet([STATE_ROW, ['demand.state', 'Punjab'], ['demand.overrides', json]]))
    expect(r.demandOverrides).toEqual({ Amritsar: 5 })
    expect(Object.getPrototypeOf(r.demandOverrides)).toBe(Object.prototype)
  })
})

describe('state import accepts known keys and finite numbers only', () => {
  it('ignores unknown keys, wrong types and infinities, keeping the defaults', async () => {
    const dflt = initialStateInputs()
    const { inputs } = await importStateWorkbookBuffer(await sheet([
      STATE_ROW,
      ['rates.madeUp', 1], ['rates.iec', 1], ['rates.iec.huge', 1], ['rates.psaPowerByCapacity', 1],
      ['rates.lmoRatePerKg', 'abc'], ['rates.ocAsset', '1e999'], ['rates.cylHydrotest', true],
      ['counts.99', 1], ['overrides.<10.label', 1], ['overrides.<10.confidence', 1], ['direct.facilitiesByTier', 1], ['direct.madeUp', 1],
    ]))
    expect(inputs).toEqual({ ...dflt, mode: 'direct', rates: { ...dflt.rates, electricityTariff: 9 } })
  })

  it('still loads custom PSA capacities, but only plain numbers and not without limit', async () => {
    const ok = await importStateWorkbookBuffer(await sheet([STATE_ROW, ['direct.psaByCapacity.750.total', 3], ['rates.psaPowerByCapacity.750', 50]]))
    expect(ok.inputs.direct.psaByCapacity['750']).toEqual({ total: 3, functional: 0, hrs: 0 })
    expect(ok.inputs.rates.psaPowerByCapacity['750']).toBe(50)
    await expect(importStateWorkbookBuffer(await sheet([STATE_ROW, ['direct.psaByCapacity.abc.total', 3]]))).rejects.toThrow(/whole number/)
    const many = Array.from({ length: IMPORT_LIMITS.customCapacities + 1 }, (_, i): Row => [`direct.psaByCapacity.${3000 + i}.total`, 1])
    await expect(importStateWorkbookBuffer(await sheet(many))).rejects.toThrow(/too many PSA capacities/)
  })

  it('drops an unknown state or district', async () => {
    for (const [st, d] of [['Atlantis', ''], ['toString', ''], ['Punjab', 'Nowhere']]) {
      const r = await importStateWorkbookBuffer(await sheet([STATE_ROW, ['demand.state', st], ['demand.district', d]]))
      expect(r.demand).toBeNull()
    }
  })
})

describe('oversized workbooks fail fast with a clear message', () => {
  it.each(['psa', 'lmo', 'cylinder', 'oc'])('caps the %s row index', async (src) => {
    const field = { psa: 'psa_power_kw', lmo: 'lmo_capacity_kl', cylinder: 'cyl_refill_cost', oc: 'oc_high_use_units' }[src]
    for (const i of [IMPORT_LIMITS.unitsPerSource, 999999999, '9'.repeat(400)]) {
      await expect(importFacilityWorkbookBuffer(await sheet([[`${src}[${i}].${field}`, 1]]))).rejects.toThrow(/too many .* units \(limit 200\)/)
    }
    const last = await importFacilityWorkbookBuffer(await sheet([[`${src}[${IMPORT_LIMITS.unitsPerSource - 1}].${field}`, 1]]))
    expect(last.state.fleet[src as 'psa']).toHaveLength(IMPORT_LIMITS.unitsPerSource)
  })

  it('ignores ward arrays indexed outside the three severity classes', async () => {
    const { state } = await importFacilityWorkbookBuffer(await sheet([FAC_ROW, ['wardsDemand.ward.icu.flow.4294967294', 1], ['wardsDemand.ward.icu.flow.1', 7]]))
    expect(state.wardsDemand.assumptions.wards.icu.flow).toHaveLength(3)
    expect(state.wardsDemand.assumptions.wards.icu.flow[1]).toBe(7)
  })

  it('refuses a file over the size limit before reading it', async () => {
    const big = { size: IMPORT_LIMITS.fileBytes + 1, arrayBuffer: () => { throw new Error('was read') } } as unknown as File
    await expect(importFacilityWorkbook(big)).rejects.toThrow(/too large/)
    await expect(importStateWorkbook(big)).rejects.toThrow(/too large/)
  })

  it('refuses too many rows and too many sheets', async () => {
    const rows = `<row r="1"/>`.repeat(IMPORT_LIMITS.rows + 1)
    const many = await patched([FAC_ROW], SHEET, (x) => x.replace('<sheetData>', `<sheetData>${rows}`))
    await expect(importFacilityWorkbookBuffer(many)).rejects.toThrow(/too many rows/)
    const wb = new ExcelJS.Workbook()
    for (let i = 0; i <= IMPORT_LIMITS.sheets; i++) wb.addWorksheet(`s${i}`)
    await expect(importStateWorkbookBuffer((await wb.xlsx.writeBuffer()) as ArrayBuffer)).rejects.toThrow(/too many sheets/)
  })

  it('refuses a zip bomb, even when the file lies about its unpacked size', async () => {
    const zip = await JSZip.loadAsync(await sheet([FAC_ROW]))
    zip.file('xl/bomb.xml', new Uint8Array(IMPORT_LIMITS.unzippedBytes + 1))
    const buf = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
    expect(buf.byteLength).toBeLessThan(200_000)
    await expect(importFacilityWorkbookBuffer(buf)).rejects.toThrow(/once unpacked/)
    const v = new DataView(buf)
    for (let p = 0; p < buf.byteLength - 46; p++) if (v.getUint32(p, true) === 0x02014b50) v.setUint32(p + 24, 10, true)
    await expect(importFacilityWorkbookBuffer(buf)).rejects.toThrow(/once unpacked/)
  })

  it('refuses a file that is not a workbook', async () => {
    await expect(importStateWorkbookBuffer(new TextEncoder().encode('not a workbook at all, sorry').buffer)).rejects.toThrow(/not a readable/)
  })

  it.each([
    ['merged range', SHEET, (x: string) => x.replace('</sheetData>', '</sheetData><mergeCells count="1"><mergeCell ref="A1:XFD1048576"/></mergeCells>')],
    ['validation range', SHEET, (x: string) => x.replace('</sheetData>', '</sheetData><dataValidations count="1"><dataValidation type="whole" sqref="A1:XFD1048576"><formula1>1</formula1></dataValidation></dataValidations>')],
    ['column span', SHEET, (x: string) => x.replace('<sheetData>', '<cols><col min="1" max="900000000" width="9"/></cols><sheetData>')],
    ['row number', SHEET, (x: string) => x.replace('</sheetData>', '<row r="999999999"><c r="A999999999"><v>1</v></c></row></sheetData>')],
    ['named range', 'xl/workbook.xml', (x: string) => x.replace('</sheets>', "</sheets><definedNames><definedName name=\"n\">x!$A$1:$XFD$1048576</definedName></definedNames>")],
  ])('a sheet-sized %s does not hang the import', async (_n, part, edit) => {
    const buf = await patched([FAC_ROW], part, edit)
    const t0 = performance.now()
    const { state } = await importFacilityWorkbookBuffer(buf)
    expect(performance.now() - t0).toBeLessThan(2000)
    expect(state.demandDirect).toBe(500)
  })
})
