import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Direct debit provider webhook signatures (#1835).
 *
 *   x-direct-debit-signature: t=<unix seconds>,v1=<hex hmac-sha256("<t>.<raw body>")>
 *
 * Several `v1=` values may be sent while the provider rotates its secret, and
 * several secrets may be configured here (`DIRECT_DEBIT_WEBHOOK_SECRETS`,
 * comma separated, newest first) while we rotate ours. Any pair matching is
 * enough. Timestamps outside the tolerance are refused, so a captured delivery
 * cannot be replayed later; event ids are additionally de-duplicated by the
 * router.
 */

export const DIRECT_DEBIT_SIGNATURE_HEADER = 'x-direct-debit-signature';
export const DIRECT_DEBIT_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_WEBHOOK_SECRET_LENGTH = 32;

export type SignatureFailure = 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured';

export type SignatureResult = { ok: true; timestamp: number } | { ok: false; reason: SignatureFailure };

export function parseWebhookSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_WEBHOOK_SECRET_LENGTH);
}

export function signDirectDebitPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifyDirectDebitSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = DIRECT_DEBIT_SIGNATURE_TOLERANCE_SECONDS,
): SignatureResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/.test(value ?? '')) candidates.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };

  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) return { ok: true, timestamp };
  }
  return { ok: false, reason: 'mismatch' };
}
