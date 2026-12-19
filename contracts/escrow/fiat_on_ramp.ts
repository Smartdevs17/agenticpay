/**
 * Resumable progress for a fiat on-ramp into escrow (#1761).
 *
 *   quote -> kyc -> payment -> escrow -> completed
 *
 * Progress is a small JSON snapshot changed only by `applyOnRampEvent`, so a
 * closed app can reload it and continue. Once a payment has been started the
 * quote cannot be replaced and the session cannot be cancelled, because money
 * may already be moving. Dependency free; holds no card or identity data.
 */

export const FIAT_ON_RAMP_STEPS = ['quote', 'kyc', 'payment', 'escrow', 'completed'] as const;
export type OnRampStep = (typeof FIAT_ON_RAMP_STEPS)[number] | 'cancelled';

export interface OnRampQuote {
  quoteId: string;
  /** Integer amount of the asset's smallest unit, as a decimal string. */
  assetAmount: string;
  expiresAt: number;
}

export interface OnRampRequest {
  sessionId: string;
  userId: string;
  escrowId: string;
  fiatCurrency: string;
  fiatAmountMinor: number;
  asset: string;
}

export interface OnRampProgress extends OnRampRequest {
  version: 1;
  step: OnRampStep;
  quote?: OnRampQuote;
  kycReference?: string;
  paymentStarted?: boolean;
  paymentReference?: string;
  escrowTxHash?: string;
  updatedAt: number;
}

export type OnRampEvent =
  | { type: 'quoted'; quote: OnRampQuote }
  | { type: 'quote_expired' }
  | { type: 'kyc_approved'; kycReference: string }
  | { type: 'payment_started' }
  | { type: 'payment_declined' }
  | { type: 'payment_confirmed'; paymentReference: string }
  | { type: 'escrow_funded'; escrowTxHash: string }
  | { type: 'cancelled' };

export type OnRampErrorCode = 'INVALID_REQUEST' | 'ILLEGAL_TRANSITION' | 'QUOTE_EXPIRED' | 'CORRUPT_PROGRESS';

export class OnRampError extends Error {
  readonly code: OnRampErrorCode;

  constructor(code: OnRampErrorCode, message: string) {
    super(message);
    this.name = 'OnRampError';
    this.code = code;
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UNITS = /^[1-9][0-9]{0,38}$/;

const isId = (value: unknown): boolean => typeof value === 'string' && ID.test(value);

function isQuote(value: unknown): value is OnRampQuote {
  const quote = value as OnRampQuote | undefined;
  return (
    !!quote && isId(quote.quoteId) && UNITS.test(String(quote.assetAmount)) && Number.isSafeInteger(quote.expiresAt)
  );
}

function isRequest(value: OnRampRequest): boolean {
  return (
    isId(value.sessionId) &&
    isId(value.userId) &&
    isId(value.escrowId) &&
    /^[A-Z]{3}$/.test(value.fiatCurrency) &&
    /^[A-Z0-9]{2,12}$/.test(value.asset) &&
    Number.isSafeInteger(value.fiatAmountMinor) &&
    value.fiatAmountMinor > 0
  );
}

export function createOnRampProgress(request: OnRampRequest, now: number): OnRampProgress {
  if (!isRequest(request)) throw new OnRampError('INVALID_REQUEST', 'invalid on-ramp request');
  const { sessionId, userId, escrowId, fiatCurrency, fiatAmountMinor, asset } = request;
  return {
    version: 1,
    step: 'quote',
    sessionId,
    userId,
    escrowId,
    fiatCurrency,
    fiatAmountMinor,
    asset,
    updatedAt: now,
  };
}

export function canCancelOnRamp(progress: OnRampProgress): boolean {
  return !progress.paymentStarted && ['quote', 'kyc', 'payment'].includes(progress.step);
}

export function applyOnRampEvent(progress: OnRampProgress, event: OnRampEvent, now: number): OnRampProgress {
  const refuse = (): never => {
    throw new OnRampError('ILLEGAL_TRANSITION', `${event.type} is not allowed at step ${progress.step}`);
  };
  const at = (step: OnRampStep) => progress.step === step || refuse();
  const next = (change: Partial<OnRampProgress>): OnRampProgress => ({ ...progress, ...change, updatedAt: now });
  const liveQuote = () => {
    if (now >= (progress.quote?.expiresAt ?? 0)) throw new OnRampError('QUOTE_EXPIRED', 'quote has expired');
  };

  switch (event.type) {
    case 'quoted':
      at('quote');
      if (!isQuote(event.quote) || event.quote.expiresAt <= now) {
        throw new OnRampError('INVALID_REQUEST', 'invalid quote');
      }
      return next({ step: progress.kycReference ? 'payment' : 'kyc', quote: { ...event.quote } });
    case 'quote_expired':
      if (!['kyc', 'payment'].includes(progress.step) || progress.paymentStarted) refuse();
      return next({ step: 'quote', quote: undefined });
    case 'kyc_approved':
      at('kyc');
      if (!isId(event.kycReference)) throw new OnRampError('INVALID_REQUEST', 'invalid KYC reference');
      return next({ step: 'payment', kycReference: event.kycReference });
    case 'payment_started':
      at('payment');
      if (!progress.paymentStarted) liveQuote();
      return next({ paymentStarted: true });
    case 'payment_declined':
      at('payment');
      return next({ paymentStarted: false });
    case 'payment_confirmed':
      at('payment');
      if (!progress.paymentStarted) refuse();
      if (!isId(event.paymentReference)) throw new OnRampError('INVALID_REQUEST', 'invalid payment reference');
      return next({ step: 'escrow', paymentReference: event.paymentReference });
    case 'escrow_funded':
      at('escrow');
      if (!isId(event.escrowTxHash)) throw new OnRampError('INVALID_REQUEST', 'invalid transaction hash');
      return next({ step: 'completed', escrowTxHash: event.escrowTxHash });
    case 'cancelled':
      if (!canCancelOnRamp(progress)) refuse();
      return next({ step: 'cancelled' });
    default:
      return refuse();
  }
}

/**
 * Load a stored snapshot. A snapshot that does not hang together is refused
 * rather than restarted, which could charge the user twice.
 */
export function parseOnRampProgress(json: string): OnRampProgress {
  const corrupt = (): never => {
    throw new OnRampError('CORRUPT_PROGRESS', 'stored on-ramp progress is invalid');
  };
  let value: OnRampProgress;
  try {
    value = JSON.parse(json) as OnRampProgress;
  } catch {
    return corrupt();
  }
  if (!value || value.version !== 1 || !isRequest(value) || !Number.isSafeInteger(value.updatedAt)) corrupt();
  const rank = (FIAT_ON_RAMP_STEPS as readonly string[]).indexOf(value.step);
  if (rank < 0 && value.step !== 'cancelled') corrupt();
  if (rank >= 1 && !isQuote(value.quote)) corrupt();
  if (rank >= 2 && !isId(value.kycReference)) corrupt();
  if (rank >= 3 && !isId(value.paymentReference)) corrupt();
  if (rank >= 4 && !isId(value.escrowTxHash)) corrupt();
  return value;
}
