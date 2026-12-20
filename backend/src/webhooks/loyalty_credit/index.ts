/**
 * Loyalty credit ledger, signed webhook receiver, and operator override audit trail (#1737).
 *
 * - Signed webhooks (`x-loyalty-credit-signature: t=<unix>,v1=<hex>`) ingest
 *   `loyalty.credit.issued`, `loyalty.credit.redeemed`, and `loyalty.credit.voided`
 *   events with constant-time HMAC-SHA256 verification, replay-window bounds, and
 *   per-event idempotency.
 * - Automated issuances enforce per-credit and per-customer balance caps.
 * - Authorized operators (`admin`, `owner`, `ops_override`) can apply audited
 *   overrides (grant above automated cap, clawback, or expiry extension) up to
 *   a hard safety ceiling, recorded in a tamper-evident SHA-256 hash chain.
 * - Every decision emits structured JSON `loyalty_credit.*` events and counters.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const LOYALTY_SIGNATURE_HEADER = 'x-loyalty-credit-signature';
export const LOYALTY_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_LOYALTY_SECRET_LENGTH = 32;
export const MAX_LOYALTY_BODY_BYTES = 32 * 1024;
export const DEFAULT_MAX_SINGLE_CREDIT_MINOR = 50_000;
export const DEFAULT_MAX_CUSTOMER_BALANCE_MINOR = 200_000;
export const DEFAULT_MAX_OPERATOR_OVERRIDE_MINOR = 500_000;

export const OPERATOR_OVERRIDE_ROLES = ['admin', 'owner', 'ops_override'] as const;
export type OperatorOverrideRole = (typeof OPERATOR_OVERRIDE_ROLES)[number];

export type LoyaltyCreditStatus = 'active' | 'voided';
export type OperatorOverrideAction = 'grant' | 'clawback' | 'extend_expiry';

export interface LoyaltyCreditGrant {
  creditId: string;
  tenantId: string;
  customerId: string;
  originalAmountMinor: number;
  remainingAmountMinor: number;
  currency: string;
  campaignId: string | null;
  status: LoyaltyCreditStatus;
  issuedAt: number;
  expiresAt: number | null;
  overrideId: string | null;
}

export interface OperatorOverrideAuditEntry {
  overrideId: string;
  tenantId: string;
  customerId: string;
  action: OperatorOverrideAction;
  creditId: string;
  deltaMinor: number;
  currency: string;
  operatorId: string;
  operatorRole: OperatorOverrideRole;
  reason: string;
  ticketRef: string;
  correlationId: string | null;
  timestamp: number;
  prevHash: string;
  entryHash: string;
}

export type LoyaltyCreditErrorCode =
  | 'WEBHOOK_UNCONFIGURED'
  | 'INVALID_SIGNATURE'
  | 'REQUEST_TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_INPUT'
  | 'CREDIT_EXISTS'
  | 'CREDIT_NOT_FOUND'
  | 'CREDIT_CAP_EXCEEDED'
  | 'INSUFFICIENT_BALANCE'
  | 'CREDIT_ALREADY_VOIDED'
  | 'OVERRIDE_FORBIDDEN'
  | 'OVERRIDE_LIMIT_EXCEEDED'
  | 'IDEMPOTENCY_CONFLICT';

export const LOYALTY_CREDIT_HTTP_STATUS: Record<LoyaltyCreditErrorCode, number> = {
  WEBHOOK_UNCONFIGURED: 503,
  INVALID_SIGNATURE: 401,
  REQUEST_TOO_LARGE: 413,
  INVALID_JSON: 400,
  INVALID_INPUT: 422,
  CREDIT_EXISTS: 409,
  CREDIT_NOT_FOUND: 404,
  CREDIT_CAP_EXCEEDED: 422,
  INSUFFICIENT_BALANCE: 422,
  CREDIT_ALREADY_VOIDED: 409,
  OVERRIDE_FORBIDDEN: 403,
  OVERRIDE_LIMIT_EXCEEDED: 422,
  IDEMPOTENCY_CONFLICT: 409,
};

export class LoyaltyCreditError extends Error {
  readonly code: LoyaltyCreditErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: LoyaltyCreditErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'LoyaltyCreditError';
    this.code = code;
    this.status = LOYALTY_CREDIT_HTTP_STATUS[code];
    this.details = details;
  }
}

export interface LoyaltyCreditEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createLoyaltyCreditEvents(
  write: (line: string) => void = (line) => console.info(line),
): LoyaltyCreditEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'loyalty-credit', event, ...fields }));
      } catch {
        // Observability writes must never disrupt loyalty processing.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3,6}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const GENESIS_HASH = '0'.repeat(64);
const ROLE_SET = new Set<string>(OPERATOR_OVERRIDE_ROLES);

function computeAuditHash(entry: Omit<OperatorOverrideAuditEntry, 'entryHash'>): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

export function verifyOverrideAuditChain(entries: readonly OperatorOverrideAuditEntry[]): boolean {
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    if (entry.prevHash !== prev) return false;
    const { entryHash, ...unsigned } = entry;
    if (computeAuditHash(unsigned) !== entryHash) return false;
    prev = entryHash;
  }
  return true;
}

export interface LoyaltyCreditLedgerOptions {
  maxSingleCreditMinor?: number;
  maxCustomerBalanceMinor?: number;
  maxOperatorOverrideMinor?: number;
  nowSeconds?: () => number;
  events?: LoyaltyCreditEvents;
}

export interface IssueLoyaltyCreditInput {
  creditId: string;
  tenantId: string;
  customerId: string;
  amountMinor: number;
  currency: string;
  campaignId?: string;
  expiresAt?: number;
}

export interface RedeemLoyaltyCreditInput {
  tenantId: string;
  customerId: string;
  amountMinor: number;
  currency: string;
}

export interface OperatorOverrideInput {
  tenantId: string;
  customerId: string;
  action: OperatorOverrideAction;
  creditId?: string;
  amountMinor?: number;
  currency: string;
  newExpiresAt?: number;
  operatorId: string;
  operatorRole: string;
  reason: string;
  ticketRef: string;
  idempotencyKey: string;
  correlationId?: string;
}

export interface OperatorOverrideResult {
  override: OperatorOverrideAuditEntry;
  grant: LoyaltyCreditGrant;
  balanceMinor: number;
  replayed: boolean;
}

export class LoyaltyCreditLedger {
  private readonly grants = new Map<string, LoyaltyCreditGrant>();
  private readonly auditTrail: OperatorOverrideAuditEntry[] = [];
  private readonly overrideIdempotency = new Map<string, { digest: string; result: OperatorOverrideResult }>();
  private readonly maxSingleCreditMinor: number;
  private readonly maxCustomerBalanceMinor: number;
  private readonly maxOperatorOverrideMinor: number;
  private readonly nowSeconds: () => number;
  readonly events: LoyaltyCreditEvents;

  constructor(options: LoyaltyCreditLedgerOptions = {}) {
    this.maxSingleCreditMinor = options.maxSingleCreditMinor ?? DEFAULT_MAX_SINGLE_CREDIT_MINOR;
    this.maxCustomerBalanceMinor = options.maxCustomerBalanceMinor ?? DEFAULT_MAX_CUSTOMER_BALANCE_MINOR;
    this.maxOperatorOverrideMinor = options.maxOperatorOverrideMinor ?? DEFAULT_MAX_OPERATOR_OVERRIDE_MINOR;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.events = options.events ?? createLoyaltyCreditEvents(() => {});
  }

  getActiveBalance(tenantId: string, customerId: string, currency: string): number {
    const normalizedCcy = currency.trim().toUpperCase();
    const now = this.nowSeconds();
    let total = 0;
    for (const grant of this.grants.values()) {
      if (
        grant.tenantId === tenantId &&
        grant.customerId === customerId &&
        grant.currency === normalizedCcy &&
        grant.status === 'active' &&
        (grant.expiresAt === null || grant.expiresAt > now)
      ) {
        total += grant.remainingAmountMinor;
      }
    }
    return total;
  }

  getGrant(creditId: string): LoyaltyCreditGrant | null {
    const grant = this.grants.get(creditId);
    return grant ? { ...grant } : null;
  }

  listOverrideAudit(): readonly OperatorOverrideAuditEntry[] {
    return this.auditTrail.map((entry) => ({ ...entry }));
  }

  issue(input: IssueLoyaltyCreditInput): LoyaltyCreditGrant {
    if (!SAFE_ID.test(input.creditId) || !SAFE_ID.test(input.tenantId) || !SAFE_ID.test(input.customerId)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'creditId, tenantId, and customerId must be valid identifiers');
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'amountMinor must be a positive safe integer');
    }
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'currency must be a valid 3-6 letter code');
    }
    if (this.grants.has(input.creditId)) {
      throw new LoyaltyCreditError('CREDIT_EXISTS', `credit ${input.creditId} already exists`);
    }
    if (input.amountMinor > this.maxSingleCreditMinor) {
      throw new LoyaltyCreditError(
        'CREDIT_CAP_EXCEEDED',
        `amount ${input.amountMinor} exceeds automated single-credit cap ${this.maxSingleCreditMinor}`,
        { limit: this.maxSingleCreditMinor },
      );
    }
    const currentBalance = this.getActiveBalance(input.tenantId, input.customerId, currency);
    if (currentBalance + input.amountMinor > this.maxCustomerBalanceMinor) {
      throw new LoyaltyCreditError(
        'CREDIT_CAP_EXCEEDED',
        `issuance would exceed automated balance cap ${this.maxCustomerBalanceMinor}`,
        { currentBalance, limit: this.maxCustomerBalanceMinor },
      );
    }

    const now = this.nowSeconds();
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'expiresAt must be a future unix timestamp');
    }

    const grant: LoyaltyCreditGrant = {
      creditId: input.creditId,
      tenantId: input.tenantId,
      customerId: input.customerId,
      originalAmountMinor: input.amountMinor,
      remainingAmountMinor: input.amountMinor,
      currency,
      campaignId: input.campaignId ?? null,
      status: 'active',
      issuedAt: now,
      expiresAt: input.expiresAt ?? null,
      overrideId: null,
    };
    this.grants.set(grant.creditId, grant);
    this.events.emit('loyalty_credit.issued', {
      tenantId: grant.tenantId,
      customerId: grant.customerId,
      creditId: grant.creditId,
      amountMinor: grant.originalAmountMinor,
      currency: grant.currency,
    });
    return { ...grant };
  }

  redeem(input: RedeemLoyaltyCreditInput): { debitedMinor: number; balanceMinor: number } {
    if (!SAFE_ID.test(input.tenantId) || !SAFE_ID.test(input.customerId)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'tenantId and customerId must be valid identifiers');
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'amountMinor must be a positive safe integer');
    }
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'currency must be a valid 3-6 letter code');
    }

    const available = this.getActiveBalance(input.tenantId, input.customerId, currency);
    if (available < input.amountMinor) {
      throw new LoyaltyCreditError(
        'INSUFFICIENT_BALANCE',
        `requested ${input.amountMinor} exceeds active loyalty balance ${available}`,
        { available, requested: input.amountMinor },
      );
    }

    const now = this.nowSeconds();
    // FIFO by soonest expiry first, then earliest issuance
    const eligible = [...this.grants.values()]
      .filter(
        (g) =>
          g.tenantId === input.tenantId &&
          g.customerId === input.customerId &&
          g.currency === currency &&
          g.status === 'active' &&
          g.remainingAmountMinor > 0 &&
          (g.expiresAt === null || g.expiresAt > now),
      )
      .sort((a, b) => {
        const expA = a.expiresAt ?? Number.MAX_SAFE_INTEGER;
        const expB = b.expiresAt ?? Number.MAX_SAFE_INTEGER;
        return expA - expB || a.issuedAt - b.issuedAt;
      });

    let remaining = input.amountMinor;
    for (const grant of eligible) {
      if (remaining === 0) break;
      const take = Math.min(grant.remainingAmountMinor, remaining);
      grant.remainingAmountMinor -= take;
      remaining -= take;
    }

    const balanceMinor = this.getActiveBalance(input.tenantId, input.customerId, currency);
    this.events.emit('loyalty_credit.redeemed', {
      tenantId: input.tenantId,
      customerId: input.customerId,
      debitedMinor: input.amountMinor,
      balanceMinor,
      currency,
    });
    return { debitedMinor: input.amountMinor, balanceMinor };
  }

  voidCredit(tenantId: string, creditId: string): LoyaltyCreditGrant {
    const grant = this.grants.get(creditId);
    if (!grant || grant.tenantId !== tenantId) {
      throw new LoyaltyCreditError('CREDIT_NOT_FOUND', `credit ${creditId} not found`);
    }
    if (grant.status === 'voided') {
      throw new LoyaltyCreditError('CREDIT_ALREADY_VOIDED', `credit ${creditId} is already voided`);
    }
    grant.status = 'voided';
    grant.remainingAmountMinor = 0;
    this.events.emit('loyalty_credit.voided', {
      tenantId,
      customerId: grant.customerId,
      creditId,
    });
    return { ...grant };
  }

  applyOperatorOverride(input: OperatorOverrideInput): OperatorOverrideResult {
    if (!ROLE_SET.has(input.operatorRole)) {
      this.events.emit('loyalty_credit.override_denied', {
        tenantId: input.tenantId,
        operatorId: input.operatorId,
        role: input.operatorRole,
        reason: 'insufficient_role',
      });
      throw new LoyaltyCreditError(
        'OVERRIDE_FORBIDDEN',
        `role "${input.operatorRole}" is not authorized for loyalty operator overrides`,
      );
    }
    if (!SAFE_ID.test(input.operatorId) || !SAFE_ID.test(input.tenantId) || !SAFE_ID.test(input.customerId)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'operatorId, tenantId, and customerId must be valid identifiers');
    }
    if (!SAFE_ID.test(input.ticketRef)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'ticketRef must be a valid ticket identifier');
    }
    if (!SAFE_ID.test(input.idempotencyKey)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'idempotencyKey must be a valid identifier');
    }
    const reason = input.reason.trim();
    if (reason.length < 8 || reason.length > 240) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'override reason must be between 8 and 240 characters');
    }
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) {
      throw new LoyaltyCreditError('INVALID_INPUT', 'currency must be a valid 3-6 letter code');
    }

    const scopedKey = `${input.tenantId}:${input.idempotencyKey}`;
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          tenantId: input.tenantId,
          customerId: input.customerId,
          action: input.action,
          creditId: input.creditId ?? null,
          amountMinor: input.amountMinor ?? null,
          currency,
          newExpiresAt: input.newExpiresAt ?? null,
          operatorId: input.operatorId,
          ticketRef: input.ticketRef,
        }),
      )
      .digest('hex');

    const cached = this.overrideIdempotency.get(scopedKey);
    if (cached) {
      if (cached.digest !== digest) {
        throw new LoyaltyCreditError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with a different operator override payload',
        );
      }
      return {
        override: { ...cached.result.override },
        grant: { ...cached.result.grant },
        balanceMinor: cached.result.balanceMinor,
        replayed: true,
      };
    }

    const now = this.nowSeconds();
    const overrideId = `ovr_${randomUUID()}`;
    let grant: LoyaltyCreditGrant;
    let deltaMinor = 0;

    if (input.action === 'grant') {
      const amountMinor = input.amountMinor ?? 0;
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new LoyaltyCreditError('INVALID_INPUT', 'grant override requires a positive amountMinor');
      }
      if (amountMinor > this.maxOperatorOverrideMinor) {
        throw new LoyaltyCreditError(
          'OVERRIDE_LIMIT_EXCEEDED',
          `override grant ${amountMinor} exceeds hard safety ceiling ${this.maxOperatorOverrideMinor}`,
          { limit: this.maxOperatorOverrideMinor },
        );
      }
      const creditId = input.creditId ?? `crd_${overrideId}`;
      if (!SAFE_ID.test(creditId)) {
        throw new LoyaltyCreditError('INVALID_INPUT', 'creditId must be a valid identifier');
      }
      if (this.grants.has(creditId)) {
        throw new LoyaltyCreditError('CREDIT_EXISTS', `credit ${creditId} already exists`);
      }
      grant = {
        creditId,
        tenantId: input.tenantId,
        customerId: input.customerId,
        originalAmountMinor: amountMinor,
        remainingAmountMinor: amountMinor,
        currency,
        campaignId: 'operator_override',
        status: 'active',
        issuedAt: now,
        expiresAt: input.newExpiresAt ?? null,
        overrideId,
      };
      this.grants.set(creditId, grant);
      deltaMinor = amountMinor;
    } else if (input.action === 'clawback') {
      if (!input.creditId) {
        throw new LoyaltyCreditError('INVALID_INPUT', 'clawback override requires creditId');
      }
      const existing = this.grants.get(input.creditId);
      if (!existing || existing.tenantId !== input.tenantId || existing.customerId !== input.customerId) {
        throw new LoyaltyCreditError('CREDIT_NOT_FOUND', `credit ${input.creditId} not found`);
      }
      const amountMinor = input.amountMinor ?? existing.remainingAmountMinor;
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > existing.remainingAmountMinor) {
        throw new LoyaltyCreditError(
          'INVALID_INPUT',
          `clawback amount must be in 1..${existing.remainingAmountMinor}`,
        );
      }
      existing.remainingAmountMinor -= amountMinor;
      if (existing.remainingAmountMinor === 0) {
        existing.status = 'voided';
      }
      existing.overrideId = overrideId;
      grant = existing;
      deltaMinor = -amountMinor;
    } else if (input.action === 'extend_expiry') {
      if (!input.creditId || input.newExpiresAt === undefined) {
        throw new LoyaltyCreditError('INVALID_INPUT', 'extend_expiry override requires creditId and newExpiresAt');
      }
      if (!Number.isSafeInteger(input.newExpiresAt) || input.newExpiresAt <= now) {
        throw new LoyaltyCreditError('INVALID_INPUT', 'newExpiresAt must be in the future');
      }
      const existing = this.grants.get(input.creditId);
      if (!existing || existing.tenantId !== input.tenantId || existing.customerId !== input.customerId) {
        throw new LoyaltyCreditError('CREDIT_NOT_FOUND', `credit ${input.creditId} not found`);
      }
      existing.expiresAt = input.newExpiresAt;
      existing.overrideId = overrideId;
      grant = existing;
      deltaMinor = 0;
    } else {
      throw new LoyaltyCreditError('INVALID_INPUT', `unsupported override action "${String(input.action)}"`);
    }

    const prevHash = this.auditTrail[this.auditTrail.length - 1]?.entryHash ?? GENESIS_HASH;
    const unsigned: Omit<OperatorOverrideAuditEntry, 'entryHash'> = {
      overrideId,
      tenantId: input.tenantId,
      customerId: input.customerId,
      action: input.action,
      creditId: grant.creditId,
      deltaMinor,
      currency,
      operatorId: input.operatorId,
      operatorRole: input.operatorRole as OperatorOverrideRole,
      reason,
      ticketRef: input.ticketRef,
      correlationId: input.correlationId ?? null,
      timestamp: now,
      prevHash,
    };
    const auditEntry: OperatorOverrideAuditEntry = {
      ...unsigned,
      entryHash: computeAuditHash(unsigned),
    };
    this.auditTrail.push(auditEntry);

    const balanceMinor = this.getActiveBalance(input.tenantId, input.customerId, currency);
    const result: OperatorOverrideResult = {
      override: { ...auditEntry },
      grant: { ...grant },
      balanceMinor,
      replayed: false,
    };
    this.overrideIdempotency.set(scopedKey, { digest, result });
    this.events.emit('loyalty_credit.override_applied', {
      tenantId: input.tenantId,
      customerId: input.customerId,
      overrideId,
      action: input.action,
      deltaMinor,
      operatorId: input.operatorId,
      ticketRef: input.ticketRef,
      correlationId: input.correlationId,
    });
    return {
      override: { ...auditEntry },
      grant: { ...grant },
      balanceMinor,
      replayed: false,
    };
  }
}

export function parseLoyaltyWebhookSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_LOYALTY_SECRET_LENGTH);
}

export function signLoyaltyWebhookPayload(
  secret: string,
  rawBody: string,
  timestampSeconds: number,
): string {
  const mac = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

function parseSignature(header: string | undefined): { timestamp: number; signatures: string[] } | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) timestamp = Number(v);
    if (k === 'v1' && HEX64.test(v)) signatures.push(v);
  }
  return timestamp !== null && signatures.length > 0 ? { timestamp, signatures } : null;
}

export interface LoyaltyWebhookResult {
  status: number;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export class LoyaltyCreditWebhookReceiver {
  private readonly secrets: readonly string[];
  readonly ledger: LoyaltyCreditLedger;
  private readonly nowSeconds: () => number;
  private readonly toleranceSeconds: number;
  private readonly processed = new Map<string, LoyaltyWebhookResult>();

  constructor(options: {
    secrets?: readonly string[];
    ledger?: LoyaltyCreditLedger;
    nowSeconds?: () => number;
    toleranceSeconds?: number;
  } = {}) {
    this.secrets = options.secrets ?? parseLoyaltyWebhookSecrets(process.env.LOYALTY_CREDIT_WEBHOOK_SECRETS);
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.ledger = options.ledger ?? new LoyaltyCreditLedger({ nowSeconds: this.nowSeconds });
    this.toleranceSeconds = options.toleranceSeconds ?? LOYALTY_SIGNATURE_TOLERANCE_SECONDS;
  }

  private verifySignature(rawBody: string, header: string | undefined): boolean {
    const parsed = parseSignature(header);
    if (!parsed) return false;
    if (Math.abs(this.nowSeconds() - parsed.timestamp) > this.toleranceSeconds) return false;
    for (const secret of this.secrets) {
      const expected = createHmac('sha256', secret)
        .update(`${parsed.timestamp}.${rawBody}`)
        .digest();
      for (const sig of parsed.signatures) {
        const actual = Buffer.from(sig, 'hex');
        if (actual.length === expected.length && timingSafeEqual(actual, expected)) return true;
      }
    }
    return false;
  }

  async handle(rawBody: string, signatureHeader: string | undefined): Promise<LoyaltyWebhookResult> {
    if (this.secrets.length === 0) {
      return { status: 503, body: { error: { code: 'WEBHOOK_UNCONFIGURED', message: 'webhook secret not configured' } } };
    }
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_LOYALTY_BODY_BYTES) {
      return { status: 413, body: { error: { code: 'REQUEST_TOO_LARGE', message: 'body exceeds 32 KiB limit' } } };
    }
    if (!this.verifySignature(rawBody, signatureHeader)) {
      this.ledger.events.emit('loyalty_credit.signature_rejected', {});
      return { status: 401, body: { error: { code: 'INVALID_SIGNATURE', message: 'invalid or expired signature' } } };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { error: { code: 'INVALID_JSON', message: 'invalid JSON payload' } } };
    }
    if (typeof parsed !== 'object' || parsed === null) {
      return { status: 422, body: { error: { code: 'INVALID_INPUT', message: 'payload must be an object' } } };
    }

    const { id, type, data } = parsed as Record<string, unknown>;
    if (typeof id !== 'string' || !SAFE_ID.test(id) || typeof type !== 'string' || typeof data !== 'object' || data === null) {
      return { status: 422, body: { error: { code: 'INVALID_INPUT', message: 'event requires id, type, and data' } } };
    }

    const cached = this.processed.get(id);
    if (cached) {
      this.ledger.events.emit('loyalty_credit.duplicate', { eventId: id, type });
      return { ...cached, duplicate: true };
    }

    const payload = data as Record<string, unknown>;
    try {
      let result: LoyaltyWebhookResult;
      if (type === 'loyalty.credit.issued') {
        const grant = this.ledger.issue({
          creditId: String(payload.creditId ?? ''),
          tenantId: String(payload.tenantId ?? ''),
          customerId: String(payload.customerId ?? ''),
          amountMinor: Number(payload.amountMinor),
          currency: String(payload.currency ?? ''),
          ...(typeof payload.campaignId === 'string' ? { campaignId: payload.campaignId } : {}),
          ...(payload.expiresAt !== undefined ? { expiresAt: Number(payload.expiresAt) } : {}),
        });
        result = { status: 200, body: { eventId: id, type, grant } };
      } else if (type === 'loyalty.credit.redeemed') {
        const redemption = this.ledger.redeem({
          tenantId: String(payload.tenantId ?? ''),
          customerId: String(payload.customerId ?? ''),
          amountMinor: Number(payload.amountMinor),
          currency: String(payload.currency ?? ''),
        });
        result = { status: 200, body: { eventId: id, type, ...redemption } };
      } else if (type === 'loyalty.credit.voided') {
        const grant = this.ledger.voidCredit(
          String(payload.tenantId ?? ''),
          String(payload.creditId ?? ''),
        );
        result = { status: 200, body: { eventId: id, type, grant } };
      } else {
        return { status: 400, body: { error: { code: 'INVALID_INPUT', message: `unknown event type "${type}"` } } };
      }

      this.processed.set(id, result);
      return result;
    } catch (error) {
      if (error instanceof LoyaltyCreditError) {
        const refusal: LoyaltyWebhookResult = {
          status: error.status,
          body: { error: { code: error.code, message: error.message, ...error.details } },
        };
        this.ledger.events.emit('loyalty_credit.refused', { eventId: id, type, code: error.code });
        return refusal;
      }
      throw error;
    }
  }
}
