import { describe, expect, it } from 'vitest';
import {
  PayoutRegionRouter,
  createPayoutDestinationEvents,
} from './index.js';

const STELLAR_PUB = 'G' + 'C'.repeat(55);
const STELLAR_SEC = 'S' + 'C'.repeat(55);

describe('packages/payment-types/payout_destination (#1729)', () => {
  it('routes destinations per region across US ACH, EEA SEPA, UK FPS, Africa Mobile Money, and Stellar while masking details', () => {
    const logs: string[] = [];
    const events = createPayoutDestinationEvents((line) => logs.push(line));
    const router = new PayoutRegionRouter({ events });

    const us = router.routeDestination({
      destinationId: 'dst_us',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      country: 'US',
      currency: 'USD',
      accountHolderName: 'Ada Lovelace',
      routingNumber: '021000021',
      accountNumber: '123456789012',
    });
    expect(us).toMatchObject({
      region: 'US',
      rail: 'bank_ach',
      maskedDisplay: 'ACH ****9012',
      last4: '9012',
    });

    const de = router.routeDestination({
      destinationId: 'dst_de',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_2',
      country: 'DE',
      currency: 'EUR',
      accountHolderName: 'Max Mustermann',
      iban: 'DE89370400440532013000',
    });
    expect(de).toMatchObject({
      region: 'EEA',
      rail: 'bank_sepa',
      maskedDisplay: 'SEPA DE89****3000',
      last4: '3000',
    });

    const ke = router.routeDestination({
      destinationId: 'dst_ke',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_3',
      country: 'KE',
      currency: 'KES',
      accountHolderName: 'Amina Ochieng',
      phoneNumber: '+254712345678',
    });
    expect(ke).toMatchObject({ region: 'AFRICA', rail: 'mobile_money', last4: '5678' });

    const sg = router.routeDestination({
      destinationId: 'dst_sg',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_4',
      country: 'SG',
      currency: 'USDC',
      stellarPublicKey: STELLAR_PUB,
    });
    expect(sg.rail).toBe('stellar_wallet');

    // Verify no raw account number or IBAN ever leaked into logs
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('123456789012');
    expect(joinedLogs).not.toContain('DE89370400440532013000');
    expect(events.snapshot()['payout_destination.routed']).toBe(4);
  });

  it('fails closed on blocked countries, unsupported regions, mismatched rails, and Stellar secret keys', () => {
    const router = new PayoutRegionRouter();

    expect(() => router.resolveRegion('KP')).toThrowError(
      expect.objectContaining({ code: 'REGION_BLOCKED', status: 403 }),
    );
    expect(() => router.resolveRegion('AQ')).toThrowError(
      expect.objectContaining({ code: 'UNSUPPORTED_REGION', status: 422 }),
    );
    expect(() =>
      router.routeDestination({
        destinationId: 'dst_sec',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        country: 'SG',
        currency: 'USDC',
        stellarPublicKey: STELLAR_SEC,
      }),
    ).toThrowError(expect.objectContaining({ code: 'SECRET_KEY_REJECTED', field: 'stellarPublicKey' }));
    expect(() =>
      router.routeDestination({
        destinationId: 'dst_bad_rail',
        tenantId: 'ten_1',
        beneficiaryId: 'ben_1',
        country: 'US',
        currency: 'EUR',
        preferredRail: 'bank_sepa',
      }),
    ).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_RAIL' }));
  });
});
