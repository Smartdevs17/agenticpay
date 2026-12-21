/**
 * FX conversion quotes and idempotent conversion requests (#1762).
 *
 * An agent quotes a conversion (base currency, quote currency, rate, expiry),
 * then asks for the conversion to be delivered. Amounts are integer minor
 * units and rates are decimal strings, so no value ever touches a float and
 * large amounts keep exact precision.
 *
 * The idempotency key is derived from the immutable parts of the request
 * (tenant, agent, quote, source amount, destination account). A retry of the
 * same request therefore reuses the same key, and the backend processes it
 * once. Changing any of those inputs yields a different request and a new key.
 */

export const FX_CONVERSION_VERSION = 1 as const;
export const MAX_FX_QUOTE_LIFETIME_SECONDS = 300;
export const MIN_FX_QUOTE_LIFETIME_SECONDS = 5;

const CURRENCY = /^[A-Z]{3}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RATE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,12})?$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;
const QUOTE_KEYS = new Set(['quoteId', 'baseCurrency', 'quoteCurrency', 'rate', 'expiresAt']);

export type FxConversionErrorCode =
  | 'INVALID_QUOTE'
  | 'INVALID_AMOUNT'
  | 'INVALID_RATE'
  | 'CURRENCY_MISMATCH'
  | 'QUOTE_EXPIRED'
  | 'INVALID_REQUEST';

export class FxConversionError extends Error {
  readonly code: FxConversionErrorCode;

  constructor(code: FxConversionErrorCode, message: string) {
    super(message);
    this.name = 'FxConversionError';
    this.code = code;
  }
}

function fail(code: FxConversionErrorCode, message: string): never {
  throw new FxConversionError(code, message);
}

export interface FxQuote {
  quoteId: string;
  baseCurrency: string;
  quoteCurrency: string;
  /** Decimal string such as "1.0842". Never a float. */
  rate: string;
  /** Unix seconds after which the quote is no longer usable. */
  expiresAt: number;
}

export interface ParsedFxRate {
  numerator: bigint;
  denominator: bigint;
}

/** Parse a decimal rate string into an exact fraction. */
export function parseFxRate(rate: unknown): ParsedFxRate {
  if (typeof rate !== 'string' || !RATE.test(rate)) {
    fail('INVALID_RATE', 'rate must be a positive decimal string with at most 12 fraction digits');
  }
  const [whole, fraction = ''] = rate.split('.');
  const numerator = BigInt(`${whole}${fraction}`);
  if (numerator <= 0n) fail('INVALID_RATE', 'rate must be greater than zero');
  return { numerator, denominator: 10n ** BigInt(fraction.length) };
}

export function parseFxAmount(amountMinor: bigint | string, field = 'amountMinor'): bigint {
  if (typeof amountMinor === 'bigint') {
    if (amountMinor < 0n) fail('INVALID_AMOUNT', `${field} must not be negative`);
    return amountMinor;
  }
  if (typeof amountMinor !== 'string' || !AMOUNT.test(amountMinor)) {
    fail('INVALID_AMOUNT', `${field} must be a non-negative integer string in minor units`);
  }
  return BigInt(amountMinor);
}

/**
 * Convert an amount in minor units with round-half-up on the exact fraction.
 * The result is deterministic across Node, workers and browsers.
 */
export function convertFxAmount(amountMinor: bigint | string, rate: string): bigint {
  const amount = parseFxAmount(amountMinor);
  const { numerator, denominator } = parseFxRate(rate);
  const product = amount * numerator;
  const quotient = product / denominator;
  const remainder = product % denominator;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a quote and, when `nowSeconds` is given, reject expired quotes. */
export function parseFxQuote(input: unknown, nowSeconds?: number): FxQuote {
  if (!isRecord(input)) fail('INVALID_QUOTE', 'quote must be an object');
  for (const key of Object.keys(input)) {
    if (!QUOTE_KEYS.has(key)) fail('INVALID_QUOTE', `quote has unknown field: ${key.slice(0, 32)}`);
  }
  const { quoteId, baseCurrency, quoteCurrency, rate, expiresAt } = input;
  if (typeof quoteId !== 'string' || !ID.test(quoteId)) fail('INVALID_QUOTE', 'quoteId is invalid');
  if (typeof baseCurrency !== 'string' || !CURRENCY.test(baseCurrency)) fail('INVALID_QUOTE', 'baseCurrency must be a 3-letter uppercase code');
  if (typeof quoteCurrency !== 'string' || !CURRENCY.test(quoteCurrency)) fail('INVALID_QUOTE', 'quoteCurrency must be a 3-letter uppercase code');
  if (baseCurrency === quoteCurrency) fail('INVALID_QUOTE', 'baseCurrency and quoteCurrency must differ');
  if (typeof rate !== 'string') fail('INVALID_QUOTE', 'rate must be a decimal string');
  parseFxRate(rate);
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    fail('INVALID_QUOTE', 'expiresAt must be a positive unix timestamp in seconds');
  }
  if (nowSeconds !== undefined) {
    if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) fail('INVALID_QUOTE', 'nowSeconds must be a unix timestamp');
    if (expiresAt <= nowSeconds) fail('QUOTE_EXPIRED', `quote ${quoteId} expired at ${expiresAt}`);
  }
  return { quoteId, baseCurrency, quoteCurrency, rate, expiresAt };
}

