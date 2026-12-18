import { TypedDataEncoder, Wallet, verifyTypedData } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { signProviderFailoverToken } from '../../workers/src/handlers/provider_failover';
import {
  FailoverTokenError,
  INTENT_TYPE,
  MAX_INTENT_LIFETIME_SECONDS,
  authorizeProviderFailover,
  createFailoverMetrics,
  failoverIntentDigest,
  failoverIntentTypedData,
  importFailoverPublicKeys,
  verifyFailoverToken,
  type FailoverAuditEvent,
  type FailoverIntent,
} from './provider_failover';

// Tokens come from the real edge worker issuer, which pins the cross-runtime format.
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const REQUEST = {
  paymentId: `0x${'11'.repeat(32)}`,
  fromProvider: `0x${'2a'.repeat(32)}`,
  toProvider: `0x${'33'.repeat(32)}`,
  executor: `0x${'ab'.repeat(20)}`,
};
const DOMAIN = { chainId: 31337, verifyingContract: '0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f' };

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function issuer(kid = 'failover-a') {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const env = {
    PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY: base64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))),
    PROVIDER_FAILOVER_TOKEN_KEY_ID: kid,
  };
  const publicKey = base64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)));
  return { env, kid, publicKey };
}

function spentStore() {
  const spent = new Set<string>();
  return vi.fn(async (jti: string) => {
    if (spent.has(jti)) return false;
    spent.add(jti);
    return true;
  });
}

async function tokenFor(env: Awaited<ReturnType<typeof issuer>>['env'], overrides: Partial<typeof REQUEST> = {}, ttl?: string) {
  const { token } = await signProviderFailoverToken(
    { ...env, PROVIDER_FAILOVER_TOKEN_TTL_SECONDS: ttl },
    { ...REQUEST, ...overrides, subject: 'operator-1' },
    NOW_MS,
  );
  return token;
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'FailoverTokenError', code });
}

