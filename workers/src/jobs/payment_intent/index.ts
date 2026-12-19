import {
  DEFAULT_INTENT_DEBOUNCE_MS,
  type DebouncedIntentState,
  type PaymentIntentPayload,
} from '../../../packages/payment-types/payment_intent';

/**
 * Debounces payment intent worker dispatches under Suspense boundaries (#1795).
 */
export function createDebouncedPaymentIntentJob(
  dispatch: (payload: PaymentIntentPayload) => Promise<void>,
  delayMs: number = DEFAULT_INTENT_DEBOUNCE_MS,
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const state: DebouncedIntentState = {
    pendingCount: 0,
    flushedCount: 0,
    lastFlushedAt: null,
  };

  function schedule(payload: PaymentIntentPayload): Promise<void> {
    const key = payload.suspenseKey ?? payload.intentId;
    const existing = timers.get(key);
    if (existing) {
      clearTimeout(existing);
    } else {
      state.pendingCount += 1;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        timers.delete(key);
        state.pendingCount = Math.max(0, state.pendingCount - 1);
        try {
          await dispatch(payload);
          state.flushedCount += 1;
          state.lastFlushedAt = Date.now();
          resolve();
        } catch (err) {
          reject(err);
        }
      }, delayMs);
      timers.set(key, timer);
    });
  }

  return {
    schedule,
    getState: (): DebouncedIntentState => ({ ...state }),
  };
}
