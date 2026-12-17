import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';

export const RISK_SCORE_TOKEN_ISSUER = 'agenticpay-risk-worker';
export const RISK_SCORE_TOKEN_AUDIENCE = 'agenticpay-backend';
export const RISK_SCORE_TOKEN_SCOPE = 'risk:score:write';
export const MAX_RISK_SCORE_TOKEN_TTL_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 15;
const MAX_TOKEN_LENGTH = 8 * 1024;

export interface RiskScoreVerificationKey {
  kid: string;
  publicKey: string;
}

export interface RiskScoreClaims {
  iss: typeof RISK_SCORE_TOKEN_ISSUER;
  aud: typeof RISK_SCORE_TOKEN_AUDIENCE;
  scope: typeof RISK_SCORE_TOKEN_SCOPE;
  sub: string;
  riskId: string;
  score: number;
  iat: number;
  exp: number;
  jti: string;
}

export class RiskScoreTokenError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'RiskScoreTokenError';
  }
}

interface LoadedKey {
  key: KeyObject;
}

export interface RiskScoreReplayStore {
  /** Atomically records a token ID until expiry; false means it was already used. */
  consume(tokenId: string, expiresAt: number): Promise<boolean>;
}

function decodePart(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new RiskScoreTokenError('Malformed risk score token', 'RISK_TOKEN_MALFORMED');
  }
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadKey(publicKey: string): KeyObject {
  const value = publicKey.trim();
  const key = value.startsWith('-----BEGIN')
    ? createPublicKey(value)
    : createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`risk score key must be Ed25519, got ${key.asymmetricKeyType}`);
  }
  return key;
}

export class RiskScoreTokenVerifier {
  private readonly keys = new Map<string, LoadedKey>();

  constructor(
    keys: readonly RiskScoreVerificationKey[],
    private readonly replayStore: RiskScoreReplayStore,
    private readonly now: () => number = Date.now,
  ) {
    for (const entry of keys) {
      if (!entry.kid || this.keys.has(entry.kid)) throw new Error('risk score key IDs must be unique and non-empty');
      this.keys.set(entry.kid, { key: loadKey(entry.publicKey) });
    }
  }

  async verify(token: string): Promise<RiskScoreClaims> {
    if (token.length > MAX_TOKEN_LENGTH) {
      throw new RiskScoreTokenError('Risk score token is too large', 'RISK_TOKEN_MALFORMED');
    }
    const parts = token.split('.');
    if (parts.length !== 3) throw new RiskScoreTokenError('Malformed risk score token', 'RISK_TOKEN_MALFORMED');
    const [headerPart, claimsPart, signaturePart] = parts;

    let header: { alg?: string; typ?: string; kid?: string };
    let claims: Partial<RiskScoreClaims>;
    try {
      const parsedHeader: unknown = JSON.parse(decodePart(headerPart).toString('utf8'));
      const parsedClaims: unknown = JSON.parse(decodePart(claimsPart).toString('utf8'));
      if (!isRecord(parsedHeader) || !isRecord(parsedClaims)) {
        throw new RiskScoreTokenError('Malformed risk score token', 'RISK_TOKEN_MALFORMED');
      }
      header = parsedHeader as { alg?: string; typ?: string; kid?: string };
      claims = parsedClaims as Partial<RiskScoreClaims>;
    } catch (error) {
      if (error instanceof RiskScoreTokenError) throw error;
      throw new RiskScoreTokenError('Malformed risk score token', 'RISK_TOKEN_MALFORMED');
    }
    if (header.alg !== 'EdDSA' || header.typ !== 'risk+jwt' || !header.kid) {
      throw new RiskScoreTokenError('Unsupported risk score token type', 'RISK_TOKEN_MALFORMED');
    }
    const key = this.keys.get(header.kid);
    if (!key) throw new RiskScoreTokenError('Unknown risk score signing key', 'RISK_TOKEN_UNKNOWN_KEY');
    const signature = decodePart(signaturePart);
    if (!verifySignature(null, Buffer.from(`${headerPart}.${claimsPart}`), key.key, signature)) {
      throw new RiskScoreTokenError('Invalid risk score token signature', 'RISK_TOKEN_INVALID');
    }

    const { iss, aud, scope, sub, riskId, score, iat, exp, jti } = claims;
    if (
      iss !== RISK_SCORE_TOKEN_ISSUER ||
      aud !== RISK_SCORE_TOKEN_AUDIENCE ||
      scope !== RISK_SCORE_TOKEN_SCOPE ||
      typeof sub !== 'string' ||
      sub.length === 0 ||
      sub.length > 256 ||
      typeof riskId !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(riskId) ||
      typeof score !== 'number' ||
      !Number.isFinite(score) ||
      score < 0 ||
      score > 100 ||
      typeof iat !== 'number' ||
      typeof exp !== 'number' ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp) ||
      typeof jti !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(jti)
    ) {
      throw new RiskScoreTokenError('Invalid risk score token claims', 'RISK_TOKEN_INVALID');
    }

    const now = Math.floor(this.now() / 1000);
    if (exp <= iat || exp - iat > MAX_RISK_SCORE_TOKEN_TTL_SECONDS || iat > now + CLOCK_SKEW_SECONDS) {
      throw new RiskScoreTokenError('Risk score token lifetime is invalid', 'RISK_TOKEN_INVALID');
    }
    if (exp + CLOCK_SKEW_SECONDS <= now) {
      throw new RiskScoreTokenError('Risk score token has expired', 'RISK_TOKEN_EXPIRED');
    }

    if (!(await this.replayStore.consume(jti, exp + CLOCK_SKEW_SECONDS))) {
      throw new RiskScoreTokenError('Risk score token has already been used', 'RISK_TOKEN_REPLAY');
    }
    return claims as RiskScoreClaims;
  }
}
