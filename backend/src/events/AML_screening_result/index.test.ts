import { describe, expect, it, vi } from 'vitest';
import {
  AmlScreeningRegionRouter,
  classifyRiskBand,
  resolveAmlRegionRule,
  type AmlObservabilityEvent,
  type AmlRegionTransport,
  type AmlScreeningResultEvent,
} from './index';

function makeEvent(overrides: Partial<AmlScreeningResultEvent> = {}): AmlScreeningResultEvent {
  return {
    eventId: 'evt-aml-1',
    screeningId: 'scr-100',
    tenantId: 'tenant-alpha',
    subjectId: 'subj-42',
    countryCode: 'DE',
    currency: 'EUR',
    amountMinor: 250_000,
    decision: 'clear',
    riskScore: 18,
    hits: [],
    provider: 'comply-engine',
    evaluatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('AmlScreeningRegionRouter (#1723)', () => {
  it('routes events to regional compliance queues and resolves unknown countries to GLOBAL', async () => {
    const dispatched: Array<{ queue: string; region: string; decision: string }> = [];
    const transport: AmlRegionTransport = {
      dispatch: vi.fn(async (queue, payload) => {
        dispatched.push({ queue, region: payload.region, decision: payload.effectiveDecision });
      }),
    };
    const telemetry: AmlObservabilityEvent[] = [];
    const router = new AmlScreeningRegionRouter({
      transport,
      clock: () => 1_700_000_100_000,
      onTelemetry: (e) => telemetry.push(e),
    });

    const eu = await router.route(makeEvent({ eventId: 'e-eu', countryCode: 'DE', riskScore: 20 }));
    const us = await router.route(makeEvent({ eventId: 'e-us', countryCode: 'US', riskScore: 60 }));
    const sg = await router.route(makeEvent({ eventId: 'e-sg', countryCode: 'SG', riskScore: 76 }));
    const unk = await router.route(makeEvent({ eventId: 'e-zz', countryCode: 'ZZ', riskScore: 10 }));

    expect(eu.region).toBe('EU');
    expect(eu.queueName).toBe('aml.eu.amld6');
    expect(eu.effectiveDecision).toBe('clear');

    expect(us.region).toBe('US');
    expect(us.effectiveDecision).toBe('review');
    expect(us.requiresManualReview).toBe(true);

    expect(sg.region).toBe('SG');
    expect(sg.effectiveDecision).toBe('block');

    expect(unk.region).toBe('GLOBAL');
    expect(unk.queueName).toBe('aml.global.default');

    expect(dispatched).toHaveLength(4);
    expect(router.getMetrics().escalatedByRegionPolicy).toBe(2);
    expect(telemetry.filter((t) => t.type === 'aml.event.routed')).toHaveLength(4);
  });

  it('escalates PEP hits in strict regions and blocks any sanctions hit immediately', async () => {
    const transport: AmlRegionTransport = { dispatch: vi.fn(async () => {}) };
    const router = new AmlScreeningRegionRouter({ transport });

    const pepUk = await router.route(
      makeEvent({
        eventId: 'e-pep-uk',
        countryCode: 'GB',
        decision: 'clear',
        riskScore: 30,
        hits: [{ listId: 'pep-1', category: 'pep', score: 30, reason: 'PEP match' }],
      }),
    );
    expect(pepUk.effectiveDecision).toBe('escalate');
    expect(pepUk.requiresManualReview).toBe(true);

    const sanctionsApac = await router.route(
      makeEvent({
        eventId: 'e-sanct-au',
        countryCode: 'AU',
        decision: 'review',
        riskScore: 40,
        hits: [{ listId: 'ofac-sdn', category: 'sanctions', score: 95, reason: 'Exact sanctions match' }],
      }),
    );
    expect(sanctionsApac.effectiveDecision).toBe('block');
    expect(classifyRiskBand(90)).toBe('critical');
    expect(resolveAmlRegionRule('br').region).toBe('LATAM');
  });

  it('deduplicates replayed eventIds within the dedupe window and expires after TTL', async () => {
    let now = 10_000;
    const transport: AmlRegionTransport = { dispatch: vi.fn(async () => {}) };
    const router = new AmlScreeningRegionRouter({
      transport,
      clock: () => now,
      dedupeWindowMs: 5_000,
    });

    const first = await router.route(makeEvent({ eventId: 'evt-dup' }));
    const second = await router.route(makeEvent({ eventId: 'evt-dup' }));
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(transport.dispatch).toHaveBeenCalledTimes(1);

    now += 6_000;
    const third = await router.route(makeEvent({ eventId: 'evt-dup' }));
    expect(third.deduplicated).toBe(false);
    expect(transport.dispatch).toHaveBeenCalledTimes(2);
  });

  it('fails over to fallback transport and records dead letters when all transports fail', async () => {
    const telemetry: AmlObservabilityEvent[] = [];
    const failingPrimary: AmlRegionTransport = {
      dispatch: vi.fn().mockRejectedValue(new Error('primary broker down')),
    };
    const healthyFallback: AmlRegionTransport = {
      dispatch: vi.fn(async () => {}),
    };

    const withFallback = new AmlScreeningRegionRouter({
      transport: failingPrimary,
      fallbackTransport: healthyFallback,
      onTelemetry: (e) => telemetry.push(e),
    });
    const res = await withFallback.route(makeEvent({ eventId: 'evt-fb', countryCode: 'US' }));
    expect(res.queueName).toBe('aml.fallback.us');
    expect(withFallback.getMetrics().fallbackDispatches).toBe(1);

    const noFallback = new AmlScreeningRegionRouter({
      transport: failingPrimary,
      onTelemetry: (e) => telemetry.push(e),
    });
    await expect(noFallback.route(makeEvent({ eventId: 'evt-dlq', countryCode: 'US' }))).rejects.toThrow(
      /AML routing failed/,
    );
    expect(noFallback.getDeadLetters()).toHaveLength(1);
    expect(noFallback.getMetrics().deadLettered).toBe(1);
    expect(telemetry.some((t) => t.type === 'aml.event.dead_lettered')).toBe(true);
  });

  it('rejects malformed events fail-closed and increments rejected counter', async () => {
    const transport: AmlRegionTransport = { dispatch: vi.fn(async () => {}) };
    const router = new AmlScreeningRegionRouter({ transport });

    await expect(router.route(makeEvent({ countryCode: 'INVALID' }))).rejects.toThrow(/countryCode/);
    await expect(router.route(makeEvent({ riskScore: 120 }))).rejects.toThrow(/riskScore/);
    expect(router.getMetrics().rejected).toBe(2);
    expect(transport.dispatch).not.toHaveBeenCalled();
  });
});
