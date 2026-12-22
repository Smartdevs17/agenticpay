import { describe, expect, it } from 'vitest';
import {
  MERCHANT_ONBOARDING_ROUTING_FORMAT,
  parseMerchantOnboardingRoutingKeyRing,
  signMerchantOnboardingRoutingTable,
  type MerchantOnboardingRoutingTable,
} from '../../../contracts/receipt_chain/merchant_onboarding/index.js';
import {
  InMemoryMerchantOnboardingRouteReceiptStore,
  MerchantOnboardingJurisdictionRouter,
  createMerchantOnboardingRoutingMetrics,
  type MerchantOnboardingRoutingEnv,
  type MerchantOnboardingRoutingEvent,
} from './merchant_onboarding.js';
const NOW = 1_800_000_000;
// Test-only key material, generated for this file; never used anywhere else.
const SECRET_A = btoa('a'.repeat(32));
const SECRET_B = btoa('b'.repeat(48));
const TABLE: MerchantOnboardingRoutingTable = {
  format: MERCHANT_ONBOARDING_ROUTING_FORMAT,
  version: 6,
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
      requiredDocuments: ['business_registration', 'california_seller_permit'],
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
  ],
};
function envFor(keys: string, activeKid: string, tableJson: string): MerchantOnboardingRoutingEnv {
  return {
    MERCHANT_ONBOARDING_ROUTING_KEYS: keys,
    MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: activeKid,
    MERCHANT_ONBOARDING_ROUTING_TABLE: tableJson,
  };
}
async function signedTableJson(kid: 'a' | 'b') {
  const ring = await (kid === 'a'
    ? signRing('2026-q4', SECRET_A)
    : signRing('2027-q1', SECRET_B));
  return JSON.stringify(await signMerchantOnboardingRoutingTable(TABLE, ring));
}
async function signRing(activeKid: string, secret: string) {
  return parseMerchantOnboardingRoutingKeyRing({
    MERCHANT_ONBOARDING_ROUTING_KEYS:
      activeKid === '2026-q4' ? `2026-q4:${secret}` : `2026-q4:${SECRET_A},2027-q1:${secret}`,
    MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: activeKid,
  });
}
function baseApplication(overrides: Partial<Parameters<MerchantOnboardingJurisdictionRouter['routeApplication']>[0]> = {}) {
  return {
    applicationId: 'app-1001',
    tenantId: 'tenant-1',
    merchantId: 'merchant-1',
    countryCode: 'us',
    subdivisionCode: 'ca',
    settlementCurrency: 'usd',
    projectedMonthlyVolumeUsd: 120_000,
    ...overrides,
  };
}
function baseEnv(tableJson: string): MerchantOnboardingRoutingEnv {
  return envFor(`2026-q4:${SECRET_A}`, '2026-q4', tableJson);
}
async function makeRouter(env: MerchantOnboardingRoutingEnv, events: MerchantOnboardingRoutingEvent[]) {
  const metrics = createMerchantOnboardingRoutingMetrics();
  const store = new InMemoryMerchantOnboardingRouteReceiptStore();
  const router = new MerchantOnboardingJurisdictionRouter({
    env,
    store,
    now: () => NOW,
    metrics,
    onEvent: (event) => events.push(event),
  });
  return { router, metrics, store };
}
describe('MerchantOnboardingJurisdictionRouter (#1743)', () => {
  it('routes a subdivision application, appends one chained receipt and replays retries', async () => {
    const events: MerchantOnboardingRoutingEvent[] = [];
    const { router, metrics } = await makeRouter(baseEnv(await signedTableJson('a')), events);
    const first = await router.routeApplication(baseApplication());
    expect(first.status).toBe(200);
    expect(first.code).toBe('ROUTE_RESOLVED_MANUAL_REVIEW');
    expect(first.replayed).toBe(false);
    expect(first.route?.matchedJurisdiction).toBe('US-CA');
    expect(first.route?.reviewerQueue).toBe('queue-us-ca');
    expect(first.route?.requiredDocuments).toEqual(['business_registration', 'california_seller_permit']);
    expect(first.receipt?.sequence).toBe(0);
    expect(first.receipt?.jurisdiction).toBe('US-CA');
    const retry = await router.routeApplication(baseApplication());
    expect(retry.status).toBe(200);
    expect(retry.code).toBe('ROUTE_RESOLVED_MANUAL_REVIEW');
    expect(retry.replayed).toBe(true);
    expect(retry.receipt?.digest).toBe(first.receipt?.digest);
    expect(await router.listReceipts()).toHaveLength(1);
    expect(metrics.applicationsRouted).toBe(1);
    expect(metrics.manualReviewsQueued).toBe(1);
    expect(metrics.receiptsAppended).toBe(1);
    expect(metrics.receiptsReplayed).toBe(1);
    expect(metrics.applicationsRejected).toBe(0);
    expect(await router.verifyReceiptChain()).toBe(true);
    expect(events.map((event) => event.type)).toEqual([
      'merchant_onboarding_routing.table_verified',
      'merchant_onboarding_routing.routed',
      'merchant_onboarding_routing.receipt_replayed',
    ]);
    const routed = events[1] as Extract<MerchantOnboardingRoutingEvent, { type: 'merchant_onboarding_routing.routed' }>;
    expect(routed).toMatchObject({
      applicationId: 'app-1001',
      jurisdiction: 'US-CA',
      tableVersion: 6,
      manualReview: true,
      receiptHead: first.receipt?.digest,
    });
  });
  it('routes country-level applications without manual review and chains their receipts', async () => {
    const events: MerchantOnboardingRoutingEvent[] = [];
    const { router, metrics } = await makeRouter(baseEnv(await signedTableJson('a')), events);
    const us = await router.routeApplication(
      baseApplication({ applicationId: 'app-1002', subdivisionCode: undefined, settlementCurrency: 'USD' }),
    );
    const de = await router.routeApplication(
      baseApplication({
        applicationId: 'app-1003',
        countryCode: 'de',
        subdivisionCode: undefined,
        settlementCurrency: 'eur',
      }),
    );
    expect(us.code).toBe('ROUTE_RESOLVED');
    expect(us.route?.matchedJurisdiction).toBe('US');
    expect(us.route?.kybProvider).toBe('kyb-global');
    expect(de.code).toBe('ROUTE_RESOLVED');
    expect(de.route?.payoutRail).toBe('sepa-eur');
    const receipts = await router.listReceipts();
    expect(receipts.map((receipt) => receipt.receiptId)).toEqual(['app-1002', 'app-1003']);
    expect(receipts[1].previousDigest).toBe(receipts[0].digest);
    expect(await router.verifyReceiptChain()).toBe(true);
    expect(metrics.manualReviewsQueued).toBe(0);
    expect(metrics.applicationsRouted).toBe(2);
  });
  it('rejects unmapped jurisdictions and unsupported settlement currencies', async () => {
    const events: MerchantOnboardingRoutingEvent[] = [];
    const { router, metrics } = await makeRouter(baseEnv(await signedTableJson('a')), events);
    const unmapped = await router.routeApplication(baseApplication({ applicationId: 'app-2001', countryCode: 'br' }));
    expect(unmapped.status).toBe(422);
    expect(unmapped.code).toBe('JURISDICTION_UNMAPPED');
    expect(unmapped.details?.[0]).toBe('UNMAPPED_JURISDICTION');
    const currency = await router.routeApplication(
      baseApplication({ applicationId: 'app-2002', settlementCurrency: 'jpy' }),
    );
    expect(currency.status).toBe(422);
    expect(currency.code).toBe('SETTLEMENT_CURRENCY_UNSUPPORTED');
    expect(await router.listReceipts()).toHaveLength(0);
    expect(metrics.applicationsRejected).toBe(2);
    expect(metrics.applicationsRouted).toBe(0);
    expect(
      events.filter((event) => event.type === 'merchant_onboarding_routing.rejected').map(
        (event) => (event as Extract<MerchantOnboardingRoutingEvent, { type: 'merchant_onboarding_routing.rejected' }>).code,
      ),
    ).toEqual(['JURISDICTION_UNMAPPED', 'SETTLEMENT_CURRENCY_UNSUPPORTED']);
  });
  it('rejects invalid application payloads without consulting the table', async () => {
    const events: MerchantOnboardingRoutingEvent[] = [];
    const { router, metrics } = await makeRouter(baseEnv(await signedTableJson('a')), events);
    const invalid = await router.routeApplication(
      baseApplication({ applicationId: '', merchantId: 'bad id', countryCode: 'usa' }),
    );
    expect(invalid.status).toBe(400);
    expect(invalid.code).toBe('INVALID_APPLICATION');
    expect(invalid.details).toEqual([
      'applicationId is invalid',
      'merchantId is invalid',
      'countryCode must be a 2-letter ISO code',
    ]);
    expect(metrics.applicationsRejected).toBe(1);
    expect(events[0]?.type).toBe('merchant_onboarding_routing.rejected');
  });
  it('fails closed with 503 when the table is missing, malformed or does not verify', async () => {
    const events: MerchantOnboardingRoutingEvent[] = [];
    const tableJson = await signedTableJson('a');
    for (const env of [
      { MERCHANT_ONBOARDING_ROUTING_KEYS: `2026-q4:${SECRET_A}`, MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID: '2026-q4' },
      envFor(`2026-q4:${SECRET_A}`, '2026-q4', '{not json'),
      envFor(`2026-q4:${SECRET_A}`, '2026-q4', JSON.stringify(tamperedSignedTable(JSON.parse(tableJson)))),
    ]) {
      const { router, metrics } = await makeRouter(env as MerchantOnboardingRoutingEnv, events);
      const result = await router.routeApplication(baseApplication());
      expect(result.status).toBe(503);
      expect(result.code).toBe('ROUTING_TABLE_REJECTED');
      expect(result.replayed).toBe(false);
      expect(await router.listReceipts()).toHaveLength(0);
      expect(metrics.tablesRejected).toBe(1);
    }
    expect(
      events.filter((event) => event.type === 'merchant_onboarding_routing.table_rejected').map(
        (event) => (event as Extract<MerchantOnboardingRoutingEvent, { type: 'merchant_onboarding_routing.table_rejected' }>).code,
      ),
    ).toEqual(['MALFORMED', 'MALFORMED', 'BAD_SIGNATURE']);
  });
  it('refuses a table signed with an unknown kid and flags retiring keys through metrics', async () => {
    const events: MerchantOnboardingRoutingEvent[] = [];
    const oldKidTable = await signedTableJson('a');
    const rotatingEnv = envFor(
      `2026-q4:${SECRET_A},2027-q1:${SECRET_B}`,
      '2027-q1',
      oldKidTable,
    );
    const { router, metrics } = await makeRouter(rotatingEnv, events);
    const routed = await router.routeApplication(
      baseApplication({ applicationId: 'app-3001', subdivisionCode: undefined, settlementCurrency: 'USD' }),
    );
    expect(routed.status).toBe(200);
    expect(routed.code).toBe('ROUTE_RESOLVED');
    expect(metrics.retiringKeyUses).toBe(1);
    const verified = events[0] as Extract<
      MerchantOnboardingRoutingEvent,
      { type: 'merchant_onboarding_routing.table_verified' }
    >;
    expect(verified).toMatchObject({ version: 6, kid: '2026-q4', retiringKey: true });
    const unknownKidEnv = envFor(`2027-q1:${SECRET_B}`, '2027-q1', oldKidTable);
    const { router: unknownRouter } = await makeRouter(unknownKidEnv, []);
    const refused = await unknownRouter.routeApplication(baseApplication({ applicationId: 'app-3002' }));
    expect(refused.status).toBe(503);
    expect(refused.code).toBe('ROUTING_TABLE_REJECTED');
    expect(refused.details?.[0]).toBe('UNKNOWN_KID');
  });
  it('reports a broken receipt chain when the persisted receipts were edited', async () => {
    const store = new TamperingReceiptStore();
    const router = new MerchantOnboardingJurisdictionRouter({
      env: baseEnv(await signedTableJson('a')),
      store,
      now: () => NOW,
    });
    await router.routeApplication(baseApplication({ applicationId: 'app-4001', subdivisionCode: undefined }));
    await router.routeApplication(
      baseApplication({ applicationId: 'app-4002', countryCode: 'de', subdivisionCode: undefined, settlementCurrency: 'EUR' }),
    );
    expect(store.tamper).toBe(false);
    expect(await router.verifyReceiptChain()).toBe(true);
    // Flip the stored boundary the way a rogue writer would.
    store.tamper = true;
    expect(await router.verifyReceiptChain()).toBe(false);
  });
});
/** Persistence boundary that hands back an edited receipt once asked to. */
class TamperingReceiptStore extends InMemoryMerchantOnboardingRouteReceiptStore {
  public tamper = false;
  async listReceipts() {
    const receipts = [...(await super.listReceipts())];
    if (this.tamper && receipts.length > 0) {
      receipts[0] = { ...receipts[0], jurisdiction: 'DE' };
    }
    return receipts;
  }
}
function tamperedSignedTable(signed: Record<string, unknown>): Record<string, unknown> {
  const table = signed.table as { rules: Array<Record<string, unknown>> };
  return {
    ...signed,
    table: {
      ...table,
      rules: table.rules.map((rule) =>
        rule.jurisdiction === 'DE' ? { ...rule, kybProvider: 'kyb-rogue' } : rule,
      ),
    },
  };
}
