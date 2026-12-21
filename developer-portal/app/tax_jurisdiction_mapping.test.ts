import { describe, expect, it } from 'vitest';
import { OPERATOR_COOKIE, STEP_UP_COOKIE } from '@/app/admin/guard';
import {
  createInMemoryOperatorSessionStore,
  createInMemoryStepUpSessionStore,
  createSecurityEvents,
  type Clock,
} from '@/lib/webauthn';
import {
  TaxMappingDeliverer,
  createTaxMappingDeliveryEvents,
  type TaxMappingDeliveryRequest,
} from '../../packages/plan-dsl/tax_jurisdiction_mapping';
import {
  createTaxMappingState,
  handlePublishTaxMapping,
  handleResolveTaxMapping,
  readTaxMappingTenants,
  type TaxMappingDeps,
} from './tax_jurisdiction_mapping';

const PLAN = 'map DE -> vat rate=19 reverse_charge=b2b\nmap US-CA -> sales_tax rate=7.25\nmap US -> sales_tax rate=0\ndefault -> none';
const KEY = 'publish-key-00000001';

async function setup(responses: Array<number | 'network'> = []) {
  const clock: Clock = { now: () => Date.parse('2026-12-19T10:00:00Z') };
  const operatorSessions = createInMemoryOperatorSessionStore({ clock });
  const stepUpSessions = createInMemoryStepUpSessionStore({ clock });
  const sent: TaxMappingDeliveryRequest[] = [];
  const events = createTaxMappingDeliveryEvents(() => {});
  const deliverer = new TaxMappingDeliverer({
    events,
    sleep: async () => {},
    send: async (request) => {
      sent.push(request);
      const next = responses.shift() ?? 200;
      if (next === 'network') throw new Error('ECONNRESET');
      return { status: next };
    },
  });
  const tax = createTaxMappingState(
    { TAX_MAPPING_TENANTS: 'tenant-a,tenant-b', TAX_MAPPING_DELIVERY_TARGETS: 'backend=https://api.example.com/v1/tax/mappings' },
    { deliverer, events },
  );
  const deps: TaxMappingDeps = {
    operatorSessions,
    stepUpSessions,
    events: createSecurityEvents({ write: () => {} }),
    clock,
    tax,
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

  const post = (path: string, cookie: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://portal.test/tax_jurisdiction_mapping/${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  return { deps, tax, sent, events, cookiesFor, post };
}

describe('tax jurisdiction mapping endpoints', () => {
  it('requires a step-up and an idempotency key to publish, then delivers the plan', async () => {
    const { deps, sent, cookiesFor, post } = await setup();
    const sessionOnly = await cookiesFor('op-1', false);
    const denied = await handlePublishTaxMapping(post('publish', sessionOnly, { tenantId: 'tenant-a', source: PLAN }, { 'idempotency-key': KEY }), deps);
    expect(denied.status).toBe(403);

    const stepped = await cookiesFor('op-1', true);
    const noKey = await handlePublishTaxMapping(post('publish', stepped, { tenantId: 'tenant-a', source: PLAN }), deps);
    expect(noKey.status).toBe(400);
    expect((await noKey.json()).error).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(sent).toHaveLength(0);

    const published = await handlePublishTaxMapping(post('publish', stepped, { tenantId: 'tenant-a', source: PLAN }, { 'idempotency-key': KEY }), deps);
    expect(published.status).toBe(200);
    const { data } = await published.json();
    expect(data).toMatchObject({ tenantId: 'tenant-a', changed: true, mappings: 3, hasDefault: true, publishedBy: 'op-1' });
    expect(data.deliveries).toEqual([expect.objectContaining({ targetId: 'backend', status: 'delivered', attempts: 1 })]);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload).toMatchObject({ tenantId: 'tenant-a', planDigest: data.planDigest, publishedBy: 'op-1' });
    expect(sent[0].idempotencyKey).toBe(data.deliveries[0].idempotencyKey);
  });

  it('replays a retried publish, refuses a reused key and does not deliver the same plan twice', async () => {
    const { deps, sent, events, cookiesFor, post } = await setup();
    const cookie = await cookiesFor('op-1', true);
    const body = { tenantId: 'tenant-a', source: PLAN };
    const first = await handlePublishTaxMapping(post('publish', cookie, body, { 'idempotency-key': KEY }), deps);
    const firstBody = await first.json();

    const retry = await handlePublishTaxMapping(post('publish', cookie, body, { 'idempotency-key': KEY }), deps);
    expect(retry.status).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(await retry.json()).toEqual(firstBody);

    const reused = await handlePublishTaxMapping(
      post('publish', cookie, { tenantId: 'tenant-a', source: `${PLAN}\nmap FR -> vat rate=20` }, { 'idempotency-key': KEY }),
      deps,
    );
    expect(reused.status).toBe(409);
    expect((await reused.json()).error).toBe('IDEMPOTENCY_KEY_REUSED');

    // Same plan under a new key (or by another operator): nothing changes and the target is not called again.
    const other = await cookiesFor('op-2', true);
    const republished = await handlePublishTaxMapping(post('publish', other, body, { 'idempotency-key': KEY }), deps);
    const again = (await republished.json()).data;
    expect(again).toMatchObject({ changed: false, publishedBy: 'op-1', planDigest: firstBody.data.planDigest });
    expect(again.deliveries[0]).toMatchObject({ status: 'duplicate', attempts: 0 });
    expect(sent).toHaveLength(1);
    expect(events.snapshot()).toMatchObject({ 'tax_mapping.publish_replayed': 1, 'tax_mapping.publish_rejected.IDEMPOTENCY_KEY_REUSED': 1 });
  });

  it('reports an incomplete delivery as 502 and lets the same key finish it', async () => {
    const { deps, sent, cookiesFor, post } = await setup([503, 503, 'network']);
    const cookie = await cookiesFor('op-1', true);
    const body = { tenantId: 'tenant-a', source: PLAN };
    const failed = await handlePublishTaxMapping(post('publish', cookie, body, { 'idempotency-key': KEY }), deps);
    expect(failed.status).toBe(502);
    const failedBody = await failed.json();
    expect(failedBody.error).toBe('DELIVERY_INCOMPLETE');
    expect(failedBody.data.deliveries[0]).toMatchObject({ status: 'failed', reason: 'retries_exhausted', attempts: 3 });

    const retried = await handlePublishTaxMapping(post('publish', cookie, body, { 'idempotency-key': KEY }), deps);
    expect(retried.status).toBe(200);
    expect(retried.headers.get('idempotent-replayed')).toBeNull();
    expect((await retried.json()).data.deliveries[0]).toMatchObject({ status: 'delivered' });
    expect(new Set(sent.map((request) => request.idempotencyKey)).size).toBe(1);
  });

  it('rejects unknown tenants and invalid plans with the line number', async () => {
    const { deps, sent, cookiesFor, post } = await setup();
    const cookie = await cookiesFor('op-1', true);
    const unknown = await handlePublishTaxMapping(post('publish', cookie, { tenantId: 'tenant-z', source: PLAN }, { 'idempotency-key': KEY }), deps);
    expect(unknown.status).toBe(404);

    const invalid = await handlePublishTaxMapping(
      post('publish', cookie, { tenantId: 'tenant-a', source: 'map DE -> vat rate=19\nmap XX-1234 -> vat rate=1' }, { 'idempotency-key': 'publish-key-00000002' }),
      deps,
    );
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ error: 'INVALID_JURISDICTION', line: 2 });

    const tooLarge = await handlePublishTaxMapping(post('publish', cookie, 'x'.repeat(30_000), { 'idempotency-key': 'publish-key-00000003' }), deps);
    expect(tooLarge.status).toBe(413);
    expect(sent).toHaveLength(0);
    expect(() => readTaxMappingTenants('ok,not ok')).toThrow();
  });

  it('resolves a jurisdiction for a signed-in operator', async () => {
    const { deps, cookiesFor, post } = await setup();
    const admin = await cookiesFor('op-1', true);
    const operator = await cookiesFor('op-2', false);

    const before = await handleResolveTaxMapping(post('resolve', operator, { tenantId: 'tenant-a', jurisdiction: 'US-CA' }), deps);
    expect(before.status).toBe(404);
    expect((await before.json()).error).toBe('PLAN_NOT_FOUND');

    await handlePublishTaxMapping(post('publish', admin, { tenantId: 'tenant-a', source: PLAN }, { 'idempotency-key': KEY }), deps);
    const resolved = await handleResolveTaxMapping(post('resolve', operator, { tenantId: 'tenant-a', jurisdiction: 'US-NY' }), deps);
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).data).toMatchObject({ matched: 'US', source: 'country', taxType: 'sales_tax', rateBps: 0 });

    const anonymous = await handleResolveTaxMapping(post('resolve', '', { tenantId: 'tenant-a', jurisdiction: 'DE' }), deps);
    expect(anonymous.status).toBe(401);
    const otherTenant = await handleResolveTaxMapping(post('resolve', operator, { tenantId: 'tenant-b', jurisdiction: 'DE' }), deps);
    expect(otherTenant.status).toBe(404);
  });

  it('fails closed with no tenants configured', () => {
    const state = createTaxMappingState({});
    expect(state.tenants.size).toBe(0);
    expect(state.targets).toEqual([]);
  });
});
