import { describe, expect, it } from 'vitest';
import {
  MERCHANT_ONBOARDING_GENESIS_DIGEST,
  MERCHANT_ONBOARDING_ROUTING_FORMAT,
  MerchantOnboardingRoutingError,
  appendMerchantOnboardingRouteReceipt,
  canonicalMerchantOnboardingRoutingTable,
  parseMerchantOnboardingRoutingKeyRing,
  parseMerchantOnboardingRoutingTable,
  resolveMerchantOnboardingRoute,
  signMerchantOnboardingRoutingTable,
  verifyMerchantOnboardingRoutingTable,
  verifyMerchantOnboardingRouteReceiptChain,
  type MerchantOnboardingRouteReceipt,
  type MerchantOnboardingRouteReceiptInput,
  type MerchantOnboardingRoutingTable,
} from './index';
const NOW = 1_800_000_000;
// Test-only key material, generated for this file; never used anywhere else.
const SECRET_A = btoa('a'.repeat(32));
const SECRET_B = btoa('b'.repeat(48));
const TABLE: MerchantOnboardingRoutingTable = {
  format: MERCHANT_ONBOARDING_ROUTING_FORMAT,
  version: 4,
  effectiveFrom: NOW - 60,
  rules: [
    {
      jurisdiction: 'US',
      kybProvider: 'kyb-global',
      reviewerQueue: 'queue-us',
      payoutRail: 'stellar-usdc',
      requiredDocuments: ['business_registration', 'beneficial_ownership'],
      settlementCurrencies: ['USD'],
      manualReview: false,
      slaHours: 48,
    },
    {
      jurisdiction: 'US-CA',
      kybProvider: 'kyb-global',
      reviewerQueue: 'queue-us-ca',
      payoutRail: 'stellar-usdc',
      requiredDocuments: ['business_registration', 'beneficial_ownership', 'california_seller_permit'],
      settlementCurrencies: ['USD'],
      manualReview: true,
      slaHours: 72,
    },
    {
      jurisdiction: 'DE',
      kybProvider: 'kyb-eu',
      reviewerQueue: 'queue-eu',
      payoutRail: 'sepa-eur',
      requiredDocuments: ['business_registration', 'vat_registration'],
      settlementCurrencies: ['EUR'],
      manualReview: false,
      slaHours: 24,
    },
    {
      jurisdiction: '*',
      kybProvider: 'kyb-global',
      reviewerQueue: 'queue-intl',
      payoutRail: 'stellar-usdc',
      requiredDocuments: ['business_registration'],
      settlementCurrencies: ['USD', 'EUR'],
      manualReview: true,
      slaHours: 120,
    },
  ],
};
const ringA = () =>
  parseMerchantOnboardingRoutingKeyRing({
    MERCHANT_ONBOARDING_ROUTING_KEYS: `2026-q4:${SECRET_A}`,
    MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: '2026-q4',
  });
const ringRotating = () =>
  parseMerchantOnboardingRoutingKeyRing({
    MERCHANT_ONBOARDING_ROUTING_KEYS: `2026-q4:${SECRET_A},2027-q1:${SECRET_B}`,
    MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: '2027-q1',
  });
