// Fails if pay for one facility or person returns to the published data.
// See scripts/privacy.py: pay may only appear as a pooled, rounded median.
import { describe, expect, it } from 'vitest'
import benchmark from '../facilities.json'
import profiles from '../state-profiles.json'
import demand from '../demand.json'

const PAY = /salar|wage|\bpay|remunerat|honorari|stipend|^sal(_|$|[A-Z])/i
const ALLOWED = [/^stateRates\.[^.]+\.salary(ContractTech|Basis)$/, /^rates\.salary(Govt|Contract)Tech$/]

function payPaths(node: unknown, path = ''): string[] {
  if (!node || typeof node !== 'object') return []
  return Object.entries(node).flatMap(([k, v]) => {
    const here = path ? `${path}.${k}` : k
    return [...(PAY.test(k) ? [here] : []), ...payPaths(v, here)]
  })
}

describe('no individual pay in the published data', () => {
  it('has pay fields only in the pooled rate tables', () => {
    for (const file of [benchmark, profiles, demand]) {
      expect(payPaths(file).filter((p) => !ALLOWED.some((a) => a.test(p)))).toEqual([])
    }
  })

  // A renamed field would slip past the name check, so the columns are fixed too.
  it('publishes only the reviewed fields per facility', () => {
    for (const f of profiles.facilities) {
      expect(Object.keys(f).sort()).toEqual([
        'bhu', 'cyl', 'cylARefillsMo', 'cylBRefillsMo', 'cylCount', 'cylDRefillsMo', 'funcBeds', 'lmo', 'lmoTanks', 'mgps',
        'oc', 'ocDeployed', 'oxBeds', 'priceB', 'priceD', 'psa', 'psaCapacityLpm', 'psaPlants', 'state', 'techs',
      ])
    }
    for (const f of benchmark.facilities) {
      expect(Object.keys(f).sort()).toEqual(['bedBand', 'facilityType', 'id', 'metrics', 'output', 'perCuM', 'primary', 'sources', 'state'])
      expect(Object.keys(f.metrics).sort()).toEqual(['cylRefillB', 'cylRefillD', 'psaPowerPerLpm'])
    }
    expect(Object.keys(benchmark.distributions).sort()).toEqual(['cylRefillB', 'cylRefillD', 'lmoRental', 'perCuM', 'psaPowerPerLpm'])
  })

  it('rounds pooled pay to ₹500, and small states use the national figure', () => {
    const rates = profiles.stateRates
    for (const r of Object.values(rates)) {
      expect(r.salaryContractTech % 500).toBe(0)
      expect(['state', 'national']).toContain(r.salaryBasis)
      if (r.salaryBasis === 'national') expect(r.salaryContractTech).toBe(rates['All states'].salaryContractTech)
    }
    // Only 3 facilities reported pay in Chhattisgarh.
    expect(rates.Chhattisgarh.salaryBasis).toBe('national')
  })
})
