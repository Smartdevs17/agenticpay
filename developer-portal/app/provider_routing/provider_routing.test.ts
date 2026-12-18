import { describe, expect, it } from 'vitest';
import { OPERATOR_COOKIE, STEP_UP_COOKIE } from '@/app/admin/guard';
import {
  createInMemoryOperatorSessionStore,
  createInMemoryStepUpSessionStore,
  createSecurityEvents,
  type Clock,
} from '@/lib/webauthn';
import { createProviderRoutingState } from './runtime';
import {
  handleAbuseReport,
  handlePublishPlan,
  handleResolve,
  readRoutingScopes,
  type ProviderRoutingDeps,
} from './handlers';

const PLAN = 'route network=stellar currency=USDC -> soroban, evm\ndefault -> credit';

async function setup() {
  const clock: Clock = { now: () => Date.parse('2026-12-18T10:00:00Z') };
  const operatorSessions = createInMemoryOperatorSessionStore({ clock });
  const stepUpSessions = createInMemoryStepUpSessionStore({ clock });
  const routing = createProviderRoutingState({
    PROVIDER_ROUTING_SCOPES: 'tenant-a:soroban,evm,credit;tenant-b:credit',
  });
  const deps: ProviderRoutingDeps = {
    operatorSessions,
    stepUpSessions,
    events: createSecurityEvents({ write: () => {} }),
    clock,
    routing,
  };

  async function cookiesFor(operatorId: string, stepUp: boolean) {
    const operator = await operatorSessions.issue(operatorId);
    const parts = [`${OPERATOR_COOKIE}=${operator.sessionId}`];
    if (stepUp) {
      const session = await stepUpSessions.issue({ operatorId, credentialId: `cred-${operatorId}` });
      parts.push(`${STEP_UP_COOKIE}=${session.sessionId}`);
    }
    return parts.join('; ');
  }

  const post = (path: string, cookie: string, body: unknown) =>
    new Request(`https://portal.test/provider_routing/${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  return { deps, routing, cookiesFor, post };
}

const report = (tenantId = 'tenant-a') => ({
  tenantId,
  providerId: 'soroban',
  category: 'fraud',
  description: 'Payouts routed here never reach the merchant wallet.',
});

describe('provider routing endpoints', () => {
  it('requires a step-up to publish a plan', async () => {
    const { deps, cookiesFor, post } = await setup();
    const sessionOnly = await cookiesFor('op-1', false);
    const denied = await handlePublishPlan(post('plans', sessionOnly, { tenantId: 'tenant-a', source: PLAN }), deps);
    expect(denied.status).toBe(403);
    expect(deps.routing.plans.size).toBe(0);

    const stepped = await cookiesFor('op-1', true);
    const published = await handlePublishPlan(post('plans', stepped, { tenantId: 'tenant-a', source: PLAN }), deps);
    expect(published.status).toBe(200);
    expect(await published.json()).toEqual({
      data: { tenantId: 'tenant-a', routes: 1, defaultProviders: ['credit'], publishedBy: 'op-1' },
    });
  });

  it('rejects a plan that routes outside the tenant scope', async () => {
    const { deps, cookiesFor, post } = await setup();
    const response = await handlePublishPlan(
      post('plans', await cookiesFor('op-1', true), { tenantId: 'tenant-b', source: PLAN }),
      deps,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'PROVIDER_OUT_OF_SCOPE', line: 1 });
    expect(deps.routing.plans.has('tenant-b')).toBe(false);
  });

  it('reports syntax errors with their line and refuses unknown tenants', async () => {
    const { deps, cookiesFor, post } = await setup();
    const cookie = await cookiesFor('op-1', true);
    const bad = await handlePublishPlan(post('plans', cookie, { tenantId: 'tenant-a', source: 'route x=1 -> credit\ndefault -> credit' }), deps);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'PLAN_SYNTAX', line: 1 });
    const unknown = await handlePublishPlan(post('plans', cookie, { tenantId: 'tenant-z', source: PLAN }), deps);
    expect(unknown.status).toBe(404);
    const huge = await handlePublishPlan(post('plans', cookie, { tenantId: 'tenant-a', source: 'x'.repeat(20_000) }), deps);
    expect(huge.status).toBe(413);
    const garbage = await handlePublishPlan(post('plans', cookie, '[1,2]'), deps);
    expect(garbage.status).toBe(400);
  });

  it('quarantines a provider after three operators report it, and routing moves on', async () => {
    const { deps, cookiesFor, post } = await setup();
    await handlePublishPlan(post('plans', await cookiesFor('admin', true), { tenantId: 'tenant-a', source: PLAN }), deps);
    const payment = { tenantId: 'tenant-a', payment: { network: 'stellar', currency: 'USDC', amountMinor: '100' } };

    const before = await handleResolve(post('resolve', await cookiesFor('op-1', false), payment), deps);
    expect((await before.json()).data).toEqual({ providers: ['soroban', 'evm'], rule: 1, skipped: [] });

    const statuses: number[] = [];
    for (const operator of ['op-1', 'op-2', 'op-3']) {
      const response = await handleAbuseReport(post('abuse-reports', await cookiesFor(operator, false), report()), deps);
      statuses.push(response.status);
    }
    expect(statuses).toEqual([202, 202, 202]);

    const after = await handleResolve(post('resolve', await cookiesFor('op-1', false), payment), deps);
    expect((await after.json()).data).toEqual({ providers: ['evm'], rule: 1, skipped: ['soroban'] });
    expect(deps.routing.events.snapshot()['provider_routing.provider_quarantined.3_reporters']).toBe(1);
  });

  it('takes the reporter from the session, never from the body', async () => {
    const { deps, cookiesFor, post } = await setup();
    const cookie = await cookiesFor('op-1', false);
    const spoofed = await handleAbuseReport(post('abuse-reports', cookie, { ...report(), reporterId: 'op-2' }), deps);
    expect(spoofed.status).toBe(400);
    // The same operator reporting again is a duplicate, not a second vote.
    expect((await handleAbuseReport(post('abuse-reports', cookie, report()), deps)).status).toBe(202);
    const again = await handleAbuseReport(post('abuse-reports', cookie, report()), deps);
    expect(again.status).toBe(200);
    expect((await again.json()).data.status).toBe('duplicate');
  });

  it('requires an operator session for reports and resolution', async () => {
    const { deps, post } = await setup();
    expect((await handleAbuseReport(post('abuse-reports', '', report()), deps)).status).toBe(401);
    expect((await handleResolve(post('resolve', '', { tenantId: 'tenant-a', payment: {} }), deps)).status).toBe(401);
  });

  it('validates resolution requests', async () => {
    const { deps, cookiesFor, post } = await setup();
    const cookie = await cookiesFor('op-1', false);
    const noPlan = await handleResolve(post('resolve', cookie, { tenantId: 'tenant-a', payment: { amountMinor: '1' } }), deps);
    expect(noPlan.status).toBe(404);
    await handlePublishPlan(post('plans', await cookiesFor('admin', true), { tenantId: 'tenant-a', source: PLAN }), deps);
    const badAmount = await handleResolve(
      post('resolve', cookie, { tenantId: 'tenant-a', payment: { network: 'stellar', currency: 'USDC', amountMinor: 1.5 } }),
      deps,
    );
    expect(badAmount.status).toBe(400);
    const missingFields = await handleResolve(post('resolve', cookie, { tenantId: 'tenant-a', payment: { amountMinor: '1' } }), deps);
    expect(missingFields.status).toBe(400);
  });
});

describe('readRoutingScopes', () => {
  it('parses tenant scopes and fails closed when empty', () => {
    const scopes = readRoutingScopes('tenant-a: soroban, evm ; tenant-b:credit');
    expect([...scopes.get('tenant-a')!.allowedProviders]).toEqual(['soroban', 'evm']);
    expect(readRoutingScopes(undefined).size).toBe(0);
    expect(() => readRoutingScopes('tenant-a')).toThrow();
    expect(() => readRoutingScopes('tenant-a:')).toThrow();
  });
});