export interface FxIdempotencyInput {
  tenantId: string;
  agentId: string;
  quoteId: string;
  sourceAmountMinor: bigint | string;
  destinationAccountId: string;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Deterministic idempotency key for one conversion attempt. Retries of the
 * same inputs derive the same key; any change derives a new one.
 */
export async function deriveFxIdempotencyKey(input: FxIdempotencyInput): Promise<string> {
  if (!isRecord(input)) fail('INVALID_REQUEST', 'idempotency input must be an object');
  for (const field of ['tenantId', 'agentId', 'quoteId', 'destinationAccountId'] as const) {
    const value = input[field];
    if (typeof value !== 'string' || !ID.test(value)) fail('INVALID_REQUEST', `${field} is invalid`);
  }
  const sourceAmount = parseFxAmount(input.sourceAmountMinor, 'sourceAmountMinor').toString();
  const canonical = JSON.stringify({
    v: FX_CONVERSION_VERSION,
    tenantId: input.tenantId,
    agentId: input.agentId,
    quoteId: input.quoteId,
    sourceAmountMinor: sourceAmount,
    destinationAccountId: input.destinationAccountId,
  });
  return `fx_${await sha256Hex(canonical)}`;
}

export interface FxConversionRequest {
  version: typeof FX_CONVERSION_VERSION;
  conversionId: string;
  idempotencyKey: string;
  tenantId: string;
  agentId: string;
  quoteId: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: string;
  sourceAmountMinor: string;
  destinationAmountMinor: string;
  destinationAccountId: string;
  createdAt: number;
}

export interface CreateFxConversionRequestInput {
  conversionId: string;
  tenantId: string;
  agentId: string;
  quote: unknown;
  sourceAmountMinor: bigint | string;
  destinationAccountId: string;
  /** Unix seconds; the quote must not be expired at this time. */
  nowSeconds: number;
}

/** Build a conversion request that can be retried safely with the same key. */
export async function createFxConversionRequest(input: CreateFxConversionRequestInput): Promise<FxConversionRequest> {
  if (!isRecord(input)) fail('INVALID_REQUEST', 'conversion input must be an object');
  if (typeof input.conversionId !== 'string' || !ID.test(input.conversionId)) {
    fail('INVALID_REQUEST', 'conversionId is invalid');
  }
  const quote = parseFxQuote(input.quote, input.nowSeconds);
  const sourceAmountMinor = parseFxAmount(input.sourceAmountMinor, 'sourceAmountMinor');
  const destinationAmountMinor = convertFxAmount(sourceAmountMinor, quote.rate);
  const idempotencyKey = await deriveFxIdempotencyKey({
    tenantId: input.tenantId,
    agentId: input.agentId,
    quoteId: quote.quoteId,
    sourceAmountMinor,
    destinationAccountId: input.destinationAccountId,
  });
  return {
    version: FX_CONVERSION_VERSION,
    conversionId: input.conversionId,
    idempotencyKey,
    tenantId: input.tenantId,
    agentId: input.agentId,
    quoteId: quote.quoteId,
    baseCurrency: quote.baseCurrency,
    quoteCurrency: quote.quoteCurrency,
    rate: quote.rate,
    sourceAmountMinor: sourceAmountMinor.toString(),
    destinationAmountMinor: destinationAmountMinor.toString(),
    destinationAccountId: input.destinationAccountId,
    createdAt: input.nowSeconds,
  };
}
