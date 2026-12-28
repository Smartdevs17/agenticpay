import { describe, expect, it } from 'vitest';
import {
  AmlScreeningError,
  AmlScreeningRouter,
  createAmlScreeningObservability,
  createDefaultRegionRoutes,
  evaluateAmlDecision,
  resolveRegionForCountry,
  type AmlProviderExecutor,
  type RegionRouteConfig,
} from './index.js';

describe('AML screening result with per-region routing', () => {
  it('resolves ISO-2 country codes to canonical regulatory regions', () => {
    expect(resolveRegionForCountry('DE')).toBe('EU');
    expect(resolveRegionForCountry('gb')).toBe('UK');
    expect(resolveRegionForCountry('US')).toBe('US');
    expect(resolveRegionForCountry('SG')).toBe('APAC');
    expect(resolveRegionForCountry('BR')).toBe('LATAM');
    expect(resolveRegionForCountry('ZA')).toBe('GLOBAL');
    expect(() => resolveRegionForCountry('USA')).toThrow(AmlScreeningError);
  });

  it('routes screening requests per region with regional risk thresholds and hashed PII', async () => {
    const calledRegions: string[] = [];
    const executor: AmlProviderExecutor = async (target, req) => {
      calledRegions.push(`${target.providerId}:${target.region}:${req.regime}`);
      return {
        riskScore: 50, // manual_review in EU (threshold 45), clear in US (threshold 55)
        matchedLists: [],
        providerReference: `ref-${target.region}`,
        latencyMs: 18,
      };
    };

    const obs = createAmlScreeningObservability();
    const router = new AmlScreeningRouter({
      executor,
      observability: obs,
      now: () => Date.parse('2026-12-28T12:00:00Z'),
    });

    const eu = await router.screenAndRecord(
      {
        tenantId: 'tenant-acme',
        subjectId: 'cust-secret-001',
        idempotencyKey: 'idem-eu-0001',
        countryCode: 'DE',
        amountMinor: 50000,
        currency: 'EUR',
      },
      { traceId: 'trace-1', requestId: 'req-1' },
    );

    const us = await router.screenAndRecord({
      tenantId: 'tenant-acme',
      subjectId: 'cust-secret-001',
      idempotencyKey: 'idem-us-0001',
      countryCode: 'US',
      amountMinor: 50000,
      currency: 'USD',
    });

    expect(eu.replayed).toBe(false);
    expect(eu.event.routedRegion).toBe('EU');
    expect(eu.event.regime).toBe('AMLD6');
    expect(eu.event.decision).toBe('manual_review');
    expect(eu.event.residencyEnforced).toBe(true);
    expect(eu.event.subjectHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(eu.event)).not.toContain('cust-secret-001');
    expect(eu.event.traceId).toBe('trace-1');

    expect(us.event.routedRegion).toBe('US');
    expect(us.event.regime).toBe('FINCEN');
    expect(us.event.decision).toBe('clear');

    expect(calledRegions).toEqual([
      'eu-amld6-primary:EU:AMLD6',
      'us-fincen-primary:US:FINCEN',
    ]);

    const metrics = obs.getMetrics();
    expect(metrics.screenedTotal).toBe(2);
    expect(metrics.routedByRegion.EU).toBe(1);
    expect(metrics.routedByRegion.US).toBe(1);
    expect(metrics.decisions.manual_review).toBe(1);
    expect(metrics.decisions.clear).toBe(1);
  });

  it('automatically blocks when a strict sanctions list matches regardless of riskScore', () => {
    const decision = evaluateAmlDecision(10, ['OFAC'], {
      reviewThreshold: 55,
      blockThreshold: 85,
    });
    expect(decision).toBe('blocked');
  });

  it('fails over within the same region when primary fails or is offline', async () => {
    const routes = createDefaultRegionRoutes();
    const euRoute = routes.get('EU')!;
    euRoute.primary.health = 'offline';

    const router = new AmlScreeningRouter({
      routes,
      executor: async (target) => ({
        riskScore: 15,
        matchedLists: [],
        providerReference: `ok-${target.providerId}`,
        latencyMs: 22,
      }),
    });

    const res = await router.screenAndRecord({
      tenantId: 'tenant-acme',
      subjectId: 'subj-100',
      idempotencyKey: 'idem-failover-eu-1',
      countryCode: 'FR',
    });

    expect(res.event.routedRegion).toBe('EU');
    expect(res.event.providerId).toBe('eu-amld6-secondary');
    expect(res.event.fallbackUsed).toBe(true);
    expect(res.event.attempts.map((a) => a.status)).toEqual(['skipped_unhealthy', 'succeeded']);
    expect(router.getObservability().getMetrics().fallbackTotal).toBe(1);
  });

  it('enforces data residency by rejecting cross-region fallback when disallowed', async () => {
    const routes = createDefaultRegionRoutes();
    const euRoute: RegionRouteConfig = {
      ...routes.get('EU')!,
      primary: { ...routes.get('EU')!.primary, health: 'offline' },
      fallbacks: [
        {
          providerId: 'global-fatf-fallback',
          endpoint: 'https://aml-global.internal/v1/screen',
          region: 'GLOBAL',
          health: 'healthy',
          timeoutMs: 3000,
        },
      ],
      allowCrossRegionFallback: false,
    };
    routes.set('EU', euRoute);

    const router = new AmlScreeningRouter({ routes });

    await expect(
      router.screenAndRecord({
        tenantId: 'tenant-acme',
        subjectId: 'subj-residency',
        idempotencyKey: 'idem-residency-01',
        countryCode: 'DE',
      }),
    ).rejects.toMatchObject({ code: 'RESIDENCY_VIOLATION' });

    expect(router.getObservability().getMetrics().rejectedTotal).toBe(1);
  });

  it('allows cross-region fallback to GLOBAL for APAC when primary throws', async () => {
    let calls = 0;
    const router = new AmlScreeningRouter({
      executor: async (target) => {
        calls += 1;
        if (target.providerId === 'apac-mas-primary') {
          throw new Error('upstream 503');
        }
        return {
          riskScore: 82,
          matchedLists: ['PEP'],
          providerReference: `fallback-${target.providerId}`,
          latencyMs: 41,
        };
      },
    });

    const res = await router.screenAndRecord({
      tenantId: 'tenant-apac',
      subjectId: 'subj-sg-1',
      idempotencyKey: 'idem-apac-fallback-1',
      countryCode: 'SG',
    });

    expect(calls).toBe(2);
    expect(res.event.requestedRegion).toBe('APAC');
    expect(res.event.routedRegion).toBe('GLOBAL');
    expect(res.event.fallbackUsed).toBe(true);
    expect(res.event.decision).toBe('blocked');
    expect(router.getObservability().getMetrics().providerFailureTotal).toBe(1);
  });

  it('replays identical idempotent requests and rejects conflicting payloads with 409', async () => {
    let invocations = 0;
    const router = new AmlScreeningRouter({
      executor: async (target) => {
        invocations += 1;
        return {
          riskScore: 20,
          matchedLists: [],
          providerReference: `ref-${target.providerId}-${invocations}`,
          latencyMs: 10,
        };
      },
    });

    const first = await router.screenAndRecord({
      tenantId: 'tenant-a',
      subjectId: 'subj-1',
      idempotencyKey: 'idem-replay-key-1',
      countryCode: 'US',
    });
    const second = await router.screenAndRecord({
      tenantId: 'tenant-a',
      subjectId: 'subj-1',
      idempotencyKey: 'idem-replay-key-1',
      countryCode: 'US',
    });

    expect(invocations).toBe(1);
    expect(second.replayed).toBe(true);
    expect(second.event.screeningId).toBe(first.event.screeningId);
    expect(router.getObservability().getMetrics().replayedTotal).toBe(1);

    await expect(
      router.screenAndRecord({
        tenantId: 'tenant-a',
        subjectId: 'subj-different',
        idempotencyKey: 'idem-replay-key-1',
        countryCode: 'US',
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_SCREENING_CONFLICT' });
  });

  it('enforces tenant isolation on getScreeningResult and supports route updates', async () => {
    const router = new AmlScreeningRouter();
    const created = await router.screenAndRecord({
      tenantId: 'tenant-alpha',
      subjectId: 'subj-42',
      idempotencyKey: 'idem-iso-0001',
      countryCode: 'GB',
    });

    const fetched = await router.getScreeningResult('tenant-alpha', created.event.screeningId);
    expect(fetched.screeningId).toBe(created.event.screeningId);

    await expect(
      router.getScreeningResult('tenant-beta', created.event.screeningId),
    ).rejects.toMatchObject({ code: 'TENANT_MISMATCH' });

    const ukRoute = router.getRoute('UK')!;
    router.setRoute({ ...ukRoute, reviewThreshold: 30, blockThreshold: 60 }, { requestId: 'req-upd' });
    expect(router.getRoute('UK')?.reviewThreshold).toBe(30);
    expect(router.getObservability().getLogs().some((l) => l.name === 'aml_screening.route_updated')).toBe(true);
  });
});
