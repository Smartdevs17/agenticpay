import { describe, expect, it } from 'vitest';
import {
  TAX_MAPPING_FORMAT,
  parseTaxMappingKeyRing,
  signTaxMapping,
  verifyTaxReceiptChain,
  type TaxJurisdictionMapping,
} from '../receipt_chain/tax_jurisdiction_mapping/index';
import {
  TaxEnforcementError,
  createTaxEnforcementMetrics,
  enforceTaxJurisdictions,
  withholdingFor,
  type EnforceTaxJurisdictionsInput,
  type TaxEnforcementEvent,
  type TaxPayoutItem,
} from './tax_jurisdiction_mapping';

const NOW = 1_800_000_000;
// Test-only key material; never used anywhere else.
const SECRET_A = btoa('a'.repeat(32));
const SECRET_B = btoa('b'.repeat(32));

const MAPPING: TaxJurisdictionMapping = {
  format: TAX_MAPPING_FORMAT,
  version: 5,
  effectiveFrom: NOW - 60,
  rules: [
    { jurisdiction: 'US', withholdingBps: 2400, reportingForm: '1099-NEC' },
    { jurisdiction: 'US-CA', withholdingBps: 700, reportingForm: '592-B' },
    { jurisdiction: 'DE', withholdingBps: 0, reportingForm: 'DAC7' },
  ],
};

const ITEMS: TaxPayoutItem[] = [
  { itemId: 'i-1', recipient: 'r-1', amountMinor: 10_000n, declaredJurisdiction: 'US' },
  { itemId: 'i-2', recipient: 'r-2', amountMinor: '333', declaredJurisdiction: 'US', resolvedJurisdiction: 'US-CA' },
  { itemId: 'i-3', recipient: 'r-3', amountMinor: 5_000n, declaredJurisdiction: 'de' },
];

