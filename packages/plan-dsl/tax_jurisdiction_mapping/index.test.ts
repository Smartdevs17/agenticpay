import { describe, expect, it } from 'vitest';
import {
  TaxMappingError,
  parseTaxMappingPlan,
  resolveTaxMapping,
  taxMappingPlanDigest,
} from './index';

const PLAN = `
  # EU
  map DE    -> vat rate=19 reverse_charge=b2b code=DE-STD
  map FR    -> vat rate=20
  # US
  map US-CA -> sales_tax rate=7.25
  map US    -> sales_tax rate=0
  default   -> none
`;

function codeOf(fn: () => unknown): [string | undefined, number | undefined] {
  try {
    fn();
  } catch (err) {
    if (err instanceof TaxMappingError) return [err.code, err.line];
    throw err;
  }
  return [undefined, undefined];
}

describe('tax jurisdiction mapping plan DSL', () => {
  it('parses mappings with rates in basis points', () => {
    const plan = parseTaxMappingPlan('tenant-a', PLAN);
    expect(plan.mappings).toHaveLength(4);
    expect(plan.mappings[0]).toEqual({
      jurisdiction: 'DE',
      taxType: 'vat',
      rateBps: 1900,
      reverseCharge: 'b2b',
      code: 'DE-STD',
      line: 3,
    });
    expect(plan.mappings.find((m) => m.jurisdiction === 'US-CA')?.rateBps).toBe(725);
    expect(plan.defaultTreatment).toEqual({ taxType: 'none', rateBps: 0, reverseCharge: null, code: null });
  });

  it('resolves subdivision, then country, then default', () => {
    const plan = parseTaxMappingPlan('tenant-a', PLAN);
    expect(resolveTaxMapping(plan, 'US-CA')).toMatchObject({ matched: 'US-CA', source: 'subdivision', rateBps: 725 });
    expect(resolveTaxMapping(plan, 'US-NY')).toMatchObject({ matched: 'US', source: 'country', rateBps: 0 });
    expect(resolveTaxMapping(plan, 'DE')).toMatchObject({ matched: 'DE', source: 'country', reverseCharge: 'b2b' });
    expect(resolveTaxMapping(plan, 'JP')).toMatchObject({ matched: 'default', source: 'default', taxType: 'none' });

    const noDefault = parseTaxMappingPlan('tenant-a', 'map DE -> vat rate=19');
    expect(codeOf(() => resolveTaxMapping(noDefault, 'JP'))[0]).toBe('UNMAPPED_JURISDICTION');
    expect(codeOf(() => resolveTaxMapping(noDefault, 'de'))[0]).toBe('INVALID_JURISDICTION');
  });

  it('reports errors with line numbers', () => {
    const cases: Array<[string, string, number | undefined]> = [
      ['map DE vat rate=19', 'SYNTAX_ERROR', 1],
      ['map Germany -> vat rate=19', 'INVALID_JURISDICTION', 1],
      ['map DE -> excise rate=1', 'INVALID_TAX_TYPE', 1],
      ['map DE -> vat', 'INVALID_RATE', 1],
      ['map DE -> vat rate=19.125', 'INVALID_RATE', 1],
      ['map DE -> vat rate=101', 'INVALID_RATE', 1],
      ['map DE -> none rate=1', 'INVALID_RATE', 1],
      ['map US -> sales_tax rate=5 reverse_charge=b2b', 'SYNTAX_ERROR', 1],
      ['map DE -> vat rate=19 rate=7', 'SYNTAX_ERROR', 1],
      ['map DE -> vat rate=19 colour=blue', 'SYNTAX_ERROR', 1],
      ['map DE -> vat rate=19\nmap DE -> vat rate=7', 'DUPLICATE_MAPPING', 2],
      ['default -> none\ndefault -> none', 'DUPLICATE_MAPPING', 2],
      ['# nothing here', 'EMPTY_PLAN', undefined],
    ];
    for (const [source, code, line] of cases) {
      expect([source, ...codeOf(() => parseTaxMappingPlan('tenant-a', source))]).toEqual([source, code, line]);
    }
    expect(codeOf(() => parseTaxMappingPlan('bad tenant', PLAN))[0]).toBe('INVALID_TENANT');
    expect(codeOf(() => parseTaxMappingPlan('tenant-a', 'map DE -> vat rate=19 # '.padEnd(17_000, 'x')))[0]).toBe('PLAN_TOO_LARGE');
  });

  it('gives the same digest for the same mappings regardless of order, comments and spacing', async () => {
    const a = parseTaxMappingPlan('tenant-a', PLAN);
    const b = parseTaxMappingPlan(
      'tenant-a',
      'default -> none\nmap US -> sales_tax rate=0.00\nmap US-CA -> sales_tax  rate=7.25\nmap FR -> vat rate=20\nmap DE -> vat rate=19.0 reverse_charge=b2b code=DE-STD',
    );
    expect(await taxMappingPlanDigest(a)).toBe(await taxMappingPlanDigest(b));
    const c = parseTaxMappingPlan('tenant-a', PLAN.replace('rate=20', 'rate=21'));
    expect(await taxMappingPlanDigest(c)).not.toBe(await taxMappingPlanDigest(a));
    const d = parseTaxMappingPlan('tenant-b', PLAN);
    expect(await taxMappingPlanDigest(d)).not.toBe(await taxMappingPlanDigest(a));
  });
});
