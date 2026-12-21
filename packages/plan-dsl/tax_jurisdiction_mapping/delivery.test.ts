import { describe, expect, it } from 'vitest';
import {
  InMemoryTaxMappingDeliveryLedger,
  TaxMappingDeliverer,
  createFetchTaxMappingSender,
  createTaxMappingDeliveryEvents,
  parseTaxMappingTargets,
  taxMappingDeliveryKey,
  type TaxMappingDeliveryRequest,
} from './delivery';

const DIGEST = 'a'.repeat(64);
const TARGETS = [
  { id: 'backend', url: 'https://api.example.com/v1/tax/mappings' },
  { id: 'erp', url: 'https://erp.example.com/hooks/tax' },
];
const payload = { tenantId: 'tenant-a', planDigest: DIGEST, publishedBy: 'op-1', mappings: [] };

function harness(responses: Record<string, Array<number | 'network'>>) {
  const calls: TaxMappingDeliveryRequest[] = [];
  const sleeps: number[] = [];
  const events = createTaxMappingDeliveryEvents(() => {});
  const ledger = new InMemoryTaxMappingDeliveryLedger();
  const deliverer = new TaxMappingDeliverer({
    ledger,
    events,
    baseDelayMs: 100,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    send: async (request) => {
      calls.push(request);
      const next = responses[request.target.id]?.shift() ?? 200;
      if (next === 'network') throw new Error('ECONNRESET');
      return { status: next };
    },
  });
  return { deliverer, calls, sleeps, events, ledger };
}

describe('tax mapping delivery', () => {
  it('derives a stable idempotency key per tenant, plan and target', async () => {
    const key = await taxMappingDeliveryKey('tenant-a', DIGEST, 'backend');
    expect(key).toMatch(/^txm_[0-9a-f]{40}$/);
    expect(await taxMappingDeliveryKey('tenant-a', DIGEST, 'backend')).toBe(key);
    expect(await taxMappingDeliveryKey('tenant-a', DIGEST, 'erp')).not.toBe(key);
    expect(await taxMappingDeliveryKey('tenant-b', DIGEST, 'backend')).not.toBe(key);
    await expect(taxMappingDeliveryKey('tenant-a', 'nope', 'backend')).rejects.toThrow(/planDigest/);
  });

  it('delivers to every target with the key and skips targets that already have the plan', async () => {
    const { deliverer, calls, events } = harness({});
    const first = await deliverer.deliver(payload, TARGETS);
    expect(first.map((o) => [o.targetId, o.status, o.attempts])).toEqual([
      ['backend', 'delivered', 1],
      ['erp', 'delivered', 1],
    ]);
    expect(calls[0].idempotencyKey).toBe(first[0].idempotencyKey);
    expect(calls[0].payload).toMatchObject({ version: 1, tenantId: 'tenant-a', planDigest: DIGEST });

    const again = await deliverer.deliver(payload, TARGETS);
    expect(again.map((o) => [o.status, o.attempts])).toEqual([
      ['duplicate', 0],
      ['duplicate', 0],
    ]);
    expect(calls).toHaveLength(2);
    expect(events.snapshot()).toMatchObject({ 'tax_mapping.delivery_skipped.already_delivered': 2 });
  });

  it('retries transient failures with backoff and treats 409 as already delivered', async () => {
    const { deliverer, sleeps, events } = harness({ backend: ['network', 503, 200], erp: [409] });
    const outcomes = await deliverer.deliver(payload, TARGETS);
    expect(outcomes[0]).toMatchObject({ status: 'delivered', attempts: 3, lastStatus: 200 });
    expect(outcomes[1]).toMatchObject({ status: 'duplicate', attempts: 1, lastStatus: 409 });
    expect(sleeps).toEqual([100, 200]);
    expect(events.snapshot()['tax_mapping.delivery_retried']).toBe(2);
  });

  it('does not retry permanent failures, gives up after the budget and isolates targets', async () => {
    const { deliverer, calls, ledger } = harness({ backend: [400], erp: [500, 502, 504] });
    const outcomes = await deliverer.deliver(payload, TARGETS);
    expect(outcomes[0]).toMatchObject({ status: 'failed', reason: 'permanent', attempts: 1, lastStatus: 400 });
    expect(outcomes[1]).toMatchObject({ status: 'failed', reason: 'retries_exhausted', attempts: 3, lastStatus: 504 });
    expect(calls.filter((c) => c.target.id === 'erp')).toHaveLength(3);
    expect(await ledger.isDelivered(outcomes[1].idempotencyKey)).toBe(false);

    // A later retry only resends what did not arrive.
    const retried = await deliverer.deliver(payload, TARGETS);
    expect(retried.map((o) => o.status)).toEqual(['delivered', 'delivered']);
  });

  it('shares one in-flight attempt between concurrent deliveries of the same plan', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sends = 0;
    const deliverer = new TaxMappingDeliverer({
      send: async () => {
        sends += 1;
        await gate;
        return { status: 200 };
      },
    });
    const a = deliverer.deliver(payload, [TARGETS[0]]);
    const b = deliverer.deliver(payload, [TARGETS[0]]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    // Either both callers shared the attempt, or the later one found it in the ledger.
    expect(sends).toBe(1);
    expect(ra[0].idempotencyKey).toBe(rb[0].idempotencyKey);
    expect([ra[0].status, rb[0].status].every((status) => status === 'delivered' || status === 'duplicate')).toBe(true);
  });

  it('parses delivery targets and refuses insecure or malformed ones', () => {
    expect(parseTaxMappingTargets('backend=https://api.example.com/tax, dev=http://localhost:4000/tax')).toEqual([
      { id: 'backend', url: 'https://api.example.com/tax' },
      { id: 'dev', url: 'http://localhost:4000/tax' },
    ]);
    expect(parseTaxMappingTargets(undefined)).toEqual([]);
    expect(() => parseTaxMappingTargets('backend=http://api.example.com/tax')).toThrow(/https/);
    expect(() => parseTaxMappingTargets('https://api.example.com/tax')).toThrow(/id=url/);
    expect(() => parseTaxMappingTargets('a=https://x.test,a=https://y.test')).toThrow(/twice/);
    expect(() => parseTaxMappingTargets('a=not a url')).toThrow(/invalid URL/);
  });

  it('sends the idempotency key header from the fetch sender', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const sender = createFetchTaxMappingSender(async (url, init) => {
      seen.push({ url: String(url), init: init! });
      return new Response(null, { status: 202 });
    });
    const result = await sender({ target: TARGETS[0], idempotencyKey: 'txm_1', payload: { version: 1, ...payload } });
    expect(result.status).toBe(202);
    expect(seen[0].url).toBe(TARGETS[0].url);
    expect(new Headers(seen[0].init.headers).get('idempotency-key')).toBe('txm_1');
  });
});
