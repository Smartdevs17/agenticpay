import { describe, expect, it } from 'vitest';
import { PayoutDestinationScreenController } from './payout_destination.js';

describe('mobile PayoutDestinationScreenController (#1729)', () => {
  it('loads regional corridors on country selection, saves masked destinations, and reports field errors', () => {
    const events: string[] = [];
    const screen = new PayoutDestinationScreenController({
      onEvent: (name) => events.push(name),
    });

    const ukState = screen.selectCountry('UK');
    expect(ukState.selectedCountry).toBe('GB');
    expect(ukState.region).toBe('UK');
    expect(ukState.availableCorridors.map((c) => c.rail)).toEqual(['bank_fps', 'stellar_wallet']);

    const bad = screen.submit({
      destinationId: 'dst_uk_bad',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      country: 'GB',
      currency: 'GBP',
      accountHolderName: 'Grace Hopper',
      sortCode: '12',
      accountNumber: '12345678',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.field).toBe('sortCode');

    const ok = screen.submit({
      destinationId: 'dst_uk_ok',
      tenantId: 'ten_1',
      beneficiaryId: 'ben_1',
      country: 'GB',
      currency: 'GBP',
      accountHolderName: 'Grace Hopper',
      sortCode: '20-00-00',
      accountNumber: '12345678',
    });
    expect(ok.ok).toBe(true);
    expect(screen.getState().savedDestinations).toHaveLength(1);
    expect(screen.getState().savedDestinations[0]?.maskedDisplay).toBe('FPS ****5678');

    const blocked = screen.selectCountry('IR');
    expect(blocked.region).toBeNull();
    expect(blocked.lastError?.code).toBe('REGION_BLOCKED');
    expect(events).toContain('mobile_payout_destination.saved');
  });
});
