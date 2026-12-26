// Export the District / State planner to a single-sheet Excel workbook and
// import it back. Mirrors the facility workbook: inputs + calculations in one
// "State planner" sheet, round-trippable via a hidden machine-key in column A.
//
// Only the ACTIVE mode's inputs are written (plus the shared unit rates), so the
// sheet stays lean. In DIRECT mode the cost heads are LIVE Excel formulas over
// the district totals × rates (edit an input, the totals recompute in Excel). In
// ESTIMATE mode the per-facility figures come from the k-NN model, so the head
// amounts are seeded values — but the group sub-totals, contingency and grand
// total are still live formulas. Import reads only the keyed input rows.
import type { Workbook } from 'exceljs'
import { DISTRICTS, STATES, TRANCHES } from '../demand-engine'
import { IMPORT_LIMITS, assertFileSize, finiteNumber, hasOwn, loadWorkbookSafely, readKeyedCells, shortText } from './importGuards'
import {
  BAND_KEYS,
  bandLabel,
  computeStateCost,
  initialStateInputs,
  predictBand,
} from '../state-engine'
import type { BandKey, CostGroup, DirectInputs, StateInputs, StateRates, StateResult } from '../state-engine'

// ---------------------------------------------------------------------------
// Field schema
// ---------------------------------------------------------------------------

type Kind = 'number' | 'enum'
interface FieldDef { key: string; label: string; unit?: string; kind: Kind; options?: { value: string; label: string }[]; scale?: number; money?: boolean }

/** Step-1 demand selection carried in the workbook (round-trip only). */
export interface DemandMeta { state: string; district: string | null; scenario: string }
/** A saved scenario for the workbook: name + its cost inputs, demand & overrides. */
export interface StateScenarioIO { name: string; inputs: StateInputs; demand: DemandMeta; demandOverrides: Record<string, number> }
/** What an import reconstructs: current inputs + demand + overrides + saved scenarios. */
export interface StateImport {
  inputs: StateInputs
  demand: DemandMeta | null
  demandOverrides: Record<string, number>
  scenarios: StateScenarioIO[]
}

const num = (key: string, label: string, unit?: string, money?: boolean): FieldDef => ({ key, label, unit, kind: 'number', money })
const pct = (key: string, label: string): FieldDef => ({ key, label, unit: '%', kind: 'number', scale: 100 })

// Direct-mode district totals (scalar fields; PSA/LMO maps handled separately).
const DIRECT_SCALARS: FieldDef[] = [
  num('lmoAnnualKl', 'LMO volume (total)', 'KL/yr'),
  num('cylDRefillsMo', 'D-type refills / month', '/mo'),
  num('cylBRefillsMo', 'B-type refills / month', '/mo'),
  num('cylARefillsMo', 'A-type refills / month', '/mo'),
  num('cylCount', 'Cylinders owned (total)', 'count'),
  num('ocHighUnits', 'Concentrators — high-use units', 'count'),
  num('ocHighHrs', 'High-use hrs/day', 'h'),
  num('ocLowUnits', 'Concentrators — low-use units', 'count'),
  num('ocLowHrs', 'Low-use hrs/day', 'h'),
  num('mgpsBhu', 'MGPS bed-head units (total)', 'count'),
  num('techs', 'Dedicated technicians (total)', 'count'),
  num('fingertip', 'Fingertip oximeters (total)', 'count'),
  num('bedside', 'Bedside oximeters (total)', 'count'),
  num('doctors', 'Doctors to train (total)', 'count'),
  num('nurses', 'Nurses to train (total)', 'count'),
  num('paramedics', 'Paramedics to train (total)', 'count'),
]