describe('verifyFailoverToken', () => {
  it('accepts a worker-minted token bound to the requested failover, once', async () => {
    const { env, kid, publicKey } = await issuer();
    const keys = await importFailoverPublicKeys({ [kid]: publicKey });
    const consumeJti = spentStore();
    const token = await tokenFor(env);

    const claims = await verifyFailoverToken(token, { keys, expected: REQUEST, nowSeconds: NOW, consumeJti });
    expect(claims).toMatchObject({ sub: 'operator-1', exp: NOW + 60, ...REQUEST });
    expect(consumeJti).toHaveBeenCalledWith(claims.jti, NOW + 60);

    await expectCode(verifyFailoverToken(token, { keys, expected: REQUEST, nowSeconds: NOW, consumeJti }), 'TOKEN_REPLAYED');
  });

  it('refuses a token for any other payment, provider pair or executor without burning it', async () => {
    const { env, kid, publicKey } = await issuer();
    const keys = await importFailoverPublicKeys({ [kid]: publicKey });
    const consumeJti = spentStore();
    const token = await tokenFor(env);

    for (const expected of [
      { ...REQUEST, paymentId: `0x${'12'.repeat(32)}` },
      { ...REQUEST, toProvider: `0x${'44'.repeat(32)}` },
      { ...REQUEST, fromProvider: `0x${'55'.repeat(32)}` },
      { ...REQUEST, executor: `0x${'cd'.repeat(20)}` },
    ]) {
      await expectCode(verifyFailoverToken(token, { keys, expected, nowSeconds: NOW, consumeJti }), 'TOKEN_BINDING_MISMATCH');
    }
    expect(consumeJti).not.toHaveBeenCalled();
    // Case differences in hex are not a different binding.
    await expect(
      verifyFailoverToken(token, {
        keys,
        expected: { ...REQUEST, executor: REQUEST.executor.toUpperCase().replace('0X', '0x') },
        nowSeconds: NOW,
        consumeJti,
      }),
    ).resolves.toMatchObject({ executor: REQUEST.executor });
  });

  it('enforces expiry, issue time and the two minute lifetime cap', async () => {
    const { env, kid, publicKey } = await issuer();
    const keys = await importFailoverPublicKeys({ [kid]: publicKey });
    const consumeJti = spentStore();
    const token = await tokenFor(env, {}, '30');

    await expectCode(verifyFailoverToken(token, { keys, expected: REQUEST, nowSeconds: NOW + 30, consumeJti }), 'TOKEN_EXPIRED');
    await expectCode(verifyFailoverToken(token, { keys, expected: REQUEST, nowSeconds: NOW - 60, consumeJti }), 'TOKEN_NOT_YET_VALID');

    // A correctly signed token that claims a long lifetime is still refused.
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const forged = await signRaw(pair.privateKey, { kid: 'long' }, {
      iss: 'agenticpay-failover-worker',
      aud: 'agenticpay-escrow-signer',
      scope: 'provider:failover:execute',
      sub: 'operator-1',
      ...REQUEST,
      iat: NOW,
      exp: NOW + 3600,
      jti: '3f0d3b2c-0000-4000-8000-000000000001',
    });
    const longKeys = new Map([['long', pair.publicKey]]);
    await expectCode(verifyFailoverToken(forged, { keys: longKeys, expected: REQUEST, nowSeconds: NOW, consumeJti }), 'TOKEN_TOO_LONG_LIVED');
  });

  it('checks audience and scope on signed claims', async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const keys = new Map([['k', pair.publicKey]]);
    const base = {
      iss: 'agenticpay-failover-worker',
      aud: 'agenticpay-escrow-signer',
      scope: 'provider:failover:execute',
      sub: 'operator-1',
      ...REQUEST,
      iat: NOW,
      exp: NOW + 60,
      jti: '3f0d3b2c-0000-4000-8000-000000000002',
    };
    const consumeJti = spentStore();
    const verify = (token: string) => verifyFailoverToken(token, { keys, expected: REQUEST, nowSeconds: NOW, consumeJti });

    await expectCode(verify(await signRaw(pair.privateKey, { kid: 'k' }, { ...base, aud: 'agenticpay-backend' })), 'TOKEN_WRONG_AUDIENCE');
    await expectCode(verify(await signRaw(pair.privateKey, { kid: 'k' }, { ...base, scope: 'risk:score:write' })), 'TOKEN_WRONG_SCOPE');
    await expectCode(verify(await signRaw(pair.privateKey, { kid: 'k', typ: 'risk+jwt' }, base)), 'TOKEN_MALFORMED');
    await expect(verify(await signRaw(pair.privateKey, { kid: 'k' }, base))).resolves.toMatchObject({ sub: 'operator-1' });
  });

  it('rejects unknown keys, tampered tokens and garbage', async () => {
    const a = await issuer('failover-a');
    const b = await issuer('failover-b');
    const keys = await importFailoverPublicKeys({ [a.kid]: a.publicKey });
    const consumeJti = spentStore();
    const verify = (token: unknown) => verifyFailoverToken(token, { keys, expected: REQUEST, nowSeconds: NOW, consumeJti });

    await expectCode(verify(await tokenFor(b.env)), 'TOKEN_UNKNOWN_KEY');
    const [header, , signature] = (await tokenFor(a.env)).split('.');
    const [, otherClaims] = (await tokenFor(a.env, { toProvider: `0x${'44'.repeat(32)}` })).split('.');
    await expectCode(verify(`${header}.${otherClaims}.${signature}`), 'TOKEN_BAD_SIGNATURE');
    await expectCode(verify('a.b'), 'TOKEN_MALFORMED');
    await expectCode(verify(42), 'TOKEN_MALFORMED');
    await expectCode(verify(`${header}.${otherClaims}.***`), 'TOKEN_MALFORMED');
    expect(consumeJti).not.toHaveBeenCalled();
  });

  it('keeps the previous key valid during a rotation', async () => {
    const old = await issuer('failover-old');
    const next = await issuer('failover-new');
    const keys = await importFailoverPublicKeys({ [old.kid]: old.publicKey, [next.kid]: next.publicKey });
    const consumeJti = spentStore();

    await expect(verifyFailoverToken(await tokenFor(old.env), { keys, expected: REQUEST, nowSeconds: NOW, consumeJti })).resolves.toBeTruthy();
    await expect(verifyFailoverToken(await tokenFor(next.env), { keys, expected: REQUEST, nowSeconds: NOW, consumeJti })).resolves.toBeTruthy();
  });
});

describe('failover intent digest', () => {
  const intent: FailoverIntent = {
    paymentId: `0x${'11'.repeat(32)}`,
    fromProvider: `0x${'2a'.repeat(32)}`,
    toProvider: `0x${'33'.repeat(32)}`,
    nonce: 7n,
    deadline: BigInt(NOW + 60),
    executor: `0x${'ab'.repeat(20)}`,
  };

  it('matches the EIP-712 hash ProviderFailover.sol recovers from', () => {
    const typed = failoverIntentTypedData(intent, DOMAIN);
    expect(failoverIntentDigest(intent, DOMAIN)).toBe(TypedDataEncoder.hash(typed.domain, typed.types, typed.message));
    expect(INTENT_TYPE).toBe(TypedDataEncoder.from(typed.types).encodeType('FailoverIntent'));
  });

  it('changes with every field and with the domain', () => {
    const base = failoverIntentDigest(intent, DOMAIN);
    const variants: FailoverIntent[] = [
      { ...intent, paymentId: `0x${'12'.repeat(32)}` },
      { ...intent, fromProvider: `0x${'2b'.repeat(32)}` },
      { ...intent, toProvider: `0x${'34'.repeat(32)}` },
      { ...intent, nonce: 8n },
      { ...intent, deadline: intent.deadline + 1n },
      { ...intent, executor: `0x${'ac'.repeat(20)}` },
    ];
    for (const variant of variants) expect(failoverIntentDigest(variant, DOMAIN)).not.toBe(base);
    expect(failoverIntentDigest(intent, { ...DOMAIN, chainId: 1 })).not.toBe(base);
    expect(failoverIntentDigest(intent, { ...DOMAIN, verifyingContract: `0x${'01'.repeat(20)}` })).not.toBe(base);
  });
});

