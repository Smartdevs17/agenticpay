import { describe, expect, it } from 'vitest';
import { OPERATOR_COOKIE, STEP_UP_COOKIE } from '@/app/admin/guard';
import {
  createInMemoryOperatorSessionStore,
  createInMemoryStepUpSessionStore,
  createSecurityEvents,
  type Clock,
} from '@/lib/webauthn';
import {
  AmlScreeningRouter,
  createAmlScreeningObservability,
} from '../../backend/src/events/AML_screening_result/index';
import {
  createAmlScreeningPortalState,
  handleGetAmlScreeningResult,
  handleSubmitAmlScreening,
  handleUpdateAmlRegionRoute,
  readAmlScreeningTenants,
  type AmlScreeningPortalDeps,
} from './AML_screening_result';

async function setup() {
  const clock: Clock = { now: () => Date.parse('2026-12-28T12:00:00Z') };
  const operatorSessions = createInMemoryOperatorSessionStore({ clock });
  const stepUpSessions = createInMemoryStepUpSessionStore({ clock });
  const observability = createAmlScreeningObservability(undefined, () => clock.now());
  const router = new AmlScreeningRouter({
    observability,
    now: () => clock.now(),
    executor: async (target) => ({
      riskScore: target.region === 'EU' ? 50 : 25,
      matchedLists: [],
      providerReference: `portal-${target.providerId}`,
      latencyMs: 14,
    }),
  });
  const aml = createAmlScreeningPortalState(
    { AML_SCREENING_TENANTS: 'tenant-a,tenant-b' },
    { router, observability },
  );
  const deps: AmlScreeningPortalDeps = {
    operatorSessions,
    stepUpSessions,
    events: createSecurityEvents({ write: () => {} }),
    clock,
    aml,
  };

  async function cookiesFor(operatorId: string, stepUp: boolean) {
    const op = await operatorSessions.issue(operatorId);
    const parts = [`${OPERATOR_COOKIE}=${op.sessionId}`];
    if (stepUp) {
      const su = await stepUpSessions.issue({ operatorId, credentialId: `cred-${operatorId}` });
      parts.push(`${STEP_UP_COOKIE}=${su.sessionId}`);
    }
    return parts.join('; ');
  }

  return { deps, cookiesFor };
}

describe('AML screening result portal endpoints', () => {
  it('screens per region with idempotency replay and lists results with metrics', async () => {
    const { deps, cookiesFor } = await setup();
    const cookie = await cookiesFor('op-1', false);

    const makeReq = (key: string, body: unknown) =>
      new Request('https://portal.test/aml_screening_result/screen', {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'idempotency-key': key,
          'x-trace-id': 'trace-portal-1',
        },
        body: JSON.stringify(body),
      });

    const first = await handleSubmitAmlScreening(
      makeReq('portal-idem-0001', { tenantId: 'tenant-a', subjectId: 'user-77', countryCode: 'DE' }),
      deps,
    );
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { data: { screeningId: string; routedRegion: string; decision: string }; meta: { replayed: boolean } };
    expect(firstJson.data.routedRegion).toBe('EU');
    expect(firstJson.data.decision).toBe('manual_review');
    expect(firstJson.meta.replayed).toBe(false);

    const replay = await handleSubmitAmlScreening(
      makeReq('portal-idem-0001', { tenantId: 'tenant-a', subjectId: 'user-77', countryCode: 'DE' }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');

    const getOne = await handleGetAmlScreeningResult(
      new Request(
        `https://portal.test/aml_screening_result?tenantId=tenant-a&screeningId=${firstJson.data.screeningId}`,
        { headers: { cookie } },
      ),
      deps,
    );
    expect(getOne.status).toBe(200);

    const listRes = await handleGetAmlScreeningResult(
      new Request('https://portal.test/aml_screening_result?tenantId=tenant-a&region=EU', {
        headers: { cookie },
      }),
      deps,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { data: unknown[]; metrics: { screenedTotal: number; replayedTotal: number } };
    expect(listJson.data).toHaveLength(1);
    expect(listJson.metrics.screenedTotal).toBe(1);
    expect(listJson.metrics.replayedTotal).toBe(1);
  });

  it('rejects missing idempotency key, unknown tenants, and unauthenticated requests', async () => {
    const { deps, cookiesFor } = await setup();
    const unauth = await handleSubmitAmlScreening(
      new Request('https://portal.test/aml_screening_result/screen', { method: 'POST', body: '{}' }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const cookie = await cookiesFor('op-2', false);
    const noKey = await handleSubmitAmlScreening(
      new Request('https://portal.test/aml_screening_result/screen', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: 'tenant-a', subjectId: 'u-1', countryCode: 'US' }),
      }),
      deps,
    );
    expect(noKey.status).toBe(400);

    const unknownTenant = await handleSubmitAmlScreening(
      new Request('https://portal.test/aml_screening_result/screen', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'idempotency-key': 'portal-idem-0002' },
        body: JSON.stringify({ tenantId: 'tenant-unknown', subjectId: 'u-1', countryCode: 'US' }),
      }),
      deps,
    );
    expect(unknownTenant.status).toBe(403);
  });

  it('requires admin WebAuthn step-up to update a per-region routing entry', async () => {
    const { deps, cookiesFor } = await setup();
    const updatedRoute = {
      ...deps.aml.router.getRoute('EU')!,
      reviewThreshold: 40,
      blockThreshold: 70,
    };

    const opOnlyCookie = await cookiesFor('op-3', false);
    const denied = await handleUpdateAmlRegionRoute(
      new Request('https://portal.test/aml_screening_result/routes', {
        method: 'PUT',
        headers: { cookie: opOnlyCookie, 'content-type': 'application/json' },
        body: JSON.stringify(updatedRoute),
      }),
      deps,
    );
    expect(denied.status).toBe(403);

    const adminCookie = await cookiesFor('op-3', true);
    const allowed = await handleUpdateAmlRegionRoute(
      new Request('https://portal.test/aml_screening_result/routes', {
        method: 'PUT',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify(updatedRoute),
      }),
      deps,
    );
    expect(allowed.status).toBe(200);
    expect(deps.aml.router.getRoute('EU')?.reviewThreshold).toBe(40);
  });

  it('validates AML_SCREENING_TENANTS allowlist strictly', () => {
    expect(Array.from(readAmlScreeningTenants('tenant-a, tenant-b'))).toEqual(['tenant-a', 'tenant-b']);
    expect(() => readAmlScreeningTenants('invalid tenant!')).toThrow();
  });
});