// State unit rates (scalars). Maps (by capacity / kl / tier) handled dynamically.
const RATE_SCALARS: FieldDef[] = [
  num('electricityTariff', 'Electricity tariff', '₹/kWh'),
  num('ocPowerKwh', 'Concentrator power', 'kWh/hr'),
  num('cylRefillD', 'D-type refill', '₹', true),
  num('cylRefillB', 'B-type refill', '₹', true),
  num('cylRefillA', 'A-type refill', '₹', true),
  num('cylTransportPerTrip', 'Cylinder transport / trip', '₹', true),
  num('cylPerTrip', 'Cylinders / trip', 'count'),
  num('cylHydrotest', 'Hydrotest / cylinder', '₹', true),
  num('lmoRatePerKg', 'LMO rate', '₹/kg'),
  pct('lmoAmcPct', 'LMO AMC rate'),
  pct('psaCamcPct', 'PSA CAMC rate'),
  pct('psaRepairPct', 'PSA repairs rate'),
  pct('mgpsAmcPct', 'MGPS AMC rate'),
  num('mgpsAssetPerBhu', 'MGPS asset / BHU', '₹', true),
  pct('mgpsRepairPct', 'MGPS repairs rate'),
  pct('ocAmcPct', 'Concentrator AMC rate'),
  num('ocAsset', 'Concentrator asset', '₹', true),
  num('ocFilterPerYear', 'Concentrator filters / yr', '₹', true),
  num('oxiFingertipPerYear', 'Fingertip oximeter / yr', '₹', true),
  num('oxiBedsideProbePerYear', 'Bedside probe / yr', '₹', true),
  pct('oxiBedsideAmcPct', 'Bedside oximeter AMC rate'),
  num('oxiBedsideAsset', 'Bedside oximeter asset', '₹', true),
  num('salaryGovtTech', 'Govt technician salary', '₹/mo', true),
  num('salaryContractTech', 'Contractual technician salary', '₹/mo', true),
  pct('govtTechShare', 'Govt technician share'),
  num('trainDoctor', 'Training — doctor', '₹', true),
  num('trainNurse', 'Training — nurse', '₹', true),
  num('trainParamedic', 'Training — paramedic', '₹', true),
  num('trainPsaTech', 'Training — PSA technician', '₹', true),
  num('refresherEveryYears', 'Refresher every', 'yrs'),
  pct('refresherPct', 'Refresher cost (of initial)'),
  pct('contingencyPct', 'Contingency buffer'),
]

const GROUP_ORDER: CostGroup[] = ['psa', 'lmo', 'cylinder', 'oc', 'mgps', 'oximeter', 'hr', 'training', 'iec']
const GROUP_LABEL: Record<CostGroup, string> = {
  psa: 'PSA plants', lmo: 'LMO', cylinder: 'Cylinders', oc: 'Concentrators', mgps: 'MGPS / piped',
  oximeter: 'Pulse oximeters', hr: 'HR / technicians', training: 'Training', iec: 'IEC & printing',
}

// ---------------------------------------------------------------------------
// Colours & formats
// ---------------------------------------------------------------------------

const FILL_HEAD = 'FF0F5A66'
const FILL_SUB = 'FFEAF1F3'
const FILL_CALC = 'FFF6F9FA'
const FILL_ENTERED = 'FFE6F4EA'
const FILL_DEFAULT = 'FFFEF3D6'
const MONEY = '"₹"#,##0'
function thin() { const s = { style: 'thin' as const, color: { argb: 'FFD8DEE1' } }; return { top: s, left: s, bottom: s, right: s } }

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function cellVal(def: FieldDef, raw: unknown): number | string {
  if (raw === null || raw === undefined || raw === '') return ''
  if (def.kind === 'enum') return def.options?.find((o) => o.value === raw)?.label ?? String(raw)
  const v = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(v) ? v * (def.scale ?? 1) : ''
}

