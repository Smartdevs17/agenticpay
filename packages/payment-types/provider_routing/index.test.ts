import { describe, expect, it, vi } from 'vitest';
import { createRoutingIntent, signRoutingIntent } from '../../agent-sdk/provider_routing';
import {
  RoutingIntentError,
  canonicalRoutingIntent,
  createRoutingIntentMetrics,
  decodeSignedRoutingIntent,
  encodeSignedRoutingIntent,
  importRoutingPublicKey,
  parseRoutingIntent,
  verifyRoutingIntent,
  type RoutingAgentKey,
  type RoutingIntentEvent,
  type SignedRoutingIntent,
  type VerifyRoutingIntentOptions,
} from './index';

const NOW = 1_800_000_000;

async function agentKey(agentId = 'agent-7') {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  return { pair, registered: { key: pair.publicKey, agentId } satisfies RoutingAgentKey };
}

function intentInput(overrides: Record<string, unknown> = {}) {
  return {
    agentId: 'agent-7',
    tenantId: 'tenant-1',
    paymentId: 'pay_123',
    amountMinor: 2500n,
    currency: 'USD',
    allowedProviders: ['stripe', 'adyen'],
    issuedAt: NOW,
    nonce: 'n0nce-000000000001',
    ...overrides,
  };
}

