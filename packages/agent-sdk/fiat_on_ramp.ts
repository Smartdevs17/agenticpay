/**
 * Fiat on-ramp policy engine with per-tenant controls (#1728).
 *
 * Tenants must opt in with an explicit `TenantOnRampPolicy`; unconfigured or
 * disabled tenants fail closed (`403`). Every quote and order enforces currency,
 * asset, payment-method, country allow/deny, KYC tier, single-order cap, and
 * rolling 24-hour tenant volume limits, while emitting structured JSON
 * `fiat_on_ramp.*` observability events.
 */
import { createHash, randomUUID } from 'node:crypto';

export type OnRampPaymentMethod = 'card' | 'bank_transfer' | 'apple_pay' | 'sepa';
export type OnRampKycTier = 'none' | 'basic' | 'full';
export type OnRampCryptoAsset = 'USDC' | 'EURC' | 'XLM';

const KYC_RANK: Record<OnRampKycTier, number> = {
  none: 0,
  basic: 1,
  full: 2,
};

export interface TenantOnRampPolicy {
  tenantId: string;
  enabled: boolean;
  allowedFiatCurrencies: readonly string[];
  allowedCryptoAssets: readonly OnRampCryptoAsset[];
  allowedPaymentMethods: readonly OnRampPaymentMethod[];
  allowedCountries: readonly string[];
  blockedCountries?: readonly string[];
  minAmountMinor: number;
  maxSingleOrderMinor: number;
  dailyLimitMinor: number;
  requireKycTier: OnRampKycTier;
  /** Platform fee in basis points (0..1000). */
  feeBps: number;
  quoteTtlSeconds?: number;
}

export interface OnRampQuoteRequest {
  tenantId: string;
  customerId: string;
  country: string;
  fiatCurrency: string;
  cryptoAsset: OnRampCryptoAsset;
  paymentMethod: OnRampPaymentMethod;
  amountMinor: number;
  customerKycTier: OnRampKycTier;
  /** Exchange rate expressed in minor crypto units per 100 minor fiat units (default 100 = 1:1). */
  rateNumerator?: number;
  correlationId?: string;
}

export interface OnRampQuote {
  quoteId: string;
  tenantId: string;
  customerId: string;
  country: string;
  fiatCurrency: string;
  cryptoAsset: OnRampCryptoAsset;
  paymentMethod: OnRampPaymentMethod;
  grossFiatMinor: number;
  feeMinor: number;
  netFiatMinor: number;
  estimatedCryptoMinor: number;
  createdAt: number;
  expiresAt: number;
}

export interface OnRampOrder {
  orderId: string;
  quoteId: string;
  tenantId: string;
  customerId: string;
  fiatCurrency: string;
  cryptoAsset: OnRampCryptoAsset;
  grossFiatMinor: number;
  feeMinor: number;
  estimatedCryptoMinor: number;
  status: 'committed';
  committedAt: number;
  replayed: boolean;
}

export type FiatOnRampErrorCode =
  | 'INVALID_POLICY'
  | 'INVALID_REQUEST'
  | 'TENANT_POLICY_MISSING'
  | 'ON_RAMP_DISABLED'
  | 'COUNTRY_NOT_ALLOWED'
  | 'CURRENCY_NOT_ALLOWED'
  | 'ASSET_NOT_ALLOWED'
  | 'PAYMENT_METHOD_NOT_ALLOWED'
  | 'KYC_TIER_INSUFFICIENT'
  | 'AMOUNT_OUT_OF_BOUNDS'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'QUOTE_NOT_FOUND'
  | 'QUOTE_EXPIRED'
  | 'IDEMPOTENCY_CONFLICT';

export const FIAT_ON_RAMP_HTTP_STATUS: Record<FiatOnRampErrorCode, number> = {
  INVALID_POLICY: 422,
  INVALID_REQUEST: 422,
  TENANT_POLICY_MISSING: 403,
  ON_RAMP_DISABLED: 403,
  COUNTRY_NOT_ALLOWED: 403,
  CURRENCY_NOT_ALLOWED: 422,
  ASSET_NOT_ALLOWED: 422,
  PAYMENT_METHOD_NOT_ALLOWED: 422,
  KYC_TIER_INSUFFICIENT: 403,
  AMOUNT_OUT_OF_BOUNDS: 422,
  DAILY_LIMIT_EXCEEDED: 429,
  QUOTE_NOT_FOUND: 404,
  QUOTE_EXPIRED: 410,
  IDEMPOTENCY_CONFLICT: 409,
};

