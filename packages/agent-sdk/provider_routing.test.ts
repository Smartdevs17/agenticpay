import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ROUTING_INTENT_TTL_SECONDS,
  createRoutingIntent,
  generateRoutingKeyPair,
  signRoutingIntent,
} from './provider_routing';
import { importRoutingPublicKey, routingIntentSigningInput, verifyRoutingIntent } from '../payment-types/provider_routing/index';

const NOW = 1_800_000_000;
const INPUT = {
  agentId: 'agent-7',
  tenantId: 'tenant-1',
  paymentId: 'pay_123',
  amountMinor: '90071992547409930',
  currency: 'USD',
  allowedProviders: ['stripe'],
  issuedAt: NOW,
};

describe('agent SDK routing intent signer', () => {
  it('creates fresh, short-lived intents with random nonces', () => {
    const a = createRoutingIntent(INPUT);
    const b = createRoutingIntent(INPUT);
    expect(a.expiresAt - a.issuedAt).toBe(DEFAULT_ROUTING_INTENT_TTL_SECONDS);
    expect(a.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.nonce).not.toBe(b.nonce);
    // Amounts beyond 2^53 survive as exact decimal strings.
    expect(a.amountMinor).toBe('90071992547409930');
  });

  it('refuses lifetimes the verifier would reject and unsafe numbers', () => {
    expect(() => createRoutingIntent({ ...INPUT, ttlSeconds: 301 })).toThrow(RangeError);
    expect(() => createRoutingIntent({ ...INPUT, ttlSeconds: 0 })).toThrow(RangeError);
    expect(() => createRoutingIntent({ ...INPUT, amountMinor: 2 ** 60 })).toThrow(RangeError);
    expect(() => createRoutingIntent({ ...INPUT, allowedProviders: [] })).toThrow();
  });

  it('signs with a generated key that the verifier accepts', async () => {
    const { privateKey, publicKeySpki } = await generateRoutingKeyPair();
    const intent = createRoutingIntent({ ...INPUT, amountMinor: 2500n });
    const signed = await signRoutingIntent(intent, { privateKey, kid: 'agent-7-k1' });
    const key = await importRoutingPublicKey(publicKeySpki);

    expect(signed).toMatchObject({ alg: 'Ed25519', kid: 'agent-7-k1', intent });
    await expect(crypto.subtle.verify({ name: 'Ed25519' }, key, Uint8Array.from(
      atob(signed.signature.replace(/-/g, '+').replace(/_/g, '/') + '=='),
      (c) => c.charCodeAt(0),
    ), routingIntentSigningInput(intent))).resolves.toBe(true);

    await expect(
      verifyRoutingIntent(signed, {
        resolveKey: () => ({ key, agentId: 'agent-7' }),
        decision: { tenantId: 'tenant-1', paymentId: 'pay_123', amountMinor: 2500n, currency: 'USD', provider: 'stripe' },
        nowSeconds: NOW + 1,
        consumeNonce: async () => true,
      }),
    ).resolves.toEqual(intent);
  });

  it('accepts a base64 PKCS#8 private key', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const pkcs8 = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))));
    const intent = createRoutingIntent(INPUT);
    const fromString = await signRoutingIntent(intent, { privateKey: pkcs8, kid: 'k' });
    const fromKey = await signRoutingIntent(intent, { privateKey: pair.privateKey, kid: 'k' });
    // Ed25519 is deterministic: same key, same input, same signature.
    expect(fromString.signature).toBe(fromKey.signature);
  });
});
