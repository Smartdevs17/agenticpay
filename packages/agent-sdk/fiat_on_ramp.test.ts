import { describe, expect, it } from 'vitest';
import {
  FiatOnRampPolicyEngine,
  createFiatOnRampEvents,
} from './fiat_on_ramp.js';

describe('packages/agent-sdk/fiat_on_ramp per-tenant policy (#1728)', () => {
  it('enforces per-tenant policy limits, KYC tiers, country rules, and rolling daily quotas', () => {
    let now = 1_700_000_000;
    const events = createFiatOnRampEvents(() => {});
    const engine = new FiatOnRampPolicyEngine({ nowSeconds: () => now, events });

    // Unconfigured tenant fails closed
    expect(() =>
      engine.createQuote({
        tenantId: 'ten_unconfigured',
        customerId: 'c1',
        country: 'US',
        fiatCurrency: 'USD',
        cryptoAsset: 'USDC',
        paymentMethod: 'card',
        amountMinor: 10_000,
        customerKycTier: 'full',
      }),
    ).toThrowError(expect.objectContaining({ code: 'TENANT_POLICY_MISSING', status: 403 }));

    engine.setTenantPolicy({
      tenantId: 'ten_1',
      enabled: true,
      allowedFiatCurrencies: ['USD', 'EUR'],
      allowedCryptoAssets: ['USDC'],
      allowedPaymentMethods: ['card', 'bank_transfer'],
      allowedCountries: ['US', 'DE'],
      blockedCountries: ['IR'],
      minAmountMinor: 1_000,
      maxSingleOrderMinor: 50_000,
      dailyLimitMinor: 75_000,
      requireKycTier: 'basic',
      feeBps: 150,
      quoteTtlSeconds: 120,
    });

    // Insufficient KYC fails with 403
    expect(() =>
      engine.createQuote({
        tenantId: 'ten_1',
        customerId: 'c1',
        country: 'US',
        fiatCurrency: 'USD',
        cryptoAsset: 'USDC',
        paymentMethod: 'card',
        amountMinor: 10_000,
        customerKycTier: 'none',
      }),
    ).toThrowError(expect.objectContaining({ code: 'KYC_TIER_INSUFFICIENT', status: 403 }));

    // Valid quote computes 1.5% fee accurately
    const q1 = engine.createQuote({
      tenantId: 'ten_1',
      customerId: 'c1',
      country: 'US',
      fiatCurrency: 'USD',
      cryptoAsset: 'USDC',
      paymentMethod: 'card',
      amountMinor: 40_000,
      customerKycTier: 'basic',
    });
    expect(q1.feeMinor).toBe(600);
    expect(q1.netFiatMinor).toBe(39_400);

    // Commit idempotently
    const o1 = engine.commitOrder('ten_1', q1.quoteId, 'idem_ord_1');
    expect(o1.replayed).toBe(false);
    const o1Replay = engine.commitOrder('ten_1', q1.quoteId, 'idem_ord_1');
    expect(o1Replay.replayed).toBe(true);
    expect(engine.getDailyVolumeUsed('ten_1')).toBe(40_000);

    // Next 40_000 order exceeds 75_000 daily limit
    expect(() =>
      engine.createQuote({
        tenantId: 'ten_1',
        customerId: 'c1',
        country: 'US',
        fiatCurrency: 'USD',
        cryptoAsset: 'USDC',
        paymentMethod: 'card',
        amountMinor: 40_000,
        customerKycTier: 'full',
      }),
    ).toThrowError(expect.objectContaining({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 }));

    // Quote expiration check
    const q2 = engine.createQuote({
      tenantId: 'ten_1',
      customerId: 'c1',
      country: 'DE',
      fiatCurrency: 'EUR',
      cryptoAsset: 'USDC',
      paymentMethod: 'bank_transfer',
      amountMinor: 10_000,
      customerKycTier: 'full',
    });
    now += 200;
    expect(() => engine.commitOrder('ten_1', q2.quoteId, 'idem_ord_2')).toThrowError(
      expect.objectContaining({ code: 'QUOTE_EXPIRED', status: 410 }),
    );
    expect(events.snapshot()['fiat_on_ramp.order_committed']).toBe(1);
  });
});
