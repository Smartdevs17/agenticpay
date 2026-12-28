/**
 * Loyalty-credit webhook receiver (#1737).
 *
 * Loyalty providers send signed balance changes to this receiver.  It
 * validates the HMAC over the exact raw JSON body and applies event ids once,
 * so retries are replay-safe.  Credits are additive, redemptions and reversals
 * reduce a customer's available balance, and adjustments set a signed balance.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const LOYALTY_CREDIT_SIGNATURE_HEADER = 'x-loyalty-credit-signature';
export const LOYALTY_CREDIT_TOLERANCE_SECONDS = 300;
export const MIN_LOYALTY_CREDIT_SECRET_LENGTH = 32;
export const MAX_LOYALTY_CREDIT_BODY_BYTES = 16 * 1024;

export type LoyaltyCreditStatus = 200 | 400 | 401 | 404 | 409 | 413 | 422 | 500 | 503;

export interface LoyaltyCreditResult {
  status: LoyaltyCreditStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface LoyaltyCreditRecord {
  accountId: string;
  transactionId: string;
  eventId: string;
  type: string;
  points: string;
  balance: string;
  reason?: string;
  createdAt: number;
}

export interface LoyaltyCreditMetrics {
  received: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
  duplicates: number;
  signatureRejected: Record<string, number>;
}

export interface LoyaltyCreditWebhookOptions {
  /** Shared secrets, newest first. Defaults to LOYALTY_CREDIT_WEBHOOK_SECRETS. */
  secrets?: readonly string[];
  now?: () => number;
  log?: (line: string) => void;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
}

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNSIGNED_POINTS = /^(?:0|[1-9][0-9]{0,18})$/;
const SIGNED_POINTS = /^-?[1-9][0-9]{0,18}$|^0$/;
const HEX64 = /^[0-9a-f]{64}$/;

function failed(status: LoyaltyCreditStatus, code: string, extra: Record<string, unknown> = {}): LoyaltyCreditResult {
  return { status, body: { error: { code, ...extra } } };
}

export function parseLoyaltyCreditSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_LOYALTY_CREDIT_SECRET_LENGTH);
}

export function signLoyaltyCreditPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export type LoyaltyCreditSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

export function verifyLoyaltyCreditSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = LOYALTY_CREDIT_TOLERANCE_SECONDS,
): LoyaltyCreditSignatureResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) timestamp = Number(value);
    else if (key === 'v1' && HEX64.test(value ?? '')) candidates.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) {
    return { ok: false, reason: 'malformed' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) {
      return { ok: true, timestamp };
    }
  }
  return { ok: false, reason: 'mismatch' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CREDIT_TYPES = new Set([
  'loyalty.credited', 'loyalty.credit', 'loyalty.earned',
  'loyalty.credit.awarded', 'loyalty.points.earned',
]);
const DEBIT_TYPES = new Set([
  'loyalty.debited', 'loyalty.redeemed', 'loyalty.points.redeemed',
  'loyalty.credit.reversed', 'loyalty.reversed', 'loyalty.expired',
]);

export class LoyaltyCreditWebhookReceiver {
  readonly metrics: LoyaltyCreditMetrics = {
    received: 0,
    applied: {},
    refused: {},
    duplicates: 0,
    signatureRejected: {},
  };

  private readonly secrets: readonly string[];
  private readonly balances = new Map<string, bigint>();
  private readonly transactions = new Map<string, LoyaltyCreditRecord>();
  private readonly seen = new Map<string, { status: LoyaltyCreditStatus; body: Record<string, unknown> }>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;

  constructor(options: LoyaltyCreditWebhookOptions = {}) {
    this.secrets = options.secrets ?? parseLoyaltyCreditSecrets(process.env.LOYALTY_CREDIT_WEBHOOK_SECRETS);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line: string) => console.info(line));
    this.toleranceSeconds = options.toleranceSeconds ?? LOYALTY_CREDIT_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 50_000;
  }

  getBalance(accountId: string): string {
    return (this.balances.get(accountId) ?? 0n).toString();
  }

  getTransaction(transactionId: string): LoyaltyCreditRecord | undefined {
    const record = this.transactions.get(transactionId);
    return record ? { ...record } : undefined;
  }

  handle(rawBody: string | undefined, signatureHeader: string | undefined): LoyaltyCreditResult {
    this.metrics.received += 1;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_LOYALTY_CREDIT_BODY_BYTES) {
      return failed(413, 'REQUEST_TOO_LARGE');
    }

    const signature = verifyLoyaltyCreditSignature(
      signatureHeader,
      rawBody,
      this.secrets,
      nowSeconds,
      this.toleranceSeconds,
    );
    if (!signature.ok) {
      this.metrics.signatureRejected[signature.reason] = (this.metrics.signatureRejected[signature.reason] ?? 0) + 1;
      this.emit('loyalty_credit.signature_rejected', { reason: signature.reason });
      return signature.reason === 'unconfigured'
        ? failed(503, 'WEBHOOK_UNCONFIGURED')
        : failed(401, 'INVALID_SIGNATURE');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody!);
    } catch {
      return failed(400, 'INVALID_JSON');
    }
    if (!isRecord(parsed)
      || typeof parsed.id !== 'string'
      || !EVENT_ID.test(parsed.id)
      || typeof parsed.type !== 'string'
      || !isRecord(parsed.data)) {
      return failed(400, 'INVALID_EVENT');
    }

    const previous = this.seen.get(parsed.id);
    if (previous) {
      this.metrics.duplicates += 1;
      this.emit('loyalty_credit.duplicate', { eventId: parsed.id, type: parsed.type });
      return { status: previous.status, duplicate: true, body: previous.body };
    }

    const result = this.apply(parsed.id, parsed.type, parsed.data, nowSeconds);
    if (result.status === 200) {
      this.metrics.applied[parsed.type] = (this.metrics.applied[parsed.type] ?? 0) + 1;
      this.emit('loyalty_credit.applied', { eventId: parsed.id, type: parsed.type });
    } else {
      const code = String((result.body.error as { code?: unknown } | undefined)?.code ?? result.status);
      this.metrics.refused[code] = (this.metrics.refused[code] ?? 0) + 1;
      this.emit('loyalty_credit.refused', { eventId: parsed.id, type: parsed.type, reason: code });
    }
    if (this.seen.size >= this.maxRememberedEvents) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(parsed.id, { status: result.status, body: result.body });
    return result;
  }

  private apply(eventId: string, type: string, data: Record<string, unknown>, nowSeconds: number): LoyaltyCreditResult {
    const accountId = firstString(data, ['accountId', 'customerId', 'memberId', 'loyaltyAccountId']);
    const transactionId = firstString(data, ['transactionId', 'creditId', 'eventId', 'redemptionId']);
    const pointsValue = firstString(data, ['points', 'amount', 'amountPoints', 'creditPoints']);
    const reason = typeof data.reason === 'string' && data.reason.length <= 500 ? data.reason : undefined;

    if (!accountId || !ID.test(accountId) || !transactionId || !ID.test(transactionId)) {
      return failed(422, 'INVALID_EVENT');
    }
    if (type === 'loyalty.adjusted' || type === 'loyalty.balance_adjusted') {
      if (!pointsValue || !SIGNED_POINTS.test(pointsValue)) return failed(422, 'INVALID_EVENT');
    } else if (!pointsValue || !UNSIGNED_POINTS.test(pointsValue)) {
      return failed(422, 'INVALID_EVENT');
    }
    if (reason === undefined && data.reason !== undefined) return failed(422, 'INVALID_EVENT');

    const existing = this.transactions.get(transactionId);
    if (existing) {
      if (existing.accountId !== accountId || existing.points !== pointsValue) {
        return failed(409, 'TRANSACTION_CONFLICT');
      }
      return { status: 200, duplicate: true, body: { data: { accountId, transactionId, balance: existing.balance } } };
    }

    const current = this.balances.get(accountId) ?? 0n;
    let next: bigint;
    if (CREDIT_TYPES.has(type)) {
      next = current + BigInt(pointsValue!);
    } else if (DEBIT_TYPES.has(type)) {
      next = current - BigInt(pointsValue!);
      if (next < 0n) return failed(409, 'INSUFFICIENT_BALANCE');
    } else if (type === 'loyalty.adjusted' || type === 'loyalty.balance_adjusted') {
      next = BigInt(pointsValue!);
    } else {
      return failed(400, 'INVALID_EVENT', { reason: 'unknown_type' });
    }

    const record: LoyaltyCreditRecord = {
      accountId,
      transactionId,
      eventId,
      type,
      points: pointsValue!,
      balance: next.toString(),
      createdAt: nowSeconds,
      ...(reason ? { reason } : {}),
    };
    this.transactions.set(transactionId, record);
    this.balances.set(accountId, next);
    return { status: 200, body: { data: { accountId, transactionId, balance: next.toString() } } };
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(JSON.stringify({ service: 'loyalty-credit-webhook', event, ...fields }));
    } catch {
      // Logging must never change the webhook response.
    }
  }
}

function firstString(data: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (typeof data[key] === 'string') return data[key];
  }
  return undefined;
}
