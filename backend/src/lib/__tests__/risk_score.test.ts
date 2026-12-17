import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RiskScoreTokenError, RiskScoreTokenVerifier } from '../risk_score.js';

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function token(privateKey: KeyObject, claims: Record<string, unknown>): string {
  const header = encode({ alg: 'EdDSA', typ: 'risk+jwt', kid: 'risk-key' });
  const payload = encode(claims);
  const input = `${header}.${payload}`;
  return `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
}

describe('RiskScoreTokenVerifier', () => {
  const now = 1_800_000_000_000;
  const baseClaims = {
    iss: 'agenticpay-risk-worker',
    aud: 'agenticpay-backend',
    scope: 'risk:score:write',
    sub: 'user-1',
    riskId: 'risk-1',
    score: 25,
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + 60,
    jti: 'unique-risk-token-0001',
  };

  function verifier(publicKey: string, time = now) {
    const consumed = new Set<string>();
    return new RiskScoreTokenVerifier([{ kid: 'risk-key', publicKey }], {
      consume: async (jti) => {
        if (consumed.has(jti)) return false;
        consumed.add(jti);
        return true;
      },
    }, () => time);
  }

  it('accepts a valid short-lived token once and rejects replay', async () => {
    const pair = generateKeyPairSync('ed25519');
    const tokenVerifier = verifier(pair.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const signed = token(pair.privateKey, baseClaims);

    await expect(tokenVerifier.verify(signed)).resolves.toMatchObject({ riskId: 'risk-1', score: 25 });
    await expect(tokenVerifier.verify(signed)).rejects.toThrow('already been used');
  });

  it('rejects tokens with excessive lifetime or elevated scope', async () => {
    const pair = generateKeyPairSync('ed25519');
    const tokenVerifier = verifier(pair.publicKey.export({ type: 'spki', format: 'pem' }).toString());

    for (const invalid of [
      { ...baseClaims, exp: Math.floor(now / 1000) + 121 },
      { ...baseClaims, scope: '*' },
    ]) {
      await expect(tokenVerifier.verify(token(pair.privateKey, invalid))).rejects.toThrow(RiskScoreTokenError);
    }
  });
});
