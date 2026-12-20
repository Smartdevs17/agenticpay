import { describe, expect, it, vi } from 'vitest';
import { EscrowReleaseEventBus } from '../../events/escrow_release.js';
import {
  EscrowReleaseError,
  EscrowReleaseService,
  JurisdictionalEscrowRouter,
  type EscrowRailDispatcher,
} from './index.js';

describe('EscrowReleaseService with jurisdictional routing (#1734)', () => {
  it('routes by specificity: subdivision -> country -> region -> default', async () => {
    const now = () => 1_700_000_000_000;
    const bus = new EscrowReleaseEventBus({ now });
    const service = new EscrowReleaseService({ events: bus, now });

    // Subdivision match: US-NY (has 300s cooling-off and nydfs_bitlicense tag)
    const ny = await service.release({
      escrowId: 'esc_ny_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 100_000,
      currency: 'USD',
      idempotencyKey: 'idem_ny_1',
      jurisdiction: 'US-NY',
      correlationId: 'trace_ny',
    });
    expect(ny.status).toBe('released');
    expect(ny.route.matchedTarget).toBe('US-NY');
    expect(ny.route.matchScope).toBe('subdivision');
    expect(ny.route.rail).toBe('ach');
    expect(ny.route.complianceTags).toContain('nydfs_bitlicense');
    expect(ny.availableAt).toBe(1_700_000_300_000);
    expect(ny.railReference).toMatch(/^ach_/);

    // Country fallback for un-specialized US subdivision: US-CA -> US
    const ca = await service.release({
      escrowId: 'esc_ca_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 250_000,
      currency: 'USDC',
      idempotencyKey: 'idem_ca_1',
      jurisdiction: 'US-CA',
    });
    expect(ca.route.matchedTarget).toBe('US');
    expect(ca.route.matchScope).toBe('country');
    expect(ca.route.rail).toBe('ach');

    // Regional group match: DE -> EEA (SEPA Instant)
    const de = await service.release({
      escrowId: 'esc_de_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_2',
      amountMinor: 50_000,
      currency: 'EUR',
      idempotencyKey: 'idem_de_1',
      jurisdictionSignals: {
        billingAddress: { country: 'DE' },
        ipGeo: { country: 'US' },
      },
    });
    expect(de.route.jurisdiction).toBe('DE');
    expect(de.route.source).toBe('billing_address');
    expect(de.route.matchedTarget).toBe('EEA');
    expect(de.route.matchScope).toBe('region');
    expect(de.route.rail).toBe('sepa_instant');

    expect(bus.snapshot()).toMatchObject({
      'escrow_release.routed': 3,
      'escrow_release.released': 3,
    });
  });

  it('places releases above the jurisdiction auto-release limit into held_for_review without rail dispatch', async () => {
    const dispatch = vi.fn();
    const dispatcher: EscrowRailDispatcher = { dispatch };
    const bus = new EscrowReleaseEventBus();
    const service = new EscrowReleaseService({ dispatcher, events: bus });

    const decision = await service.release({
      escrowId: 'esc_large_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 750_000, // exceeds US-NY 500_000 cap
      currency: 'USD',
      idempotencyKey: 'idem_large_1',
      jurisdiction: 'US-NY',
    });

    expect(decision.status).toBe('held_for_review');
    expect(decision.railReference).toBeNull();
    expect(decision.holdReason).toBe('amount_exceeds_jurisdiction_auto_release_limit');
    expect(dispatch).not.toHaveBeenCalled();
    expect(bus.snapshot()['escrow_release.held']).toBe(1);
  });

  it('fails closed on sanctioned/blocked jurisdictions, unmapped regions, and disallowed currencies', async () => {
    const bus = new EscrowReleaseEventBus();
    const service = new EscrowReleaseService({ events: bus });

    await expect(
      service.release({
        escrowId: 'esc_blocked_1',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 10_000,
        currency: 'USD',
        idempotencyKey: 'idem_blocked_1',
        jurisdiction: 'IR',
      }),
    ).rejects.toMatchObject({
      code: 'JURISDICTION_BLOCKED',
      status: 403,
    });

    await expect(
      service.release({
        escrowId: 'esc_unmapped_1',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 10_000,
        currency: 'JPY',
        idempotencyKey: 'idem_unmapped_1',
        jurisdiction: 'JP',
      }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_JURISDICTION',
      status: 422,
    });

    await expect(
      service.release({
        escrowId: 'esc_bad_ccy_1',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 10_000,
        currency: 'JPY',
        idempotencyKey: 'idem_bad_ccy_1',
        jurisdiction: 'GB',
      }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CURRENCY',
      status: 422,
    });

    expect(bus.snapshot()['escrow_release.blocked']).toBe(1);
    expect(bus.snapshot()['escrow_release.failed']).toBe(2);
  });

  it('replays identical idempotent requests, rejects payload conflicts, and blocks double-release', async () => {
    const dispatch = vi.fn(async () => ({
      railReference: 'faster_payments_ref_1',
      dispatchedAt: 1_700_000_000_000,
    }));
    const bus = new EscrowReleaseEventBus();
    const service = new EscrowReleaseService({ dispatcher: { dispatch }, events: bus });

    const first = await service.release({
      escrowId: 'esc_idem_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 25_000,
      currency: 'GBP',
      idempotencyKey: 'idem_key_1',
      jurisdiction: 'UK', // alias normalized to GB
    });
    expect(first.replayed).toBe(false);
    expect(first.route.jurisdiction).toBe('GB');

    const replay = await service.release({
      escrowId: 'esc_idem_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 25_000,
      currency: 'GBP',
      idempotencyKey: 'idem_key_1',
      jurisdiction: 'GB',
    });
    expect(replay.replayed).toBe(true);
    expect(replay.releaseId).toBe(first.releaseId);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(bus.snapshot()['escrow_release.replayed']).toBe(1);

    await expect(
      service.release({
        escrowId: 'esc_idem_1',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 99_999,
        currency: 'GBP',
        idempotencyKey: 'idem_key_1',
        jurisdiction: 'GB',
      }),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      status: 409,
    });

    await expect(
      service.release({
        escrowId: 'esc_idem_1',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 25_000,
        currency: 'GBP',
        idempotencyKey: 'idem_key_2',
        jurisdiction: 'GB',
      }),
    ).rejects.toMatchObject({
      code: 'ESCROW_ALREADY_RELEASED',
      status: 409,
    });
  });

  it('does not mark an escrow released when rail dispatch fails, allowing a clean retry', async () => {
    let attempts = 0;
    const dispatcher: EscrowRailDispatcher = {
      async dispatch() {
        attempts += 1;
        if (attempts === 1) throw new Error('rail timeout');
        return { railReference: 'stellar_usdc_ok', dispatchedAt: 1_700_000_005_000 };
      },
    };
    const service = new EscrowReleaseService({ dispatcher });

    await expect(
      service.release({
        escrowId: 'esc_retry_1',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 50_000,
        currency: 'USDC',
        idempotencyKey: 'idem_retry_1',
        jurisdiction: 'SG',
      }),
    ).rejects.toMatchObject({
      code: 'RAIL_DISPATCH_FAILED',
      status: 502,
    });

    const retry = await service.release({
      escrowId: 'esc_retry_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 50_000,
      currency: 'USDC',
      idempotencyKey: 'idem_retry_1',
      jurisdiction: 'SG',
    });
    expect(retry.status).toBe('released');
    expect(retry.railReference).toBe('stellar_usdc_ok');
    expect(retry.replayed).toBe(false);
  });

  it('supports custom fallback default rules and rejects duplicate route targets or invalid inputs', async () => {
    expect(
      () =>
        new JurisdictionalEscrowRouter({
          rules: [
            { target: 'US', rail: 'ach', allowedCurrencies: ['USD'] },
            { target: 'us', rail: 'stellar_usdc', allowedCurrencies: ['USDC'] },
          ],
        }),
    ).toThrow(EscrowReleaseError);

    const customRouter = new JurisdictionalEscrowRouter({
      blockedJurisdictions: ['KP'],
      rules: [
        { target: 'default', rail: 'stellar_usdc', allowedCurrencies: ['USDC'] },
      ],
    });
    const service = new EscrowReleaseService({ router: customRouter });

    const fallback = await service.release({
      escrowId: 'esc_br_1',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      amountMinor: 15_000,
      currency: 'USDC',
      idempotencyKey: 'idem_br_1',
      jurisdiction: 'BR',
    });
    expect(fallback.route.matchScope).toBe('default');
    expect(fallback.route.rail).toBe('stellar_usdc');

    await expect(
      service.release({
        escrowId: 'esc_bad_amt',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 0,
        currency: 'USDC',
        idempotencyKey: 'idem_bad_amt',
        jurisdiction: 'BR',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });

    await expect(
      service.release({
        escrowId: 'esc_no_jur',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        amountMinor: 100,
        currency: 'USDC',
        idempotencyKey: 'idem_no_jur',
      }),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_JURISDICTION' });
  });
});