function buildStateSheet(wb: Workbook, inputs: StateInputs, result: StateResult, demand?: DemandMeta, overrides?: Record<string, number>, opts: { sheetName?: string; scenarioName?: string } = {}): void {
  const ws = wb.addWorksheet(opts.sheetName ?? 'State planner', { views: [{ state: 'frozen', ySplit: 4 }] })
  ws.columns = [
    { key: 'k', width: 30, hidden: true },
    { key: 'label', width: 46 },
    { key: 'value', width: 18 },
    { key: 'unit', width: 12 },
    { key: 'dflt', width: 14 },
  ]
  const rates = inputs.rates
  const dflt = initialStateInputs().rates

  const title = ws.addRow(['', opts.scenarioName ? `OxyCost — Scenario: ${opts.scenarioName}` : 'OxyCost — District / State planner'])
  ws.mergeCells(`B${title.number}:E${title.number}`)
  title.getCell(2).font = { bold: true, size: 14, color: { argb: 'FF0F5A66' } }
  title.height = 22
  const note = ws.addRow(['', `Mode: ${inputs.mode === 'direct' ? 'Enter equipment (district totals)' : 'Estimate from facility sizes'}. Edit any Value; grey cells are live formulas. Re-import this file into the tool to load your inputs.`])
  ws.mergeCells(`B${note.number}:E${note.number}`)
  note.getCell(2).font = { size: 9, italic: true, color: { argb: 'FF6A7B83' } }
  const head = ws.addRow(['key', 'Field / calculation', 'Value', 'Unit', 'Default'])
  head.eachCell((c, n) => { if (n === 1) return; c.font = { bold: true, size: 10 }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F4' } }; c.border = thin() })
  ws.addRow([])
  // Machine marker identifying a saved-scenario sheet (read back on import).
  if (opts.scenarioName) ws.addRow(['__scenario__', 'Saved scenario', opts.scenarioName]).getCell(2).font = { size: 9, italic: true, color: { argb: 'FF6A7B83' } }

  const dref = new Map<string, string>()
  const rref = new Map<string, string>()

  const band = (t: string, fill = FILL_HEAD, color = 'FFFFFFFF', size = 11) => {
    const r = ws.addRow(['', t])
    ws.mergeCells(`B${r.number}:E${r.number}`)
    const c = r.getCell(2); c.font = { bold: true, size, color: { argb: color } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }; r.height = 17
  }
  const input = (key: string, def: FieldDef, raw: unknown, dv: unknown): string => {
    const cv = cellVal(def, raw)
    const row = ws.addRow([key, def.label, cv, def.unit ?? '', cellVal(def, dv)])
    const vc = row.getCell(3)
    if (typeof cv === 'number' && def.money) vc.numFmt = MONEY
    const changed = raw !== undefined && raw !== '' && raw !== dv
    vc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: changed ? FILL_ENTERED : FILL_DEFAULT } }
    vc.border = thin()
    row.getCell(2).font = { size: 10 }
    row.getCell(4).font = { size: 9, color: { argb: 'FF6A7B83' } }
    row.getCell(5).font = { size: 9, color: { argb: 'FF9AA6AB' } }
    return `C${row.number}`
  }
  const calc = (label: string, formula: string, result: number | null, opts: { unit?: string; bold?: boolean } = {}): string => {
    const row = ws.addRow(['', label, { formula, result: result ?? undefined }, opts.unit ?? ''])
    const vc = row.getCell(3)
    vc.numFmt = MONEY
    vc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL_CALC } }
    vc.border = thin()
    vc.font = { size: 10, bold: opts.bold, color: { argb: 'FF16333B' } }
    row.getCell(2).font = { size: 10, bold: opts.bold, italic: !opts.bold, color: { argb: 'FF4A5A61' } }
    return `C${row.number}`
  }

  // ---- Demand estimate (Step 1) — round-trip only ----
  if (demand) {
    band('Demand estimate (Step 1)')
    const textRow = (key: string, label: string, value: string) => {
      const row = ws.addRow([key, label, value])
      const vc = row.getCell(3)
      vc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL_ENTERED } }
      vc.border = thin()
      row.getCell(2).font = { size: 10 }
    }
    textRow('demand.state', 'Demand — state', demand.state)
    textRow('demand.district', 'Demand — district (blank = whole state)', demand.district ?? '')
    textRow('demand.scenario', 'Demand — scenario (normal / pandemic)', demand.scenario)
    textRow('demand.overrides', 'Demand overrides (annual MT, JSON)', JSON.stringify(overrides ?? {}))
  }

  // ---- Inputs: active mode ----
  if (inputs.mode === 'estimate') {
    band('Facility counts by typical size')
    for (const b of BAND_KEYS) {
      input(`counts.${b}`, num(`counts.${b}`, `# facilities — ${bandLabel(b)}`, 'count'), inputs.counts[b], 0)
      input(`beds.${b}`, num(`beds.${b}`, `Typical oxygen beds — ${bandLabel(b)}`, 'beds'), inputs.beds[b], initialStateInputs().beds[b])
    }
    // Per-band overrides that the user set (round-trip only).
    const ovRows: [string, number][] = []
    for (const b of BAND_KEYS) for (const [k, v] of Object.entries(inputs.overrides[b] ?? {})) if (typeof v === 'number') ovRows.push([`overrides.${b}.${k}`, v])
    if (ovRows.length) {
      band('Per-band overrides (advanced)', FILL_SUB, 'FF16333B', 10)
      for (const [key, v] of ovRows) input(key, num(key, key.replace('overrides.', ''), ''), v, undefined)
    }
  } else {
    const d = inputs.direct as unknown as Record<string, unknown>
    const dd = initialStateInputs().direct as unknown as Record<string, unknown>
    band('PSA plants — by capacity (total · functional · hrs/day)')
    for (const cap of Object.keys(rates.psaPowerByCapacity).sort((a, b) => Number(a) - Number(b))) {
      const row = inputs.direct.psaByCapacity[cap] ?? { total: 0, functional: 0, hrs: 0 }
      dref.set(`direct.psaByCapacity.${cap}.total`, input(`direct.psaByCapacity.${cap}.total`, num('', `${cap} LPM — total plants`, 'count'), row.total, 0))
      dref.set(`direct.psaByCapacity.${cap}.functional`, input(`direct.psaByCapacity.${cap}.functional`, num('', `${cap} LPM — functional`, 'count'), row.functional, 0))
      dref.set(`direct.psaByCapacity.${cap}.hrs`, input(`direct.psaByCapacity.${cap}.hrs`, num('', `${cap} LPM — hrs/day (functional)`, 'h'), row.hrs, 0))
    }
    band('LMO tanks — by size + volume')
    for (const kl of Object.keys(rates.lmoAssetByKl).sort((a, b) => Number(a) - Number(b))) {
      dref.set(`direct.lmoTanksByKl.${kl}`, input(`direct.lmoTanksByKl.${kl}`, num('', `${kl} KL tanks`, 'count'), inputs.direct.lmoTanksByKl[kl] ?? 0, 0))
    }
    band('Cylinders, concentrators, MGPS, staff & training')
    for (const def of DIRECT_SCALARS) dref.set(`direct.${def.key}`, input(`direct.${def.key}`, def, d[def.key], dd[def.key]))
    band('Facilities by type — for IEC / printing')
    for (const tier of ['large', 'mid', 'small'] as const) {
      dref.set(`direct.facilitiesByTier.${tier}`, input(`direct.facilitiesByTier.${tier}`, num('', `${tier} facilities`, 'count'), inputs.direct.facilitiesByTier[tier], 0))
    }
  }

  // ---- State unit rates (apply to both modes) ----
  band('State unit rates')
  for (const def of RATE_SCALARS) rref.set(`rates.${def.key}`, input(`rates.${def.key}`, def, (rates as unknown as Record<string, unknown>)[def.key], (dflt as unknown as Record<string, unknown>)[def.key]))
  for (const cap of Object.keys(rates.psaPowerByCapacity).sort((a, b) => Number(a) - Number(b))) {
    rref.set(`rates.psaPowerByCapacity.${cap}`, input(`rates.psaPowerByCapacity.${cap}`, num('', `PSA power — ${cap} LPM`, 'kWh/hr'), rates.psaPowerByCapacity[cap], dflt.psaPowerByCapacity[cap]))
    rref.set(`rates.psaAssetByCapacity.${cap}`, input(`rates.psaAssetByCapacity.${cap}`, num('', `PSA asset — ${cap} LPM`, '₹', true), rates.psaAssetByCapacity[cap], dflt.psaAssetByCapacity[cap]))
  }
  for (const kl of Object.keys(rates.lmoAssetByKl).sort((a, b) => Number(a) - Number(b))) {
    rref.set(`rates.lmoAssetByKl.${kl}`, input(`rates.lmoAssetByKl.${kl}`, num('', `LMO tank asset — ${kl} KL`, '₹', true), rates.lmoAssetByKl[kl], dflt.lmoAssetByKl[kl]))
  }
  for (const tier of ['large', 'mid', 'small'] as const) {
    rref.set(`rates.iec.${tier}`, input(`rates.iec.${tier}`, num('', `IEC — ${tier}`, '₹/yr', true), rates.iec[tier], dflt.iec[tier]))
  }

  // ---- Calculations ----
  band('Calculations — annual cost by head (₹)')
  const formulaFor = inputs.mode === 'direct' ? directHeadFormulas(inputs.direct, rates, dref, rref, calc) : null
  const groupSubRefs: string[] = []
  for (const g of GROUP_ORDER) {
    const heads = result.heads.filter((h) => h.group === g && (Math.abs(h.annual) > 0.5 || formulaFor))
    if (heads.length === 0) continue
    band(GROUP_LABEL[g], FILL_SUB, 'FF16333B', 10)
    const refs: string[] = []
    for (const h of heads) {
      const f = formulaFor?.get(h.key)
      const ref = f
        ? calc(h.label + (h.oneTime ? ' (one-time)' : ''), f, h.annual)
        : calc(h.label + (h.oneTime ? ' (one-time)' : ''), '', h.annual) // estimate: seeded value, no formula
      refs.push(ref)
    }
    if (refs.length) {
      const sub = calc(`${GROUP_LABEL[g]} — subtotal`, `SUM(${refs[0]}:${refs[refs.length - 1]})`, heads.reduce((a, h) => a + h.annual, 0), { bold: true })
      groupSubRefs.push(sub)
    }
  }
  ws.addRow([])
  band('Total annual budget')
  const subtotalRef = calc('Subtotal (all heads)', groupSubRefs.length ? `SUM(${groupSubRefs.join(',')})` : '0', result.subtotal, { bold: true })
  const contRef = calc('Contingency buffer', `${subtotalRef}*${rref.get('rates.contingencyPct')}/100`, result.contingency)
  calc('TOTAL annual budget', `${subtotalRef}+${contRef}`, result.total, { bold: true })
}

