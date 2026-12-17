export type GiftCardRedemptionErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_BALANCE'
  | 'INVALID_TIMESTAMP'
  | 'INACTIVE_CARD'
  | 'EXPIRED_CARD'
  | 'CURRENCY_MISMATCH'
  | 'EMPTY_BALANCE';

export interface GiftCardRedemptionRequest {
  cardId: string;
  amountMinor: number;
  currency: string;
}

export interface GiftCardRedemptionContext {
  currency: string;
  balanceMinor: number;
  active: boolean;
  expiresAt?: string | null;
}

export interface GiftCardRedemptionDecision {
  status: 'approved' | 'partial';
  currency: string;
  redeemedMinor: number;
  remainingBalanceMinor: number;
}

export interface GiftCardRedemptionFailure {
  code: GiftCardRedemptionErrorCode;
  message: string;
}

export type GiftCardRedemptionResult =
  | { ok: true; value: GiftCardRedemptionDecision }
  | { ok: false; error: GiftCardRedemptionFailure };