export class FiatOnRampError extends Error {
  readonly code: FiatOnRampErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: FiatOnRampErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FiatOnRampError';
    this.code = code;
    this.status = FIAT_ON_RAMP_HTTP_STATUS[code];
    this.details = details;
  }
}

export interface FiatOnRampEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createFiatOnRampEvents(
  write: (line: string) => void = (line) => console.info(line),
): FiatOnRampEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'fiat-on-ramp', event, ...fields }));
      } catch {
        // Telemetry errors must never disrupt on-ramp flows.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COUNTRY = /^[A-Z]{2}$/;
const CURRENCY = /^[A-Z]{3,6}$/;
const GLOBAL_BLOCKED_COUNTRIES = new Set(['CU', 'IR', 'KP', 'SY']);
const DAY_SECONDS = 86_400;

export function validateTenantOnRampPolicy(policy: TenantOnRampPolicy): TenantOnRampPolicy {
  if (!SAFE_ID.test(policy.tenantId)) {
    throw new FiatOnRampError('INVALID_POLICY', 'tenantId must be a valid identifier');
  }
  if (!Number.isSafeInteger(policy.minAmountMinor) || policy.minAmountMinor < 1) {
    throw new FiatOnRampError('INVALID_POLICY', 'minAmountMinor must be >= 1');
  }
  if (!Number.isSafeInteger(policy.maxSingleOrderMinor) || policy.maxSingleOrderMinor < policy.minAmountMinor) {
    throw new FiatOnRampError('INVALID_POLICY', 'maxSingleOrderMinor must be >= minAmountMinor');
  }
  if (!Number.isSafeInteger(policy.dailyLimitMinor) || policy.dailyLimitMinor < policy.maxSingleOrderMinor) {
    throw new FiatOnRampError('INVALID_POLICY', 'dailyLimitMinor must be >= maxSingleOrderMinor');
  }
  if (!Number.isSafeInteger(policy.feeBps) || policy.feeBps < 0 || policy.feeBps > 1000) {
    throw new FiatOnRampError('INVALID_POLICY', 'feeBps must be between 0 and 1000');
  }
  const currencies = policy.allowedFiatCurrencies.map((c) => c.trim().toUpperCase());
  if (currencies.length === 0 || currencies.some((c) => !CURRENCY.test(c))) {
    throw new FiatOnRampError('INVALID_POLICY', 'allowedFiatCurrencies must contain valid currency codes');
  }
  const countries = policy.allowedCountries.map((c) => c.trim().toUpperCase());
  if (countries.length === 0 || countries.some((c) => !COUNTRY.test(c))) {
    throw new FiatOnRampError('INVALID_POLICY', 'allowedCountries must contain valid ISO-2 country codes');
  }
  const blocked = (policy.blockedCountries ?? []).map((c) => c.trim().toUpperCase());
  return {
    ...policy,
    allowedFiatCurrencies: [...new Set(currencies)],
    allowedCryptoAssets: [...new Set(policy.allowedCryptoAssets)],
    allowedPaymentMethods: [...new Set(policy.allowedPaymentMethods)],
    allowedCountries: [...new Set(countries)],
    blockedCountries: [...new Set(blocked)],
    quoteTtlSeconds: Math.max(30, policy.quoteTtlSeconds ?? 300),
  };
}

export class FiatOnRampPolicyEngine {
  private readonly policies = new Map<string, TenantOnRampPolicy>();
  private readonly quotes = new Map<string, OnRampQuote>();
  private readonly ordersByKey = new Map<string, { digest: string; order: OnRampOrder }>();
  private readonly volumeLog = new Map<string, Array<{ timestamp: number; amountMinor: number }>>();
  private readonly nowSeconds: () => number;
  readonly events: FiatOnRampEvents;

  constructor(options: { nowSeconds?: () => number; events?: FiatOnRampEvents } = {}) {
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.events = options.events ?? createFiatOnRampEvents(() => {});
  }

  setTenantPolicy(policy: TenantOnRampPolicy): TenantOnRampPolicy {
    const validated = validateTenantOnRampPolicy(policy);
    this.policies.set(validated.tenantId, validated);
    this.events.emit('fiat_on_ramp.policy_updated', {
      tenantId: validated.tenantId,
      enabled: validated.enabled,
      dailyLimitMinor: validated.dailyLimitMinor,
    });
    return { ...validated };
  }

  getTenantPolicy(tenantId: string): TenantOnRampPolicy | null {
    const policy = this.policies.get(tenantId);
    return policy ? { ...policy } : null;
  }

  getDailyVolumeUsed(tenantId: string): number {
    const cutoff = this.nowSeconds() - DAY_SECONDS;
    const entries = (this.volumeLog.get(tenantId) ?? []).filter((e) => e.timestamp > cutoff);
    this.volumeLog.set(tenantId, entries);
    return entries.reduce((sum, e) => sum + e.amountMinor, 0);
  }

  createQuote(request: OnRampQuoteRequest): OnRampQuote {
    if (!SAFE_ID.test(request.tenantId) || !SAFE_ID.test(request.customerId)) {
      throw new FiatOnRampError('INVALID_REQUEST', 'tenantId and customerId must be valid identifiers');
    }
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
      throw new FiatOnRampError('INVALID_REQUEST', 'amountMinor must be a positive safe integer');
    }

    const policy = this.policies.get(request.tenantId);
    if (!policy) {
      this.events.emit('fiat_on_ramp.quote_denied', { tenantId: request.tenantId, reason: 'policy_missing' });
      throw new FiatOnRampError('TENANT_POLICY_MISSING', `no fiat on-ramp policy configured for ${request.tenantId}`);
    }
    if (!policy.enabled) {
      this.events.emit('fiat_on_ramp.quote_denied', { tenantId: request.tenantId, reason: 'disabled' });
      throw new FiatOnRampError('ON_RAMP_DISABLED', `fiat on-ramp is disabled for tenant ${request.tenantId}`);
    }

    const country = request.country.trim().toUpperCase();
    if (
      GLOBAL_BLOCKED_COUNTRIES.has(country) ||
      (policy.blockedCountries ?? []).includes(country) ||
      !policy.allowedCountries.includes(country)
    ) {
      this.events.emit('fiat_on_ramp.quote_denied', { tenantId: request.tenantId, country, reason: 'country_denied' });
      throw new FiatOnRampError('COUNTRY_NOT_ALLOWED', `country ${country} is not permitted for tenant ${request.tenantId}`);
    }

    const currency = request.fiatCurrency.trim().toUpperCase();
    if (!policy.allowedFiatCurrencies.includes(currency)) {
      throw new FiatOnRampError('CURRENCY_NOT_ALLOWED', `currency ${currency} is not permitted for tenant ${request.tenantId}`);
    }
    if (!policy.allowedCryptoAssets.includes(request.cryptoAsset)) {
      throw new FiatOnRampError('ASSET_NOT_ALLOWED', `asset ${request.cryptoAsset} is not permitted for tenant ${request.tenantId}`);
    }
    if (!policy.allowedPaymentMethods.includes(request.paymentMethod)) {
      throw new FiatOnRampError('PAYMENT_METHOD_NOT_ALLOWED', `method ${request.paymentMethod} is not permitted`);
    }
    if (KYC_RANK[request.customerKycTier] < KYC_RANK[policy.requireKycTier]) {
      this.events.emit('fiat_on_ramp.quote_denied', { tenantId: request.tenantId, reason: 'kyc_insufficient' });
      throw new FiatOnRampError(
        'KYC_TIER_INSUFFICIENT',
        `tenant ${request.tenantId} requires KYC tier "${policy.requireKycTier}"`,
        { required: policy.requireKycTier, actual: request.customerKycTier },
      );
    }

    if (request.amountMinor < policy.minAmountMinor || request.amountMinor > policy.maxSingleOrderMinor) {
      throw new FiatOnRampError(
        'AMOUNT_OUT_OF_BOUNDS',
        `amount must be between ${policy.minAmountMinor} and ${policy.maxSingleOrderMinor}`,
        { min: policy.minAmountMinor, max: policy.maxSingleOrderMinor },
      );
    }

    const usedToday = this.getDailyVolumeUsed(request.tenantId);
    if (usedToday + request.amountMinor > policy.dailyLimitMinor) {
      this.events.emit('fiat_on_ramp.quote_denied', { tenantId: request.tenantId, reason: 'daily_limit' });
      throw new FiatOnRampError(
        'DAILY_LIMIT_EXCEEDED',
        `order exceeds tenant daily limit of ${policy.dailyLimitMinor}`,
        { usedToday, limit: policy.dailyLimitMinor },
      );
    }

    const now = this.nowSeconds();
    const feeMinor = Math.ceil((request.amountMinor * policy.feeBps) / 10_000);
    const netFiatMinor = request.amountMinor - feeMinor;
    const rateNumerator = request.rateNumerator ?? 100;
    const estimatedCryptoMinor = Math.floor((netFiatMinor * rateNumerator) / 100);

    const quote: OnRampQuote = {
      quoteId: `qt_${randomUUID()}`,
      tenantId: request.tenantId,
      customerId: request.customerId,
      country,
      fiatCurrency: currency,
      cryptoAsset: request.cryptoAsset,
      paymentMethod: request.paymentMethod,
      grossFiatMinor: request.amountMinor,
      feeMinor,
      netFiatMinor,
      estimatedCryptoMinor,
      createdAt: now,
      expiresAt: now + (policy.quoteTtlSeconds ?? 300),
    };
    this.quotes.set(quote.quoteId, quote);
    this.events.emit('fiat_on_ramp.quote_created', {
      tenantId: quote.tenantId,
      quoteId: quote.quoteId,
      fiatCurrency: quote.fiatCurrency,
      cryptoAsset: quote.cryptoAsset,
      grossFiatMinor: quote.grossFiatMinor,
      correlationId: request.correlationId,
    });
    return { ...quote };
  }

  commitOrder(tenantId: string, quoteId: string, idempotencyKey: string, correlationId?: string): OnRampOrder {
    if (!SAFE_ID.test(tenantId) || !SAFE_ID.test(quoteId) || !SAFE_ID.test(idempotencyKey)) {
      throw new FiatOnRampError('INVALID_REQUEST', 'tenantId, quoteId, and idempotencyKey must be valid identifiers');
    }

    const scopedKey = `${tenantId}:${idempotencyKey}`;
    const digest = createHash('sha256').update(`${tenantId}:${quoteId}`).digest('hex');
    const cached = this.ordersByKey.get(scopedKey);
    if (cached) {
      if (cached.digest !== digest) {
        throw new FiatOnRampError('IDEMPOTENCY_CONFLICT', 'idempotencyKey already used for a different quote');
      }
      this.events.emit('fiat_on_ramp.order_replayed', { tenantId, orderId: cached.order.orderId, correlationId });
      return { ...cached.order, replayed: true };
    }

    const quote = this.quotes.get(quoteId);
    if (!quote || quote.tenantId !== tenantId) {
      throw new FiatOnRampError('QUOTE_NOT_FOUND', `quote ${quoteId} not found for tenant ${tenantId}`);
    }

    const now = this.nowSeconds();
    if (now > quote.expiresAt) {
      throw new FiatOnRampError('QUOTE_EXPIRED', `quote ${quoteId} expired at ${quote.expiresAt}`);
    }

    const policy = this.policies.get(tenantId);
    if (!policy || !policy.enabled) {
      throw new FiatOnRampError('ON_RAMP_DISABLED', `fiat on-ramp is no longer enabled for tenant ${tenantId}`);
    }

    const usedToday = this.getDailyVolumeUsed(tenantId);
    if (usedToday + quote.grossFiatMinor > policy.dailyLimitMinor) {
      throw new FiatOnRampError('DAILY_LIMIT_EXCEEDED', `committing order exceeds daily limit ${policy.dailyLimitMinor}`);
    }

    const entries = this.volumeLog.get(tenantId) ?? [];
    entries.push({ timestamp: now, amountMinor: quote.grossFiatMinor });
    this.volumeLog.set(tenantId, entries);

    const order: OnRampOrder = {
      orderId: `ord_${randomUUID()}`,
      quoteId: quote.quoteId,
      tenantId: quote.tenantId,
      customerId: quote.customerId,
      fiatCurrency: quote.fiatCurrency,
      cryptoAsset: quote.cryptoAsset,
      grossFiatMinor: quote.grossFiatMinor,
      feeMinor: quote.feeMinor,
      estimatedCryptoMinor: quote.estimatedCryptoMinor,
      status: 'committed',
      committedAt: now,
      replayed: false,
    };
    this.ordersByKey.set(scopedKey, { digest, order });
    this.events.emit('fiat_on_ramp.order_committed', {
      tenantId: order.tenantId,
      orderId: order.orderId,
      quoteId: order.quoteId,
      grossFiatMinor: order.grossFiatMinor,
      correlationId,
    });
    return { ...order };
  }
}