/** Live Excel formulas for each direct-mode cost head (mirrors compute.ts directHeads). */
function directHeadFormulas(
  d: DirectInputs,
  rates: StateRates,
  dref: Map<string, string>,
  rref: Map<string, string>,
  calc: (l: string, f: string, r: number | null, o?: { unit?: string; bold?: boolean }) => string,
): Map<string, string> {
  const caps = Object.keys(rates.psaPowerByCapacity).sort((a, b) => Number(a) - Number(b))
  const kls = Object.keys(rates.lmoAssetByKl).sort((a, b) => Number(a) - Number(b))
  const D = (k: string) => dref.get(`direct.${k}`) ?? '0'
  const R = (k: string) => rref.get(`rates.${k}`) ?? '0'
  const pf = (c: string) => dref.get(`direct.psaByCapacity.${c}.functional`) ?? '0'
  const pt = (c: string) => dref.get(`direct.psaByCapacity.${c}.total`) ?? '0'
  const ph = (c: string) => dref.get(`direct.psaByCapacity.${c}.hrs`) ?? '0'
  const pw = (c: string) => rref.get(`rates.psaPowerByCapacity.${c}`) ?? '0'
  const pa = (c: string) => rref.get(`rates.psaAssetByCapacity.${c}`) ?? '0'
  const lt = (kl: string) => dref.get(`direct.lmoTanksByKl.${kl}`) ?? '0'
  const la = (kl: string) => rref.get(`rates.lmoAssetByKl.${kl}`) ?? '0'

  // Seed values (mirror engine) for intermediate cells.
  const psaAssetBaseVal = caps.reduce((a, c) => a + (d.psaByCapacity[c]?.total ?? 0) * (rates.psaAssetByCapacity[c] ?? 0), 0)
  const psaCountVal = caps.reduce((a, c) => a + (d.psaByCapacity[c]?.total ?? 0), 0)
  const lmoAssetBaseVal = kls.reduce((a, kl) => a + (d.lmoTanksByKl[kl] ?? 0) * (rates.lmoAssetByKl[kl] ?? 0), 0)
  const annualRefillsVal = (d.cylDRefillsMo + d.cylBRefillsMo + d.cylARefillsMo) * 12
  const trainInitVal = d.doctors * rates.trainDoctor + d.nurses * rates.trainNurse + d.paramedics * rates.trainParamedic

  // Intermediate helper rows (kept together, referenced by the heads below).
  const psaAssetBase = calc('PSA asset base (owned × asset)', caps.length ? caps.map((c) => `${pt(c)}*${pa(c)}`).join('+') : '0', psaAssetBaseVal)
  const psaCount = calc('PSA plants (total, all sizes)', caps.length ? caps.map((c) => pt(c)).join('+') : '0', psaCountVal)
  const lmoAssetBase = calc('LMO tank asset base', kls.length ? kls.map((kl) => `${lt(kl)}*${la(kl)}`).join('+') : '0', lmoAssetBaseVal)
  const annualRefills = calc('Cylinder refills / year', `(${D('cylDRefillsMo')}+${D('cylBRefillsMo')}+${D('cylARefillsMo')})*12`, annualRefillsVal)
  const trainInit = calc('Initial training total', `${D('doctors')}*${R('trainDoctor')}+${D('nurses')}*${R('trainNurse')}+${D('paramedics')}*${R('trainParamedic')}`, trainInitVal)

  const f = new Map<string, string>()
  f.set('elec_psa', caps.length ? caps.map((c) => `${pf(c)}*${ph(c)}*365*${pw(c)}*${R('electricityTariff')}`).join('+') : '0')
  f.set('elec_oc', `(${D('ocHighUnits')}*${D('ocHighHrs')}+${D('ocLowUnits')}*${D('ocLowHrs')})*365*${R('ocPowerKwh')}*${R('electricityTariff')}`)
  f.set('lmo_refill', `${D('lmoAnnualKl')}*1000*${R('lmoRatePerKg')}`)
  f.set('cyl_refill_d', `${D('cylDRefillsMo')}*12*${R('cylRefillD')}`)
  f.set('cyl_refill_b', `${D('cylBRefillsMo')}*12*${R('cylRefillB')}`)
  f.set('cyl_refill_a', `${D('cylARefillsMo')}*12*${R('cylRefillA')}`)
  f.set('cyl_transport', `IF(${R('cylPerTrip')}>0,(${annualRefills}/${R('cylPerTrip')})*${R('cylTransportPerTrip')},0)`)
  f.set('amc_psa', `${psaAssetBase}*${R('psaCamcPct')}/100`)
  f.set('amc_lmo', `${lmoAssetBase}*${R('lmoAmcPct')}/100`)
  f.set('amc_mgps', `${D('mgpsBhu')}*${R('mgpsAssetPerBhu')}*${R('mgpsAmcPct')}/100`)
  f.set('amc_oc', `(${D('ocHighUnits')}+${D('ocLowUnits')})*${R('ocAsset')}*${R('ocAmcPct')}/100`)
  f.set('amc_oxi', `${D('bedside')}*${R('oxiBedsideAsset')}*${R('oxiBedsideAmcPct')}/100`)
  f.set('repairs_psa', `${psaAssetBase}*${R('psaRepairPct')}/100`)
  f.set('repairs_mgps', `${D('mgpsBhu')}*${R('mgpsAssetPerBhu')}*${R('mgpsRepairPct')}/100`)
  f.set('consum_oc', `(${D('ocHighUnits')}+${D('ocLowUnits')})*${R('ocFilterPerYear')}`)
  f.set('consum_oxi', `${D('fingertip')}*${R('oxiFingertipPerYear')}+${D('bedside')}*${R('oxiBedsideProbePerYear')}`)
  f.set('hydrotest', `${D('cylCount')}*${R('cylHydrotest')}/5`)
  f.set('hr_govt', `${D('techs')}*${R('govtTechShare')}/100*${R('salaryGovtTech')}*12`)
  f.set('hr_contract', `${D('techs')}*(1-${R('govtTechShare')}/100)*${R('salaryContractTech')}*12`)
  f.set('train_initial', `${trainInit}`)
  f.set('train_refresher', `IF(${R('refresherEveryYears')}>0,${trainInit}*${R('refresherPct')}/100/${R('refresherEveryYears')},0)`)
  f.set('train_psa_tech', `IF(${psaCount}>0,${D('techs')}*${R('trainPsaTech')},0)`)
  f.set('iec', `${R('iec.small')}*${D('facilitiesByTier.small')}+${R('iec.mid')}*${D('facilitiesByTier.mid')}+${R('iec.large')}*${D('facilitiesByTier.large')}`)
  return f
}

