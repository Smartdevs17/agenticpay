const TOKEN_ISSUER = 'agenticpay-risk-worker';
const TOKEN_AUDIENCE = 'agenticpay-backend';
const TOKEN_SCOPE = 'risk:score:write';
const DEFAULT_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 120;
const MAX_BODY_BYTES = 8 * 1024;

export interface RiskScoreEnv {
  RISK_SCORE_TOKEN_PRIVATE_KEY?: string;
  RISK_SCORE_TOKEN_KEY_ID?: string;
  RISK_SCORE_TOKEN_TTL_SECONDS?: string;
}

export interface RiskScoreTokenClaims {
  iss: typeof TOKEN_ISSUER;
  aud: typeof TOKEN_AUDIENCE;
  scope: typeof TOKEN_SCOPE;
  sub: string;
  riskId: string;
  score: number;
  iat: number;
  exp: number;
  jti: string;
}

const signingKeys = new Map<string, Promise<CryptoKey>>();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  return output.buffer;
}

function signingKey(privateKey: string): Promise<CryptoKey> {
  let key = signingKeys.get(privateKey);
  if (!key) {
    key = crypto.subtle.importKey('pkcs8', decodeBase64(privateKey), { name: 'Ed25519' }, false, ['sign']);
    signingKeys.set(privateKey, key);
  }
  return key;
}

function validateRiskScore(input: unknown): input is { riskId: string; score: number } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return (
    typeof value.riskId === 'string' &&
    value.riskId.length > 0 &&
    value.riskId.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/.test(value.riskId) &&
    typeof value.score === 'number' &&
    Number.isFinite(value.score) &&
    value.score >= 0 &&
    value.score <= 100
  );
}

export async function signRiskScoreToken(
  env: RiskScoreEnv,
  input: { riskId: string; score: number; subject: string },
  now = Date.now(),
): Promise<string> {
  if (!env.RISK_SCORE_TOKEN_PRIVATE_KEY || !env.RISK_SCORE_TOKEN_KEY_ID) {
    throw new Error('risk score token signing is not configured');
  }
  if (!validateRiskScore(input) || !input.subject || input.subject.length > 256) {
    throw new Error('invalid risk score token claims');
  }
  const configuredTtl = Number(env.RISK_SCORE_TOKEN_TTL_SECONDS ?? DEFAULT_TTL_SECONDS);
  const ttl = Math.min(
    Number.isFinite(configuredTtl) && configuredTtl > 0
      ? Math.floor(configuredTtl)
      : DEFAULT_TTL_SECONDS,
    MAX_TTL_SECONDS,
  );
  const iat = Math.floor(now / 1000);
  const header = { alg: 'EdDSA', typ: 'risk+jwt', kid: env.RISK_SCORE_TOKEN_KEY_ID };
  const claims: RiskScoreTokenClaims = {
    iss: TOKEN_ISSUER,
    aud: TOKEN_AUDIENCE,
    scope: TOKEN_SCOPE,
    sub: input.subject,
    riskId: input.riskId,
    score: input.score,
    iat,
    exp: iat + ttl,
    jti: crypto.randomUUID(),
  };
  const signingInput = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    await signingKey(env.RISK_SCORE_TOKEN_PRIVATE_KEY),
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function handleRiskScore(
  request: Request,
  env: RiskScoreEnv,
  userId: string | null,
  roles: readonly string[] = [],
): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ error: { code: 'METHOD_NOT_ALLOWED' } }, { status: 405 });
  }
  if (!userId) {
    return Response.json({ error: { code: 'AUTHENTICATION_REQUIRED' } }, { status: 401 });
  }
  if (!roles.includes(TOKEN_SCOPE)) {
    return Response.json({ error: { code: 'INSUFFICIENT_RISK_SCORE_SCOPE' } }, { status: 403 });
  }
  const body = await readRequestBodyWithinLimit(request, MAX_BODY_BYTES);
  if (body === 'too-large') {
    return Response.json({ error: { code: 'REQUEST_TOO_LARGE' } }, { status: 413 });
  }
  if (!body) {
    return Response.json({ error: { code: 'INVALID_RISK_SCORE' } }, { status: 400 });
  }
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return Response.json({ error: { code: 'INVALID_RISK_SCORE' } }, { status: 400 });
  }
  if (!validateRiskScore(input)) {
    return Response.json({ error: { code: 'INVALID_RISK_SCORE' } }, { status: 400 });
  }

  try {
    const token = await signRiskScoreToken(env, { ...input, subject: userId });
    return Response.json({ data: { token, tokenType: 'Bearer' } }, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[risk-score] Token signing failed:', error);
    return Response.json({ error: { code: 'RISK_SCORE_SIGNING_UNAVAILABLE' } }, { status: 503 });
  }
}
import { readRequestBodyWithinLimit } from '../../requestBody';

