import { describe, expect, it, vi } from 'vitest';
import { createAmlScreeningPortalController } from './AML_screening_result';

describe('developer-portal AML_screening_result controller (#1723)', () => {
  it('ingests regional AML screening results and builds filtered dashboard summaries', async () => {
    const controller = createAmlScreeningPortalController({
      transport: { dispatch: vi.fn(async () => {}) },
      clock: () => 1_700_000_500_000,
    });

    await controller.ingestScreeningResult({
      eventId: 'p-1',
      screeningId: 'scr-1',
      tenantId: 't-1',
      subjectId: 'sub-1',
      countryCode: 'US',
      decision: 'clear',
      riskScore: 62,
      hits: [],
      provider: 'aml-v2',
      evaluatedAtMs: 1_700_000_400_000,
    });

    await controller.ingestScreeningResult({
      eventId: 'p-2',
      screeningId: 'scr-2',
      tenantId: 't-1',
      subjectId: 'sub-2',
      countryCode: 'DE',
      decision: 'block',
      riskScore: 92,
      hits: [{ listId: 'eu-sanctions', category: 'sanctions', score: 92, reason: 'Sanctions hit' }],
      provider: 'aml-v2',
      evaluatedAtMs: 1_700_000_450_000,
    });

    const all = controller.getDashboardView();
    expect(all.totalProcessed).toBe(2);
    expect(all.deadLetterCount).toBe(0);

    const usSummary = all.regionSummaries.find((s) => s.region === 'US');
    expect(usSummary?.pendingReview).toBe(1);
    const euSummary = all.regionSummaries.find((s) => s.region === 'EU');
    expect(euSummary?.blocked).toBe(1);

    const onlyEu = controller.getDashboardView('EU');
    expect(onlyEu.rows).toHaveLength(1);
    expect(onlyEu.rows[0].eventId).toBe('p-2');
  });
});
