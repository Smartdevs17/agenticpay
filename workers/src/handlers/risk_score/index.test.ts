import { describe, expect, it } from 'vitest';
import { handleRiskScore, signRiskScoreToken } from './index';

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe('risk score scoped tokens', () => {
  it('signs the risk score with a narrow scope and bounded lifetime', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const privateKey = base64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)));
    const token = await signRiskScoreToken({
      RISK_SCORE_TOKEN_PRIVATE_KEY: privateKey,
      RISK_SCORE_TOKEN_KEY_ID: 'risk-key',
      RISK_SCORE_TOKEN_TTL_SECONDS: '900',
    }, {
      riskId: 'risk-1',
      score: 25,
      subject: 'user-1',
    }, 1_800_000_000_000);
    const [headerPart, claimsPart, signaturePart] = token.split('.');
    const header = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(headerPart.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0)),
    ));
    const claims = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(claimsPart.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0)),
    ));
    const signature = Uint8Array.from(
      atob(signaturePart.replace(/-/g, '+').replace(/_/g, '/')),
      (char) => char.charCodeAt(0),
    );
    const verified = await crypto.subtle.verify(
      { name: 'Ed25519' },
      pair.publicKey,
      signature,
      new TextEncoder().encode(`${headerPart}.${claimsPart}`),
    );

    expect(verified).toBe(true);
    expect(header).toMatchObject({ alg: 'EdDSA', typ: 'risk+jwt', kid: 'risk-key' });
    expect(claims).toMatchObject({
      iss: 'agenticpay-risk-worker',
      aud: 'agenticpay-backend',
      scope: 'risk:score:write',
      sub: 'user-1',
      score: 25,
      exp: claims.iat + 120,
    });
  });

  it('requires an authenticated subject and validates score bounds', async () => {
    const env = {
      RISK_SCORE_TOKEN_PRIVATE_KEY: 'not-used',
      RISK_SCORE_TOKEN_KEY_ID: 'risk-key',
    };
    const unauthenticated = await handleRiskScore(
      new Request('https://edge.test/api/v1/risk-score/sign', { method: 'POST', body: '{}' }),
      env,
      null,
    );
    expect(unauthenticated.status).toBe(401);
    const unauthorized = await handleRiskScore(
      new Request('https://edge.test/api/v1/risk-score/sign', { method: 'POST', body: '{}' }),
      env,
      'user-1',
      [],
    );
    expect(unauthorized.status).toBe(403);

    await expect(signRiskScoreToken(env, {
      riskId: 'risk-1',
      score: 101,
      subject: 'user-1',
    })).rejects.toThrow('invalid risk score token claims');
  });

  it('refuses to mint tokens without a configured key pair', async () => {
    await expect(signRiskScoreToken({}, {
      riskId: 'risk-1',
      score: 25,
      subject: 'user-1',
    })).rejects.toThrow('risk score token signing is not configured');
  });
});