/** Excel sheet name: strip illegal chars, cap at 31, and de-duplicate. */
function sheetName(raw: string, used: Set<string>): string {
  const base = (raw || 'Scenario').replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 28) || 'Scenario'
  let name = base
  let i = 2
  while (used.has(name.toLowerCase())) { name = `${base.slice(0, 24)} (${i++})` }
  used.add(name.toLowerCase())
  return name
}

export async function stateWorkbookBuffer(inputs: StateInputs, demand?: DemandMeta, overrides?: Record<string, number>, scenarios: StateScenarioIO[] = []): Promise<ArrayBuffer> {
  const ExcelJS = (await import('exceljs')).default
  const wb = new ExcelJS.Workbook()
  wb.creator = 'OxyCost'
  buildStateSheet(wb, inputs, computeStateCost(inputs), demand, overrides, { sheetName: 'State planner' })
  const used = new Set<string>(['state planner'])
  scenarios.forEach((sc, i) => {
    const label = sc.name || `Scenario ${i + 1}`
    buildStateSheet(wb, sc.inputs, computeStateCost(sc.inputs), sc.demand, sc.demandOverrides, { sheetName: sheetName(label, used), scenarioName: label })
  })
  return wb.xlsx.writeBuffer() as Promise<ArrayBuffer>
}