async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'MerchantOnboardingRoutingError', code });
}
async function signedTable(ring = ringA()) {
  return signMerchantOnboardingRoutingTable(TABLE, await ring);
}
describe('merchant onboarding routing key ring', () => {
  it('parses kid:secret pairs and requires the active kid to be listed', async () => {
    const ring = await ringRotating();
    expect(ring.activeKid).toBe('2027-q1');
    expect([...ring.keys.keys()]).toEqual(['2026-q4', '2027-q1']);
  });
  it('fails closed on missing, short, duplicated or unparseable secrets without echoing them', async () => {
    await expectCode(parseMerchantOnboardingRoutingKeyRing({}), 'KEYRING_INVALID');
    await expectCode(
      parseMerchantOnboardingRoutingKeyRing({
        MERCHANT_ONBOARDING_ROUTING_KEYS: `k:${SECRET_A}`,
        MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: 'other',
      }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseMerchantOnboardingRoutingKeyRing({
        MERCHANT_ONBOARDING_ROUTING_KEYS: `k:${btoa('short')}`,
        MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: 'k',
      }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseMerchantOnboardingRoutingKeyRing({
        MERCHANT_ONBOARDING_ROUTING_KEYS: `k:${SECRET_A},k:${SECRET_B}`,
        MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: 'k',
      }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseMerchantOnboardingRoutingKeyRing({
        MERCHANT_ONBOARDING_ROUTING_KEYS: 'k:not base64!',
        MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: 'k',
      }),
      'KEYRING_INVALID',
    );
    const error = await parseMerchantOnboardingRoutingKeyRing({
      MERCHANT_ONBOARDING_ROUTING_KEYS: `k:${btoa('short')}`,
      MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: 'k',
    }).catch((caught: unknown) => caught);
    expect(String((error as Error).message)).not.toContain(btoa('short'));
  });
});
describe('merchant onboarding routing table', () => {
  it('canonicalises independent of rule order', () => {
    const reversed = { ...TABLE, rules: [...TABLE.rules].reverse() };
    expect(canonicalMerchantOnboardingRoutingTable(reversed)).toBe(canonicalMerchantOnboardingRoutingTable(TABLE));
  });
  it('rejects duplicate jurisdictions, unknown fields and out-of-range values', () => {
    expect(() => parseMerchantOnboardingRoutingTable({ ...TABLE, rules: [...TABLE.rules, TABLE.rules[0]] })).toThrow(
      expect.objectContaining({ code: 'DUPLICATE_JURISDICTION' }),
    );
    for (const rule of [
      { ...TABLE.rules[0], jurisdiction: 'us' },
      { ...TABLE.rules[0], kybProvider: '' },
      { ...TABLE.rules[0], reviewerQueue: 'queue us' },
      { ...TABLE.rules[0], payoutRail: 'rail/' },
      { ...TABLE.rules[0], requiredDocuments: [] },
      { ...TABLE.rules[0], requiredDocuments: ['Business_Registration'] },
      { ...TABLE.rules[0], requiredDocuments: ['business_registration', 'business_registration'] },
      { ...TABLE.rules[0], settlementCurrencies: ['usd'] },
      { ...TABLE.rules[0], settlementCurrencies: ['EUR', 'EUR'] },
      { ...TABLE.rules[0], manualReview: 'yes' },
      { ...TABLE.rules[0], slaHours: 0 },
      { ...TABLE.rules[0], slaHours: 2_181 },
      { ...TABLE.rules[0], note: 'unsigned' },
    ]) {
      expect(() => parseMerchantOnboardingRoutingTable({ ...TABLE, rules: [rule] })).toThrow(MerchantOnboardingRoutingError);
    }
    expect(() => parseMerchantOnboardingRoutingTable({ ...TABLE, version: 0 })).toThrow(MerchantOnboardingRoutingError);
    expect(() => parseMerchantOnboardingRoutingTable({ ...TABLE, rules: [] })).toThrow(MerchantOnboardingRoutingError);
    expect(() => parseMerchantOnboardingRoutingTable({ ...TABLE, extra: 1 })).toThrow(MerchantOnboardingRoutingError);
  });
});
describe('signed merchant onboarding routing table', () => {
  it('verifies a table signed with the active key and flags retiring keys', async () => {
    const verified = await verifyMerchantOnboardingRoutingTable(await signedTable(), await ringA(), { nowSeconds: NOW });
    expect(verified.table.version).toBe(4);
    expect(verified.signedWithRetiringKey).toBe(false);
    const retiring = await verifyMerchantOnboardingRoutingTable(await signedTable(), await ringRotating(), {
      nowSeconds: NOW,
    });
    expect(retiring.signedWithRetiringKey).toBe(true);
    expect(retiring.kid).toBe('2026-q4');
  });
  it('rejects edited tables, unknown or revoked kids, future tables and version rollbacks', async () => {
    const ring = await ringA();
    const signed = await signedTable();
    const edited = {
      ...signed,
      table: { ...signed.table, rules: signed.table.rules.map((rule) => (rule.jurisdiction === 'DE' ? { ...rule, kybProvider: 'kyb-rogue' } : rule)) },
    };
    await expectCode(verifyMerchantOnboardingRoutingTable(edited, ring, { nowSeconds: NOW }), 'BAD_SIGNATURE');
    await expectCode(
      verifyMerchantOnboardingRoutingTable({ ...signed, kid: '2027-q1' }, ring, { nowSeconds: NOW }),
      'UNKNOWN_KID',
    );
    await expectCode(
      verifyMerchantOnboardingRoutingTable(signed, ring, { nowSeconds: NOW, revokedKids: new Set(['2026-q4']) }),
      'RETIRED_KID',
    );
    const future = await signMerchantOnboardingRoutingTable(
      { ...TABLE, version: 5, effectiveFrom: NOW + 600 },
      ring,
    );
    await expectCode(verifyMerchantOnboardingRoutingTable(future, ring, { nowSeconds: NOW }), 'NOT_YET_EFFECTIVE');
    await expectCode(
      verifyMerchantOnboardingRoutingTable(signed, ring, { nowSeconds: NOW, minVersion: 5 }),
      'VERSION_ROLLBACK',
    );
    await expectCode(
      verifyMerchantOnboardingRoutingTable({ table: TABLE, kid: '2026-q4', signature: 'not hex' }, ring, { nowSeconds: NOW }),
      'MALFORMED',
    );
  });
});
describe('jurisdictional routing resolution', () => {
  it('prefers the subdivision rule over the country rule', async () => {
    const verified = await verifyMerchantOnboardingRoutingTable(await signedTable(), await ringA(), { nowSeconds: NOW });
    const decision = await resolveMerchantOnboardingRoute(verified, {
      tenantId: 'tenant-1',
      merchantId: 'merchant-1',
      countryCode: 'US',
      subdivisionCode: 'CA',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 250_000,
      at: NOW,
    });
    expect(decision.matchedJurisdiction).toBe('US-CA');
    expect(decision.reviewerQueue).toBe('queue-us-ca');
    expect(decision.requiredDocuments).toEqual([
      'business_registration',
      'beneficial_ownership',
      'california_seller_permit',
    ]);
    expect(decision.manualReview).toBe(true);
    expect(decision.tableVersion).toBe(4);
    expect(decision.kid).toBe('2026-q4');
  });
  it('falls back to the country rule and then to the catch-all rule', async () => {
    const verified = await verifyMerchantOnboardingRoutingTable(await signedTable(), await ringA(), { nowSeconds: NOW });
    const countryDecision = await resolveMerchantOnboardingRoute(verified, {
      tenantId: 'tenant-1',
      merchantId: 'merchant-2',
      countryCode: 'US',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 10_000,
      at: NOW,
    });
    expect(countryDecision.matchedJurisdiction).toBe('US');
    expect(countryDecision.payoutRail).toBe('stellar-usdc');
    expect(countryDecision.manualReview).toBe(false);
    const catchAllDecision = await resolveMerchantOnboardingRoute(verified, {
      tenantId: 'tenant-1',
      merchantId: 'merchant-3',
      countryCode: 'BR',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 5_000,
      at: NOW,
    });
    expect(catchAllDecision.matchedJurisdiction).toBe('*');
    expect(catchAllDecision.reviewerQueue).toBe('queue-intl');
  });
  it('fails closed on unmapped jurisdictions and unsupported settlement currencies', async () => {
    const verified = await verifyMerchantOnboardingRoutingTable(
      await signMerchantOnboardingRoutingTable(
        { ...TABLE, rules: TABLE.rules.filter((rule) => rule.jurisdiction !== '*' && rule.jurisdiction !== 'DE') },
        await ringA(),
      ),
      await ringA(),
      { nowSeconds: NOW },
    );
    await expectCode(
      resolveMerchantOnboardingRoute(verified, {
        tenantId: 'tenant-1',
        merchantId: 'merchant-4',
        countryCode: 'BR',
        settlementCurrency: 'USD',
        projectedMonthlyVolumeUsd: 5_000,
        at: NOW,
      }),
      'UNMAPPED_JURISDICTION',
    );
    await expectCode(
      resolveMerchantOnboardingRoute(verified, {
        tenantId: 'tenant-1',
        merchantId: 'merchant-5',
        countryCode: 'US',
        subdivisionCode: 'CA',
        settlementCurrency: 'EUR',
        projectedMonthlyVolumeUsd: 5_000,
        at: NOW,
      }),
      'UNSUPPORTED_SETTLEMENT_CURRENCY',
    );
  });
  it('rejects malformed applications instead of routing them', async () => {
    const verified = await verifyMerchantOnboardingRoutingTable(await signedTable(), await ringA(), { nowSeconds: NOW });
    const base = {
      tenantId: 'tenant-1',
      merchantId: 'merchant-6',
      countryCode: 'US',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 5_000,
      at: NOW,
    };
    for (const invalid of [
      { ...base, countryCode: 'us' },
      { ...base, settlementCurrency: 'usd' },
      { ...base, subdivisionCode: 'TOOLONG' },
      { ...base, tenantId: '' },
      { ...base, merchantId: 'merchant 6' },
      { ...base, projectedMonthlyVolumeUsd: -1 },
      { ...base, at: 0 },
      null,
    ]) {
      await expectCode(resolveMerchantOnboardingRoute(verified, invalid), 'INVALID_ROUTE_REQUEST');
    }
  });
  it('hands out copies, so editing a decision cannot rewrite the table', async () => {
    const verified = await verifyMerchantOnboardingRoutingTable(await signedTable(), await ringA(), { nowSeconds: NOW });
    const decision = await resolveMerchantOnboardingRoute(verified, {
      tenantId: 'tenant-1',
      merchantId: 'merchant-7',
      countryCode: 'US',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 5_000,
      at: NOW,
    });
    decision.requiredDocuments.push('rogue_document');
    decision.settlementCurrencies.push('XXX');
    const again = await resolveMerchantOnboardingRoute(verified, {
      tenantId: 'tenant-1',
      merchantId: 'merchant-7',
      countryCode: 'US',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 5_000,
      at: NOW,
    });
    expect(again.requiredDocuments).toEqual(['business_registration', 'beneficial_ownership']);
    expect(again.settlementCurrencies).toEqual(['USD']);
  });
});
describe('merchant onboarding routing receipt chain', () => {
  function receiptInput(index: number, overrides: Partial<MerchantOnboardingRouteReceiptInput> = {}): MerchantOnboardingRouteReceiptInput {
    return {
      receiptId: `receipt-${index}`,
      tenantId: 'tenant-1',
      merchantId: `merchant-${index}`,
      jurisdiction: index % 2 === 0 ? 'US' : 'US-CA',
      settlementCurrency: 'USD',
      tableVersion: 4,
      kid: '2026-q4',
      kybProvider: 'kyb-global',
      payoutRail: 'stellar-usdc',
      manualReview: index % 2 === 1,
      issuedAt: NOW + index,
      ...overrides,
    };
  }
  it('chains receipts from the genesis digest and reports the head', async () => {
    const receipts: MerchantOnboardingRouteReceipt[] = [];
    for (let index = 0; index < 4; index += 1) {
      receipts.push(await appendMerchantOnboardingRouteReceipt(receipts[index - 1] ?? null, receiptInput(index)));
    }
    expect(receipts[0].sequence).toBe(0);
    expect(receipts[0].previousDigest).toBe(MERCHANT_ONBOARDING_GENESIS_DIGEST);
    expect(receipts[3].sequence).toBe(3);
    expect(receipts[3].previousDigest).toBe(receipts[2].digest);
    const verified = await verifyMerchantOnboardingRouteReceiptChain(receipts);
    expect(verified).toEqual({ ok: true, head: receipts[3].digest });
    expect(await verifyMerchantOnboardingRouteReceiptChain(receipts.slice(1), {
      digest: receipts[0].digest,
      sequence: 0,
    })).toEqual({ ok: true, head: receipts[3].digest });
  });
  it('detects edited, removed and malformed receipts', async () => {
    const receipts: MerchantOnboardingRouteReceipt[] = [];
    for (let index = 0; index < 3; index += 1) {
      receipts.push(await appendMerchantOnboardingRouteReceipt(receipts[index - 1] ?? null, receiptInput(index)));
    }
    const edited = receipts.map((receipt, index) =>
      index === 1 ? { ...receipt, kybProvider: 'kyb-rogue' } : receipt,
    );
    const editedResult = await verifyMerchantOnboardingRouteReceiptChain(edited);
    expect(editedResult).toEqual({ ok: false, brokenAt: 1, reason: 'digest mismatch' });
    const gapResult = await verifyMerchantOnboardingRouteReceiptChain([receipts[0], receipts[2]]);
    expect(gapResult.ok).toBe(false);
    expect(gapResult.ok === false ? gapResult.reason : '').toBe('sequence gap or unknown receipt version');
    const malformed = await verifyMerchantOnboardingRouteReceiptChain([
      { ...receipts[0], settlementCurrency: 'usd' },
    ]);
    expect(malformed).toEqual({ ok: false, brokenAt: 0, reason: 'receipt fields are invalid' });
  });
  it('refuses invalid receipt inputs', async () => {
    for (const invalid of [
      receiptInput(0, { receiptId: '' }),
      receiptInput(0, { jurisdiction: 'usa' }),
      receiptInput(0, { settlementCurrency: 'usd' }),
      receiptInput(0, { tableVersion: 0 }),
      receiptInput(0, { kid: 'kid!' }),
      receiptInput(0, { kybProvider: '' }),
      receiptInput(0, { payoutRail: 'rail/' }),
      receiptInput(0, { manualReview: undefined as unknown as boolean }),
      receiptInput(0, { issuedAt: 0 }),
    ]) {
      await expect(appendMerchantOnboardingRouteReceipt(null, invalid)).rejects.toThrow(MerchantOnboardingRoutingError);
    }
  });
});
