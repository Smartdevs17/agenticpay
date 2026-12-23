import { describe, expect, it } from 'vitest';
import { buildFraudSignalCardModel } from './fraud_signal';

describe('developer-portal/components/fraud_signal (#1718)', () => {
  it('builds partial-failure diagnostic banners and provider chips cleanly', () => {
    const card = buildFraudSignalCardModel({
      transactionId: 'tx-99',
      tenantId: 't-1',
      mode: 'degraded_partial',
      decision: 'review',
      compositeScore: 54,
      flags: ['partial_provider_failure'],
      succeededCount: 2,
      failedCount: 1,
      providers: [
        { providerId: 'velocity', status: 'ok', score: 39, flags: [], latencyMs: 12 },
        { providerId: 'geo-ip', status: 'timeout', score: null, flags: [], latencyMs: 500, error: 'timeout after 500ms' },
      ],
      evaluatedAtMs: 1_700_000_000_000,
    });

    expect(card.showPartialFailureBanner).toBe(true);
    expect(card.bannerMessage).toContain('geo-ip');
    expect(card.scoreLabel).toBe('54 / 100');
    expect(card.providerChips).toEqual([
      { id: 'velocity', state: 'ok', detail: 'score=39' },
      { id: 'geo-ip', state: 'timeout', detail: 'timeout after 500ms' },
    ]);
  });
});
