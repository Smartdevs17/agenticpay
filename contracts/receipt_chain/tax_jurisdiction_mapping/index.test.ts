import { describe, expect, it } from 'vitest';
import {
  GENESIS_RECEIPT_DIGEST,
  TAX_MAPPING_FORMAT,
  TaxMappingError,
  appendTaxReceipt,
  canonicalTaxMapping,
  parseTaxMapping,
  parseTaxMappingKeyRing,
  resolveTaxRule,
  signTaxMapping,
  verifyTaxMapping,
  verifyTaxReceiptChain,
  type TaxJurisdictionMapping,
  type TaxReceipt,
  type TaxReceiptInput,
} from './index';

const NOW = 1_800_000_000;
// Test-only key material, generated for this file; never used anywhere else.
const SECRET_A = btoa('a'.repeat(32));
const SECRET_B = btoa('b'.repeat(48));

const MAPPING: TaxJurisdictionMapping = {
  format: TAX_MAPPING_FORMAT,
  version: 3,
  effectiveFrom: NOW - 60,
  rules: [
    { jurisdiction: 'US', withholdingBps: 2400, reportingForm: '1099-NEC' },
    { jurisdiction: 'US-CA', withholdingBps: 700, reportingForm: '592-B' },
    { jurisdiction: 'DE', withholdingBps: 0, reportingForm: 'DAC7' },
  ],
};

const ringA = () => parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `2026-q4:${SECRET_A}`, TAX_MAPPING_ACTIVE_KID: '2026-q4' });
const ringRotating = () =>
  parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `2026-q4:${SECRET_A},2027-q1:${SECRET_B}`, TAX_MAPPING_ACTIVE_KID: '2027-q1' });

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'TaxMappingError', code });
}

