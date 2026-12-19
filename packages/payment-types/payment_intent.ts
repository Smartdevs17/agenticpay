/**
 * Payment intent types and debounce configuration for Suspense boundaries (#1795).
 */

export interface PaymentIntentPayload {
  intentId: string;
  amountCents: number;
  currency: string;
  suspenseKey?: string;
}

export interface DebouncedIntentState {
  pendingCount: number;
  flushedCount: number;
  lastFlushedAt: number | null;
}

export const DEFAULT_INTENT_DEBOUNCE_MS = 150;
