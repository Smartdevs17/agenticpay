import { describe, expect, it } from 'vitest';
import { FiatOnRampPolicyEngine } from '../../../packages/agent-sdk/fiat_on_ramp.js';
import {
  createOnRampQuote,
  executeOnRampOrder,
  getTenantOnRampPolicy,
  upsertTenantOnRampPolicy,
  type OnRampPortalDeps,
} from './index.js';

describe('developer-portal fiat_on_ramp endpoints (#1728)', () => {
  it('configures tenant policies behind admin step-up, issues quotes, commits orders, and reports daily headroom', async () => {
    const engine = new FiatOnRampPolicyEngine({ nowSeconds: () => 1_700_000_000 });
    const adminDeps: OnRampPortalDeps = {
      engine,
      authenticate: async () => ({ id: 'adm_1', role: 'admin', stepUpVerified: true }),
    };
    const opDeps: OnRampPortalDeps = {
      engine,
      authenticate: async () => ({ id: 'op_1', role: 'operator' }),
    };

    // Operator cannot mutate tenant policy (403)
    const denied = await upsertTenantOnRampPolicy(
      new Request('https://portal.local/api/fiat-on-ramp/policies', { method: 'PUT', body: '{}' }),
      opDeps,
    );
    expect(denied.status).toBe(403);

    // Admin configures policy
    const upsert = await upsertTenantOnRampPolicy(
      new Request('https://portal.local/api/fiat-on-ramp/policies', {
        method: 'PUT',
        body: JSON.stringify({
          tenantId: 'ten_portal',
          enabled: true,
          allowedFiatCurrencies: ['USD'],
          allowedCryptoAssets: ['USDC'],
          allowedPaymentMethods: ['card'],
          allowedCountries: ['US'],
          minAmountMinor: 500,
          maxSingleOrderMinor: 20_000,
          dailyLimitMinor: 50_000,
          requireKycTier: 'basic',
          feeBps: 100,
        }),
      }),
      adminDeps,
    );
    expect(upsert.status).toBe(200);

    // Operator creates a quote
    const quoteRes = await createOnRampQuote(
      new Request('https://portal.local/api/fiat-on-ramp/quotes', {
        method: 'POST',
        headers: { 'x-trace-id': 'tr_onramp_1' },
        body: JSON.stringify({
          tenantId: 'ten_portal',
          customerId: 'cust_1',
          country: 'US',
          fiatCurrency: 'USD',
          cryptoAsset: 'USDC',
          paymentMethod: 'card',
          amountMinor: 10_000,
          customerKycTier: 'basic',
        }),
      }),
      opDeps,
    );
    expect(quoteRes.status).toBe(200);
    const { quote } = (await quoteRes.json()) as { quote: { quoteId: string } };

    // Admin commits order with Idempotency-Key
    const orderRes = await executeOnRampOrder(
      new Request('https://portal.local/api/fiat-on-ramp/orders', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem_portal_1' },
        body: JSON.stringify({ tenantId: 'ten_portal', quoteId: quote.quoteId }),
      }),
      adminDeps,
    );
    expect(orderRes.status).toBe(200);

    // Operator inspects remaining daily allowance
    const getRes = await getTenantOnRampPolicy(
      new Request('https://portal.local/api/fiat-on-ramp/policies/ten_portal'),
      'ten_portal',
      opDeps,
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({
      dailyVolumeUsedMinor: 10_000,
      dailyVolumeRemainingMinor: 40_000,
    });
  });
});