describe('tax mapping key ring', () => {
  it('parses kid:secret pairs and requires the active kid to be listed', async () => {
    const ring = await ringRotating();
    expect(ring.activeKid).toBe('2027-q1');
    expect([...ring.keys.keys()]).toEqual(['2026-q4', '2027-q1']);
  });

  it('fails closed on missing, short, duplicated or unparseable secrets without echoing them', async () => {
    await expectCode(parseTaxMappingKeyRing({}), 'KEYRING_INVALID');
    await expectCode(parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k:${SECRET_A}`, TAX_MAPPING_ACTIVE_KID: 'other' }), 'KEYRING_INVALID');
    await expectCode(parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k:${btoa('short')}`, TAX_MAPPING_ACTIVE_KID: 'k' }), 'KEYRING_INVALID');
    await expectCode(parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k:${SECRET_A},k:${SECRET_B}`, TAX_MAPPING_ACTIVE_KID: 'k' }), 'KEYRING_INVALID');
    await expectCode(parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: 'k:not base64!', TAX_MAPPING_ACTIVE_KID: 'k' }), 'KEYRING_INVALID');
    await expectCode(parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: SECRET_A, TAX_MAPPING_ACTIVE_KID: 'k' }), 'KEYRING_INVALID');

    const error = await parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `k:${btoa('short')}`, TAX_MAPPING_ACTIVE_KID: 'k' }).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain(btoa('short'));
  });
});

describe('tax mapping', () => {
  it('canonicalises independent of rule order', () => {
    const reversed = { ...MAPPING, rules: [...MAPPING.rules].reverse() };
    expect(canonicalTaxMapping(reversed)).toBe(canonicalTaxMapping(MAPPING));
    expect(canonicalTaxMapping(MAPPING)).toBe(
      `{"format":"${TAX_MAPPING_FORMAT}","version":3,"effectiveFrom":${NOW - 60},"rules":[` +
        '{"jurisdiction":"DE","withholdingBps":0,"reportingForm":"DAC7"},' +
        '{"jurisdiction":"US","withholdingBps":2400,"reportingForm":"1099-NEC"},' +
        '{"jurisdiction":"US-CA","withholdingBps":700,"reportingForm":"592-B"}]}',
    );
  });

  it('rejects duplicate jurisdictions and out-of-range rates', () => {
    expect(() => parseTaxMapping({ ...MAPPING, rules: [...MAPPING.rules, MAPPING.rules[0]] })).toThrow(
      expect.objectContaining({ code: 'DUPLICATE_JURISDICTION' }),
    );
    for (const rule of [
      { jurisdiction: 'us', withholdingBps: 0, reportingForm: 'X' },
      { jurisdiction: 'US', withholdingBps: 10_001, reportingForm: 'X' },
      { jurisdiction: 'US', withholdingBps: 1.5, reportingForm: 'X' },
      { jurisdiction: 'US', withholdingBps: 0, reportingForm: '' },
      { jurisdiction: 'US', withholdingBps: 0, reportingForm: 'X', note: 'unsigned' },
    ]) {
      expect(() => parseTaxMapping({ ...MAPPING, rules: [rule] })).toThrow(TaxMappingError);
    }
    expect(() => parseTaxMapping({ ...MAPPING, version: 0 })).toThrow(TaxMappingError);
    expect(() => parseTaxMapping({ ...MAPPING, extra: 1 })).toThrow(TaxMappingError);
  });

  it('verifies a mapping signed with the active key and resolves subdivisions before countries', async () => {
    const ring = await ringA();
    const verified = await verifyTaxMapping(await signTaxMapping(MAPPING, ring), ring, { nowSeconds: NOW });
    expect(verified.kid).toBe('2026-q4');
    expect(verified.signedWithRetiringKey).toBe(false);
    expect(resolveTaxRule(verified, 'US-CA')?.withholdingBps).toBe(700);
    expect(resolveTaxRule(verified, 'US-NY')?.jurisdiction).toBe('US');
    expect(resolveTaxRule(verified, 'FR')).toBeUndefined();
    expect(resolveTaxRule(verified, 'garbage')).toBeUndefined();
  });

  it('detects any edit to a signed mapping', async () => {
    const ring = await ringA();
    const signed = await signTaxMapping(MAPPING, ring);
    const edited = { ...signed, mapping: { ...signed.mapping, rules: [{ ...MAPPING.rules[0], withholdingBps: 0 }, ...MAPPING.rules.slice(1)] } };
    await expectCode(verifyTaxMapping(edited, ring, { nowSeconds: NOW }), 'BAD_SIGNATURE');
    await expectCode(verifyTaxMapping({ ...signed, signature: 'ab'.repeat(32) }, ring, { nowSeconds: NOW }), 'BAD_SIGNATURE');
    await expectCode(verifyTaxMapping({ ...signed, signature: 'zz' }, ring, { nowSeconds: NOW }), 'MALFORMED');
  });

  it('supports rotation: old signatures verify while the old key is listed, then stop', async () => {
    const oldSigned = await signTaxMapping(MAPPING, await ringA());
    const rotating = await ringRotating();

    const duringRotation = await verifyTaxMapping(oldSigned, rotating, { nowSeconds: NOW });
    expect(duringRotation).toMatchObject({ kid: '2026-q4', signedWithRetiringKey: true });

    const resigned = await signTaxMapping(MAPPING, rotating);
    expect(resigned.kid).toBe('2027-q1');
    expect((await verifyTaxMapping(resigned, rotating, { nowSeconds: NOW })).signedWithRetiringKey).toBe(false);

    const afterRotation = await parseTaxMappingKeyRing({ TAX_MAPPING_KEYS: `2027-q1:${SECRET_B}`, TAX_MAPPING_ACTIVE_KID: '2027-q1' });
    await expectCode(verifyTaxMapping(oldSigned, afterRotation, { nowSeconds: NOW }), 'UNKNOWN_KID');
    // Emergency revocation works even before the key is removed from the env.
    await expectCode(verifyTaxMapping(oldSigned, rotating, { nowSeconds: NOW, revokedKids: new Set(['2026-q4']) }), 'RETIRED_KID');
  });

  it('refuses mappings that are not yet effective or roll back the version', async () => {
    const ring = await ringA();
    const future = await signTaxMapping({ ...MAPPING, effectiveFrom: NOW + 3600 }, ring);
    await expectCode(verifyTaxMapping(future, ring, { nowSeconds: NOW }), 'NOT_YET_EFFECTIVE');
    const signed = await signTaxMapping(MAPPING, ring);
    await expectCode(verifyTaxMapping(signed, ring, { nowSeconds: NOW, minVersion: 4 }), 'VERSION_ROLLBACK');
    await expect(verifyTaxMapping(signed, ring, { nowSeconds: NOW, minVersion: 3 })).resolves.toBeTruthy();
  });
});

describe('tax receipt chain', () => {
  const input = (itemId: string, overrides: Partial<TaxReceiptInput> = {}): TaxReceiptInput => ({
    payoutId: 'batch-1',
    itemId,
    jurisdiction: 'US',
    mappingVersion: 3,
    kid: '2026-q4',
    grossMinor: '10000',
    withheldMinor: '2400',
    reportingForm: '1099-NEC',
    issuedAt: NOW,
    ...overrides,
  });

  async function chain(length: number): Promise<TaxReceipt[]> {
    const receipts: TaxReceipt[] = [];
    for (let i = 0; i < length; i++) receipts.push(await appendTaxReceipt(receipts[i - 1] ?? null, input(`item-${i}`)));
    return receipts;
  }

  it('links receipts from genesis and verifies the head', async () => {
    const receipts = await chain(3);
    expect(receipts[0]).toMatchObject({ sequence: 0, previousDigest: GENESIS_RECEIPT_DIGEST });
    expect(receipts[2].previousDigest).toBe(receipts[1].digest);
    expect(await verifyTaxReceiptChain(receipts)).toEqual({ ok: true, head: receipts[2].digest });
    expect(await verifyTaxReceiptChain(receipts.slice(1), { digest: receipts[0].digest, sequence: 0 })).toEqual({ ok: true, head: receipts[2].digest });
  });

  it('pinpoints edited, dropped and reordered receipts', async () => {
    const receipts = await chain(3);
    expect(await verifyTaxReceiptChain([receipts[0], { ...receipts[1], withheldMinor: '0' }, receipts[2]])).toMatchObject({ ok: false, brokenAt: 1, reason: 'digest mismatch' });
    expect(await verifyTaxReceiptChain([receipts[0], receipts[2]])).toMatchObject({ ok: false, brokenAt: 1 });
    expect(await verifyTaxReceiptChain([receipts[1], receipts[0], receipts[2]])).toMatchObject({ ok: false, brokenAt: 0 });
    expect(await verifyTaxReceiptChain([{ ...receipts[0], mappingVersion: 2 }])).toMatchObject({ ok: false, brokenAt: 0 });
  });

  it('refuses receipts that withhold more than the gross', async () => {
    await expectCode(appendTaxReceipt(null, input('x', { withheldMinor: '10001' })), 'MALFORMED');
    await expectCode(appendTaxReceipt(null, input('x', { jurisdiction: 'usa' })), 'MALFORMED');
  });
});