export async function exportStateWorkbook(inputs: StateInputs, demand?: DemandMeta, overrides?: Record<string, number>, scenarios: StateScenarioIO[] = []): Promise<void> {
  const buf = await stateWorkbookBuffer(inputs, demand, overrides, scenarios)
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const dt = new Date()
  a.download = `OxyCost-state-${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}${String(dt.getDate()).padStart(2, '0')}.xlsx`
  a.click()
  URL.revokeObjectURL(url)
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export async function importStateWorkbook(file: File): Promise<StateImport> {
  assertFileSize(file.size)
  return importStateWorkbookBuffer(await file.arrayBuffer())
}

/** Read a text/enum cell to a plain string. */
function strFromCell(cell: unknown): string {
  if (cell === null || cell === undefined) return ''
  if (typeof cell === 'object' && 'text' in (cell as object)) return String((cell as { text?: unknown }).text ?? '')
  if (typeof cell === 'object' && 'result' in (cell as object)) return String((cell as { result?: unknown }).result ?? '')
  return String(cell)
}

function isRecognised(cells: Map<string, unknown>): boolean {
  return [...cells.keys()].some((k) => k === 'mode' || k.startsWith('rates.') || k.startsWith('direct.') || k.startsWith('counts.') || k.startsWith('beds.'))
}

const isBand = (k: string): k is BandKey => (BAND_KEYS as string[]).includes(k)
const count = (v: number) => Math.max(0, Math.round(v))

/** Per-band fields a user can override: the numeric ones, minus diagnostics. */
const OVERRIDE_FIELDS = new Set(
  Object.entries(predictBand('<10', 5, 'All states'))
    .filter(([k, v]) => typeof v === 'number' && !['n', 'confidence', 'neighbors'].includes(k))
    .map(([k]) => k),
)
const DIRECT_FIELDS = new Set(DIRECT_SCALARS.map((d) => d.key))
const RATE_FIELDS = new Map(RATE_SCALARS.map((d) => [d.key, d.scale ?? 1]))
/** PSA capacities are user-defined, so their key is "a plain whole LPM number". */
const CAPACITY_RE = /^[1-9]\d{0,5}$/

/** Every breakdown key the demand tree can produce (see computeDistrictDemand). */
function demandOverrideKeys(): Set<string> {
  const keys = new Set<string>()
  for (const districts of Object.values(DISTRICTS)) {
    for (const [d, dd] of Object.entries(districts)) {
      keys.add(d).add(`${d}:sampled`)
      for (const t of TRANCHES) keys.add(`${d}:${t.label}`)
      for (const f of dd.facilities ?? []) keys.add(`${d}:${f.tr}:${f.name}`)
    }
  }
  return keys
}

function parseDemandOverrides(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text || '{}')
  } catch {
    return out // ignore malformed overrides
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
  const known = demandOverrideKeys()
  for (const [k, v] of Object.entries(parsed)) {
    if (known.has(k) && typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

/** Set one `rates.*` / `direct.*` / band field. Unknown keys are ignored. */
function applyCell(s: StateInputs, key: string, v: number): void {
  const dot = key.indexOf('.')
  const group = key.slice(0, dot)
  const rest = key.slice(dot + 1)
  const [a, b, c, ...extra] = rest.split('.')
  if (extra.length) return

  if (group === 'counts' && isBand(rest)) s.counts[rest] = count(v)
  else if (group === 'beds' && isBand(rest)) s.beds[rest] = v
  else if (group === 'overrides' && isBand(a) && c === undefined && OVERRIDE_FIELDS.has(b)) {
    ;(s.overrides[a] as Record<string, number>)[b] = v
  } else if (group === 'rates') {
    if (b === undefined) {
      const scale = RATE_FIELDS.get(a)
      if (scale !== undefined) (s.rates as unknown as Record<string, number>)[a] = v / scale
    } else if (c !== undefined) return
    else if (a === 'psaPowerByCapacity' || a === 'psaAssetByCapacity') setCapacity(s.rates[a], b, v)
    else if ((a === 'lmoAssetByKl' || a === 'iec') && hasOwn(s.rates[a], b)) (s.rates[a] as Record<string, number>)[b] = v
  } else if (group === 'direct') {
    if (b === undefined) {
      if (DIRECT_FIELDS.has(a)) (s.direct as unknown as Record<string, number>)[a] = v
    } else if (a === 'psaByCapacity') {
      if (c !== 'total' && c !== 'functional' && c !== 'hrs') return
      if (!hasOwn(s.direct.psaByCapacity, b)) setCapacity(s.direct.psaByCapacity, b, { total: 0, functional: 0, hrs: 0 })
      s.direct.psaByCapacity[b] = { ...s.direct.psaByCapacity[b], [c]: v }
    } else if (c !== undefined) return
    else if (a === 'lmoTanksByKl' && hasOwn(s.direct.lmoTanksByKl, b)) s.direct.lmoTanksByKl[b] = count(v)
    else if (a === 'facilitiesByTier' && hasOwn(s.direct.facilitiesByTier, b)) {
      s.direct.facilitiesByTier[b as 'small' | 'mid' | 'large'] = count(v)
    }
  }
}

function setCapacity<T>(map: Record<string, T>, cap: string, v: T): void {
  if (!CAPACITY_RE.test(cap)) throw new Error('This workbook has a PSA capacity that is not a whole number of LPM.')
  if (!hasOwn(map, cap) && Object.keys(map).length >= IMPORT_LIMITS.customCapacities) {
    throw new Error(`This workbook has too many PSA capacities (limit ${IMPORT_LIMITS.customCapacities}).`)
  }
  map[cap] = v
}

/** Parse one sheet's keyed cells into the cost inputs + Step-1 demand + overrides. */
function parseStateCells(cells: Map<string, unknown>): { inputs: StateInputs; demand: DemandMeta | null; demandOverrides: Record<string, number> } {
  const s = initialStateInputs()
  for (const [key, cell] of cells) {
    const v = finiteNumber(cell)
    if (v !== null) applyCell(s, key, v) // unreadable numbers keep the default
  }

  if (cells.has('mode')) {
    const m = String((cells.get('mode') as { text?: string })?.text ?? cells.get('mode') ?? '').toLowerCase()
    s.mode = m.includes('direct') || m.includes('equipment') ? 'direct' : 'estimate'
  } else {
    s.mode = [...cells.keys()].some((k) => k.startsWith('direct.')) ? 'direct' : 'estimate'
  }

  // Step-1 demand selection + overrides (present only in newer exports).
  let demand: DemandMeta | null = null
  let demandOverrides: Record<string, number> = {}
  if (cells.has('demand.state')) {
    const state = strFromCell(cells.get('demand.state')).trim()
    const district = strFromCell(cells.get('demand.district')).trim()
    const scenario = strFromCell(cells.get('demand.scenario')).trim().toLowerCase()
    // Only a state / district the demand model knows; otherwise no selection.
    if (STATES.includes(state) && (!district || hasOwn(DISTRICTS[state], district))) {
      demand = { state, district: district || null, scenario: scenario === 'pandemic' ? 'pandemic' : 'normal' }
      demandOverrides = parseDemandOverrides(strFromCell(cells.get('demand.overrides')))
    }
  }

  return { inputs: s, demand, demandOverrides }
}

const DEFAULT_DEMAND_META: DemandMeta = { state: '', district: null, scenario: 'normal' }

export async function importStateWorkbookBuffer(buf: ArrayBuffer): Promise<StateImport> {
  const wb = await loadWorkbookSafely(buf)

  let main: { inputs: StateInputs; demand: DemandMeta | null; demandOverrides: Record<string, number> } | null = null
  const scenarios: StateScenarioIO[] = []
  for (const ws of wb.worksheets) {
    const cells = readKeyedCells(ws)
    if (!isRecognised(cells)) continue
    const parsed = parseStateCells(cells)
    const scName = cells.has('__scenario__') ? shortText(strFromCell(cells.get('__scenario__'))) : ''
    if (scName) {
      scenarios.push({ name: scName, inputs: parsed.inputs, demand: parsed.demand ?? DEFAULT_DEMAND_META, demandOverrides: parsed.demandOverrides })
    } else if (!main) {
      main = parsed
    } else {
      scenarios.push({ name: ws.name, inputs: parsed.inputs, demand: parsed.demand ?? DEFAULT_DEMAND_META, demandOverrides: parsed.demandOverrides })
    }
  }
  if (!main) {
    if (scenarios.length) { const f = scenarios.shift()!; main = { inputs: f.inputs, demand: f.demand, demandOverrides: f.demandOverrides } }
    else throw new Error('This workbook doesn’t look like an OxyCost state export (no recognisable fields).')
  }
  return { inputs: main.inputs, demand: main.demand, demandOverrides: main.demandOverrides, scenarios }
}
