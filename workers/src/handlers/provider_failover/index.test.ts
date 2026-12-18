import { describe, expect, it, vi } from 'vitest';
import {
  FAILOVER_TOKEN_SCOPE,
  MAX_FAILOVER_TOKEN_TTL_SECONDS,
  failoverTokenTtl,
  handleProviderFailoverToken,
  signProviderFailoverToken,
  validateFailoverRequest,
  type FailoverLogger,
} from './index';

const NOW = 1_800_000_000_000;
const REQUEST = {
  paymentId: `0x${'11'.repeat(32)}`,
  fromProvider: `0x${'2a'.repeat(32)}`,
  toProvider: `0x${'33'.repeat(32)}`,
  executor: `0x${'ab'.repeat(20)}`,
};

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeSegment(segment: string): Record<string, unknown> {
  const bytes = Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function keyPair() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const privateKey = base64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)));
  return { pair, env: { PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY: privateKey, PROVIDER_FAILOVER_TOKEN_KEY_ID: 'failover-2026-12' } };
}

function post(body: unknown, init: RequestInit = {}) {
  return new Request('https://edge.test/api/v1/provider-failover/token', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
}

describe('provider failover scoped tokens', () => {
  it('mints an Ed25519 token bound to one failover with a short lifetime', async () => {
    const { pair, env } = await keyPair();
    const { token, claims } = await signProviderFailoverToken(env, { ...REQUEST, subject: 'operator-1' }, NOW);
    const [headerPart, claimsPart, signaturePart] = token.split('.');

    const signature = Uint8Array.from(atob(signaturePart.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const verified = await crypto.subtle.verify(
      { name: 'Ed25519' },
      pair.publicKey,
      signature,
      new TextEncoder().encode(`${headerPart}.${claimsPart}`),
    );

    expect(verified).toBe(true);
    expect(decodeSegment(headerPart)).toEqual({ alg: 'EdDSA', typ: 'failover+jwt', kid: 'failover-2026-12' });
    expect(decodeSegment(claimsPart)).toEqual(claims);
    expect(claims).toMatchObject({
      iss: 'agenticpay-failover-worker',
      aud: 'agenticpay-escrow-signer',
      scope: FAILOVER_TOKEN_SCOPE,
      sub: 'operator-1',
      ...REQUEST,
      iat: NOW / 1000,
      exp: NOW / 1000 + 60,
    });
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('never issues a token that lives longer than two minutes', () => {
    expect(failoverTokenTtl({})).toBe(60);
    expect(failoverTokenTtl({ PROVIDER_FAILOVER_TOKEN_TTL_SECONDS: '30' })).toBe(30);
    expect(failoverTokenTtl({ PROVIDER_FAILOVER_TOKEN_TTL_SECONDS: '86400' })).toBe(MAX_FAILOVER_TOKEN_TTL_SECONDS);
    expect(failoverTokenTtl({ PROVIDER_FAILOVER_TOKEN_TTL_SECONDS: '0' })).toBe(60);
    expect(failoverTokenTtl({ PROVIDER_FAILOVER_TOKEN_TTL_SECONDS: 'soon' })).toBe(60);
  });

  it('applies the contract rules to the requested failover', () => {
    expect(validateFailoverRequest(REQUEST)).toBe(true);
    expect(validateFailoverRequest({ ...REQUEST, toProvider: REQUEST.fromProvider.toUpperCase().replace('0X', '0x') })).toBe(false);
    expect(validateFailoverRequest({ ...REQUEST, paymentId: `0x${'0'.repeat(64)}` })).toBe(false);
    expect(validateFailoverRequest({ ...REQUEST, executor: `0x${'0'.repeat(40)}` })).toBe(false);
    expect(validateFailoverRequest({ ...REQUEST, executor: '0x1234' })).toBe(false);
    expect(validateFailoverRequest({ ...REQUEST, amount: 1 })).toBe(false);
    expect(validateFailoverRequest([REQUEST])).toBe(false);
  });

  it('requires an authenticated operator with the failover scope', async () => {
    const { env } = await keyPair();
    const log = vi.fn<FailoverLogger>();

    const anonymous = await handleProviderFailoverToken(post(REQUEST), env, null, [], log);
    expect(anonymous.status).toBe(401);
    const unscoped = await handleProviderFailoverToken(post(REQUEST), env, 'operator-1', ['risk:score:write'], log);
    expect(unscoped.status).toBe(403);
    expect(await unscoped.json()).toEqual({ error: { code: 'INSUFFICIENT_FAILOVER_SCOPE' } });
    const wrongMethod = await handleProviderFailoverToken(
      new Request('https://edge.test/api/v1/provider-failover/token'),
      env,
      'operator-1',
      [FAILOVER_TOKEN_SCOPE],
      log,
    );
    expect(wrongMethod.status).toBe(405);

    expect(log).toHaveBeenCalledWith('provider_failover.token_denied', { code: 'AUTHENTICATION_REQUIRED', status: 401 });
    expect(log).toHaveBeenCalledWith('provider_failover.token_denied', {
      code: 'INSUFFICIENT_FAILOVER_SCOPE',
      status: 403,
      sub: 'operator-1',
    });
  });

  it('rejects malformed, oversized and ambiguous bodies', async () => {
    const { env } = await keyPair();
    const log = vi.fn<FailoverLogger>();
    const call = (request: Request) =>
      handleProviderFailoverToken(request, env, 'operator-1', [FAILOVER_TOKEN_SCOPE], log);

    expect((await call(post('{not json'))).status).toBe(400);
    expect((await call(post({ ...REQUEST, toProvider: REQUEST.fromProvider }))).status).toBe(400);
    expect((await call(post('x'.repeat(5 * 1024)))).status).toBe(413);
    expect((await call(new Request('https://edge.test/x', { method: 'POST' }))).status).toBe(400);
  });

  it('returns the token with no-store and logs the issuance without the token', async () => {
    const { env } = await keyPair();
    const log = vi.fn<FailoverLogger>();
    const response = await handleProviderFailoverToken(
      post(REQUEST),
      env,
      'operator-1',
      [FAILOVER_TOKEN_SCOPE],
      log,
      () => NOW,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { data } = (await response.json()) as { data: { token: string; expiresAt: number; scope: string } };
    expect(data.expiresAt).toBe(NOW / 1000 + 60);
    expect(data.scope).toBe(FAILOVER_TOKEN_SCOPE);

    expect(log).toHaveBeenCalledTimes(1);
    const [event, fields] = log.mock.calls[0];
    expect(event).toBe('provider_failover.token_issued');
    expect(fields).toMatchObject({ sub: 'operator-1', kid: 'failover-2026-12', ttlSeconds: 60, ...REQUEST });
    expect(JSON.stringify(fields)).not.toContain(data.token.split('.')[2]);
  });

  it('fails closed with 503 when signing is not configured', async () => {
    const log = vi.fn<FailoverLogger>();
    const response = await handleProviderFailoverToken(post(REQUEST), {}, 'operator-1', [FAILOVER_TOKEN_SCOPE], log);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: 'FAILOVER_SIGNING_UNAVAILABLE' } });
    expect(log).toHaveBeenCalledWith('provider_failover.signing_unavailable', {
      sub: 'operator-1',
      reason: 'provider failover token signing is not configured',
    });
  });
});