describe('authorizeProviderFailover', () => {
  it('signs an intent whose deadline never outlives the token', async () => {
    const { env, kid, publicKey } = await issuer();
    const keys = await importFailoverPublicKeys({ [kid]: publicKey });
    const wallet = new Wallet(`0x${'a1'.repeat(32)}`);
    const metrics = createFailoverMetrics();
    const events: FailoverAuditEvent[] = [];

    const result = await authorizeProviderFailover(await tokenFor(env), {
      keys,
      request: REQUEST,
      nonce: 3n,
      domain: DOMAIN,
      nowSeconds: NOW,
      consumeJti: spentStore(),
      sign: (typed) => wallet.signTypedData(typed.domain, typed.types, typed.message),
      metrics,
      onEvent: (event) => events.push(event),
    });

    expect(result.intent).toEqual({ ...REQUEST, nonce: 3n, deadline: BigInt(NOW + 60) });
    expect(result.intent.deadline).toBeLessThanOrEqual(BigInt(NOW + MAX_INTENT_LIFETIME_SECONDS));
    const typed = failoverIntentTypedData(result.intent, DOMAIN);
    expect(verifyTypedData(typed.domain, typed.types, typed.message, result.signature)).toBe(wallet.address);
    expect(result.digest).toBe(TypedDataEncoder.hash(typed.domain, typed.types, typed.message));
    expect(metrics).toEqual({ authorised: 1, denied: {} });
    expect(events).toEqual([
      {
        type: 'provider_failover.authorised',
        jti: result.claims.jti,
        sub: 'operator-1',
        paymentId: REQUEST.paymentId,
        nonce: '3',
        deadline: String(NOW + 60),
      },
    ]);
  });

  it('never calls the signer for a rejected token, and counts the denial', async () => {
    const { env, kid, publicKey } = await issuer();
    const keys = await importFailoverPublicKeys({ [kid]: publicKey });
    const sign = vi.fn();
    const metrics = createFailoverMetrics();
    const onEvent = vi.fn();
    const options = { keys, nonce: 0n, domain: DOMAIN, nowSeconds: NOW, consumeJti: spentStore(), sign, metrics, onEvent };

    await expectCode(
      authorizeProviderFailover(await tokenFor(env), { ...options, request: { ...REQUEST, toProvider: `0x${'44'.repeat(32)}` } }),
      'TOKEN_BINDING_MISMATCH',
    );
    await expectCode(authorizeProviderFailover(await tokenFor(env), { ...options, request: REQUEST, nowSeconds: NOW + 61 }), 'TOKEN_EXPIRED');

    expect(sign).not.toHaveBeenCalled();
    expect(metrics.denied).toEqual({ TOKEN_BINDING_MISMATCH: 1, TOKEN_EXPIRED: 1 });
    expect(onEvent).toHaveBeenCalledWith({ type: 'provider_failover.denied', code: 'TOKEN_EXPIRED', paymentId: REQUEST.paymentId });
  });

  it('refuses a malleable signature from the signer', async () => {
    const { env, kid, publicKey } = await issuer();
    const keys = await importFailoverPublicKeys({ [kid]: publicKey });
    const highS = `0x${'01'.repeat(32)}${'ff'.repeat(32)}1b`;

    const error = await authorizeProviderFailover(await tokenFor(env), {
      keys,
      request: REQUEST,
      nonce: 0n,
      domain: DOMAIN,
      nowSeconds: NOW,
      consumeJti: spentStore(),
      sign: async () => highS,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(FailoverTokenError);
    expect((error as FailoverTokenError).code).toBe('INTENT_INVALID');
  });
});

async function signRaw(privateKey: CryptoKey, header: Record<string, string>, claims: Record<string, unknown>) {
  const enc = (value: unknown) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const input = `${enc({ alg: 'EdDSA', typ: 'failover+jwt', ...header })}.${enc(claims)}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(input)));
  return `${input}.${btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}