async function setup(overrides: Partial<EnforceTaxJurisdictionsInput> = {}) {
  const keyRing = await parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k1:${SECRET_A}`, TAX_MAPPING_ACTIVE_KID: 'k1' });
  const events: TaxEnforcementEvent[] = [];
  const metrics = createTaxEnforcementMetrics();
  const input: EnforceTaxJurisdictionsInput = {
    payoutId: 'batch-42',
    signedMapping: await signTaxMapping(MAPPING, keyRing),
    keyRing,
    items: ITEMS,
    previousReceipt: null,
    nowSeconds: NOW,
    metrics,
    onEvent: (event) => events.push(event),
    ...overrides,
  };
  return { input, events, metrics, keyRing };
}

async function refused(input: EnforceTaxJurisdictionsInput): Promise<TaxEnforcementError> {
  const error = await enforceTaxJurisdictions(input).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(TaxEnforcementError);
  return error as TaxEnforcementError;
}

describe('withholdingFor', () => {
  it('floors to the minor unit and handles amounts beyond 2^53', () => {
    expect(withholdingFor(333n, 700)).toBe(23n); // 23.31
    expect(withholdingFor(1n, 9_999)).toBe(0n);
    expect(withholdingFor(10_000n, 10_000)).toBe(10_000n);
    expect(withholdingFor(2n ** 80n, 2400)).toBe((2n ** 80n * 2400n) / 10_000n);
  });
});

describe('enforceTaxJurisdictions', () => {
  it('withholds per the verified mapping and chains one receipt per item', async () => {
    const { input, events, metrics } = await setup();
    const result = await enforceTaxJurisdictions(input);

    expect(result.items.map(({ itemId, jurisdiction, withheldMinor, netMinor, reportingForm }) => ({ itemId, jurisdiction, withheldMinor, netMinor, reportingForm }))).toEqual([
      { itemId: 'i-1', jurisdiction: 'US', withheldMinor: 2400n, netMinor: 7600n, reportingForm: '1099-NEC' },
      { itemId: 'i-2', jurisdiction: 'US-CA', withheldMinor: 23n, netMinor: 310n, reportingForm: '592-B' },
      { itemId: 'i-3', jurisdiction: 'DE', withheldMinor: 0n, netMinor: 5000n, reportingForm: 'DAC7' },
    ]);
    expect(result.totals).toEqual({ grossMinor: 15_333n, withheldMinor: 2423n, netMinor: 12_910n });
    expect(result.receipts.every((receipt) => receipt.mappingVersion === 5 && receipt.kid === 'k1')).toBe(true);
    expect(await verifyTaxReceiptChain(result.receipts)).toEqual({ ok: true, head: result.receipts[2].digest });

    expect(metrics).toMatchObject({ batchesAccepted: 1, batchesRefused: 0, retiringKeyUses: 0 });
    expect(events).toEqual([
      { type: 'tax_mapping.verified', version: 5, kid: 'k1' },
      { type: 'tax_batch.withheld', payoutId: 'batch-42', items: 3, grossMinor: '15333', withheldMinor: '2423', head: result.receipts[2].digest },
    ]);
  });

  it('continues an existing receipt chain across batches', async () => {
    const first = await enforceTaxJurisdictions((await setup()).input);
    const second = await enforceTaxJurisdictions((await setup({ payoutId: 'batch-43', previousReceipt: first.receipts[2] })).input);
    expect(second.receipts[0]).toMatchObject({ sequence: 3, previousDigest: first.receipts[2].digest });
    expect(await verifyTaxReceiptChain([...first.receipts, ...second.receipts])).toMatchObject({ ok: true });
  });

  it('refuses the whole batch when any item is unmapped or contradicts KYC', async () => {
    const { input, events, metrics } = await setup({
      items: [
        ...ITEMS,
        { itemId: 'i-4', recipient: 'r-4', amountMinor: 100n, declaredJurisdiction: 'FR' },
        { itemId: 'i-5', recipient: 'r-5', amountMinor: 100n, declaredJurisdiction: 'DE', resolvedJurisdiction: 'US' },
        { itemId: 'i-6', recipient: 'r-6', amountMinor: 100n, declaredJurisdiction: 'US-CA', resolvedJurisdiction: 'US-NY' },
      ],
    });
    const error = await refused(input);

    expect(error.code).toBe('BATCH_REFUSED');
    expect(error.violations.map(({ itemId, code }) => ({ itemId, code }))).toEqual([
      { itemId: 'i-4', code: 'UNMAPPED_JURISDICTION' },
      { itemId: 'i-5', code: 'JURISDICTION_MISMATCH' },
      { itemId: 'i-6', code: 'JURISDICTION_MISMATCH' },
    ]);
    expect(metrics).toMatchObject({ batchesAccepted: 0, batchesRefused: 1, violations: { UNMAPPED_JURISDICTION: 1, JURISDICTION_MISMATCH: 2 } });
    expect(events.at(-1)).toMatchObject({ type: 'tax_batch.refused', payoutId: 'batch-42' });
  });

  it('refuses invalid and duplicate items', async () => {
    const { input } = await setup({
      items: [
        ITEMS[0],
        ITEMS[0],
        { itemId: 'i-7', recipient: 'r-7', amountMinor: 0n, declaredJurisdiction: 'US' },
        { itemId: 'i-8', recipient: 'r-8', amountMinor: -5n, declaredJurisdiction: 'US' },
        { itemId: 'i-9', recipient: 'r-9', amountMinor: 1.5 as unknown as bigint, declaredJurisdiction: 'US' },
      ],
    });
    const error = await refused(input);
    expect(error.violations.map((violation) => violation.code)).toEqual(['DUPLICATE_ITEM', 'INVALID_ITEM', 'INVALID_ITEM', 'INVALID_ITEM']);
    await expect(enforceTaxJurisdictions({ ...input, items: [] })).rejects.toMatchObject({ code: 'BATCH_REFUSED' });
  });

  it('refuses to plan against a tampered or untrusted mapping', async () => {
    const { input, events, metrics } = await setup();
    const signed = input.signedMapping as Awaited<ReturnType<typeof signTaxMapping>>;
    const tampered = { ...signed, mapping: { ...signed.mapping, rules: signed.mapping.rules.map((rule) => ({ ...rule, withholdingBps: 0 })) } };

    const error = await refused({ ...input, signedMapping: tampered });
    expect(error.code).toBe('MAPPING_REJECTED');
    expect((error.cause as { code: string }).code).toBe('BAD_SIGNATURE');

    const otherRing = await parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k2:${SECRET_B}`, TAX_MAPPING_ACTIVE_KID: 'k2' });
    expect((await refused({ ...input, keyRing: otherRing })).code).toBe('MAPPING_REJECTED');
    expect((await refused({ ...input, minMappingVersion: 6 })).code).toBe('MAPPING_REJECTED');
    expect(metrics.mappingsRejected).toBe(3);
    expect(events).toContainEqual({ type: 'tax_mapping.rejected', code: 'VERSION_ROLLBACK' });
  });

  it('flags mappings still signed with a retiring key so the runbook can be followed', async () => {
    const { input, events, metrics } = await setup();
    const rotating = await parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k1:${SECRET_A},k2:${SECRET_B}`, TAX_MAPPING_ACTIVE_KID: 'k2' });

    const result = await enforceTaxJurisdictions({ ...input, keyRing: rotating });
    expect(result.kid).toBe('k1');
    expect(metrics.retiringKeyUses).toBe(1);
    expect(events).toContainEqual({ type: 'tax_mapping.retiring_key', version: 5, kid: 'k1', activeKid: 'k2' });
  });
});