function nonceStore() {
  const seen = new Set<string>();
  return vi.fn(async (agentId: string, nonce: string) => {
    const key = `${agentId}:${nonce}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function setup(overrides: Record<string, unknown> = {}) {
  const { pair, registered } = await agentKey();
  const signed = await signRoutingIntent(createRoutingIntent(intentInput(overrides)), { privateKey: pair.privateKey, kid: 'agent-7-k1' });
  const options: VerifyRoutingIntentOptions = {
    resolveKey: (kid) => (kid === 'agent-7-k1' ? registered : undefined),
    decision: { tenantId: 'tenant-1', paymentId: 'pay_123', amountMinor: 2500n, currency: 'USD', provider: 'adyen' },
    nowSeconds: NOW + 10,
    consumeNonce: nonceStore(),
  };
  return { pair, registered, signed, options };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'RoutingIntentError', code });
}

describe('routing intent canonical form', () => {
  it('serialises with a fixed key order regardless of input order', () => {
    const intent = createRoutingIntent(intentInput());
    const shuffled = Object.fromEntries(Object.entries(intent).reverse()) as typeof intent;
    expect(canonicalRoutingIntent(shuffled)).toBe(canonicalRoutingIntent(intent));
    expect(canonicalRoutingIntent(intent)).toBe(
      '{"version":1,"agentId":"agent-7","tenantId":"tenant-1","paymentId":"pay_123","amountMinor":"2500",' +
        '"currency":"USD","allowedProviders":["stripe","adyen"],"nonce":"n0nce-000000000001",' +
        `"issuedAt":${NOW},"expiresAt":${NOW + 60}}`,
    );
  });

  it('refuses unknown fields, duplicates and bad values', () => {
    const intent = createRoutingIntent(intentInput());
    const bad: unknown[] = [
      { ...intent, extra: true },
      { ...intent, allowedProviders: ['stripe', 'stripe'] },
      { ...intent, allowedProviders: [] },
      { ...intent, allowedProviders: Array.from({ length: 9 }, (_, i) => `p${i}`) },
      { ...intent, allowedProviders: ['Stripe'] },
      { ...intent, amountMinor: '0' },
      { ...intent, amountMinor: '01' },
      { ...intent, amountMinor: 2500 },
      { ...intent, currency: 'usd' },
      { ...intent, nonce: 'short' },
      { ...intent, version: 2 },
      { ...intent, issuedAt: 1.5 },
    ];
    for (const value of bad) expect(() => parseRoutingIntent(value), JSON.stringify(value)).toThrow(RoutingIntentError);
  });

  it('round-trips through the header encoding', async () => {
    const { signed } = await setup();
    expect(decodeSignedRoutingIntent(encodeSignedRoutingIntent(signed))).toEqual(signed);
    expect(() => decodeSignedRoutingIntent('%%%')).toThrow(RoutingIntentError);
    expect(() => decodeSignedRoutingIntent(undefined)).toThrow(RoutingIntentError);
  });
});

describe('verifyRoutingIntent', () => {
  it('accepts a signed intent for an allowed provider and records metrics', async () => {
    const { signed, options } = await setup();
    const metrics = createRoutingIntentMetrics();
    const events: RoutingIntentEvent[] = [];

    const intent = await verifyRoutingIntent(signed, { ...options, metrics, onEvent: (event) => events.push(event) });

    expect(intent.allowedProviders).toEqual(['stripe', 'adyen']);
    expect(options.consumeNonce).toHaveBeenCalledWith('agent-7', 'n0nce-000000000001', NOW + 60);
    expect(metrics).toEqual({ verified: 1, rejected: {} });
    expect(events).toEqual([
      { type: 'routing_intent.verified', agentId: 'agent-7', kid: 'agent-7-k1', paymentId: 'pay_123', provider: 'adyen' },
    ]);
  });

  it('refuses a provider outside the signed allow-list', async () => {
    const { signed, options } = await setup();
    const metrics = createRoutingIntentMetrics();
    const onEvent = vi.fn();
    await expectCode(
      verifyRoutingIntent(signed, { ...options, decision: { ...options.decision, provider: 'shady-pay' }, metrics, onEvent }),
      'PROVIDER_NOT_ALLOWED',
    );
    expect(metrics.rejected).toEqual({ PROVIDER_NOT_ALLOWED: 1 });
    expect(onEvent).toHaveBeenCalledWith({ type: 'routing_intent.rejected', code: 'PROVIDER_NOT_ALLOWED', kid: 'agent-7-k1', paymentId: 'pay_123' });
    expect(options.consumeNonce).not.toHaveBeenCalled();
  });

  it('detects any tampering with the signed fields', async () => {
    const { signed, options } = await setup();
    const tampered: SignedRoutingIntent[] = [
      { ...signed, intent: { ...signed.intent, allowedProviders: ['stripe', 'adyen', 'shady-pay'] } },
      { ...signed, intent: { ...signed.intent, amountMinor: '250000' } },
      { ...signed, intent: { ...signed.intent, expiresAt: signed.intent.expiresAt + 100 } },
      { ...signed, intent: { ...signed.intent, allowedProviders: ['adyen', 'stripe'] } },
    ];
    for (const envelope of tampered) await expectCode(verifyRoutingIntent(envelope, options), 'BAD_SIGNATURE');
  });

  it('binds the intent to tenant, payment, amount and currency', async () => {
    const { signed, options } = await setup();
    const with_ = (decision: Partial<VerifyRoutingIntentOptions['decision']>) =>
      verifyRoutingIntent(signed, { ...options, decision: { ...options.decision, ...decision } });

    await expectCode(with_({ tenantId: 'tenant-2' }), 'TENANT_MISMATCH');
    await expectCode(with_({ paymentId: 'pay_999' }), 'PAYMENT_MISMATCH');
    await expectCode(with_({ amountMinor: 2501n }), 'AMOUNT_MISMATCH');
    await expectCode(with_({ currency: 'EUR' }), 'AMOUNT_MISMATCH');
    await expectCode(verifyRoutingIntent(signed, { ...options, amountCapMinor: 2499n }), 'AMOUNT_EXCEEDS_CAP');
  });

  it('enforces freshness and the five minute lifetime cap', async () => {
    const { signed, options } = await setup();
    await expectCode(verifyRoutingIntent(signed, { ...options, nowSeconds: NOW + 60 }), 'EXPIRED');
    await expectCode(verifyRoutingIntent(signed, { ...options, nowSeconds: NOW - 30 }), 'NOT_YET_VALID');

    const { pair, registered } = await agentKey();
    const longLived = await signRoutingIntent(
      { ...createRoutingIntent(intentInput()), expiresAt: NOW + 3600 },
      { privateKey: pair.privateKey, kid: 'k' },
    );
    await expectCode(verifyRoutingIntent(longLived, { ...options, resolveKey: () => registered }), 'TOO_LONG_LIVED');
  });

  it('accepts each nonce once', async () => {
    const { signed, options } = await setup();
    await verifyRoutingIntent(signed, options);
    await expectCode(verifyRoutingIntent(signed, options), 'REPLAYED');
  });

  it('refuses unknown keys and keys registered to another agent', async () => {
    const { signed, options } = await setup();
    await expectCode(verifyRoutingIntent(signed, { ...options, resolveKey: () => undefined }), 'UNKNOWN_KEY');

    const other = await agentKey('agent-8');
    await expectCode(verifyRoutingIntent(signed, { ...options, resolveKey: () => other.registered }), 'AGENT_MISMATCH');
    // Agent 8 signing an intent that claims to be agent 7 with its own key is caught the same way.
    const impersonation = await signRoutingIntent(createRoutingIntent(intentInput()), { privateKey: other.pair.privateKey, kid: 'agent-8-k1' });
    await expectCode(
      verifyRoutingIntent(impersonation, { ...options, resolveKey: (kid) => (kid === 'agent-8-k1' ? other.registered : undefined) }),
      'AGENT_MISMATCH',
    );
  });

  it('imports SPKI and raw public keys', async () => {
    const { pair, signed, options } = await setup();
    const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
    for (const format of ['spki', 'raw'] as const) {
      const key = await importRoutingPublicKey(toBase64(await crypto.subtle.exportKey(format, pair.publicKey)));
      await expect(
        verifyRoutingIntent(signed, { ...options, consumeNonce: nonceStore(), resolveKey: () => ({ key, agentId: 'agent-7' }) }),
      ).resolves.toBeTruthy();
    }
  });

  it('rejects malformed envelopes before touching keys', async () => {
    const { signed, options } = await setup();
    const resolveKey = vi.fn();
    for (const envelope of [null, { ...signed, alg: 'HS256' }, { ...signed, signature: 'abc' }, { ...signed, extra: 1 }]) {
      await expectCode(verifyRoutingIntent(envelope, { ...options, resolveKey }), 'MALFORMED');
    }
    expect(resolveKey).not.toHaveBeenCalled();
  });
});
