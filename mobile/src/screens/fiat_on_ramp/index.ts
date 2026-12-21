/**
 * Fiat on-ramp screen with resumable progress (#1761).
 *
 * Progress is saved after every move, so reopening the screen continues where
 * the user left off. The transitions live in
 * `contracts/escrow/fiat_on_ramp.ts`.
 */
import {
  FIAT_ON_RAMP_STEPS,
  OnRampError,
  applyOnRampEvent,
  canCancelOnRamp,
  createOnRampProgress,
  parseOnRampProgress,
  type OnRampEvent,
  type OnRampProgress,
  type OnRampQuote,
  type OnRampRequest,
  type OnRampStep,
} from '../../../../contracts/escrow/fiat_on_ramp';

/** Compatible with React Native AsyncStorage. */
export interface OnRampStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/**
 * Provider and chain calls. `collectPayment` and `fundEscrow` must be
 * idempotent on `idempotencyKey`: they are repeated after a crash or timeout.
 */
export interface OnRampGateway {
  quote(progress: OnRampProgress): Promise<OnRampQuote>;
  checkKyc(progress: OnRampProgress): Promise<{ status: 'approved'; kycReference: string } | { status: 'pending' }>;
  collectPayment(
    progress: OnRampProgress,
    idempotencyKey: string,
  ): Promise<{ status: 'confirmed'; paymentReference: string } | { status: 'pending' } | { status: 'declined' }>;
  fundEscrow(progress: OnRampProgress, idempotencyKey: string): Promise<{ escrowTxHash: string }>;
}

export interface OnRampScreenEvent {
  name: 'fiat_on_ramp.started' | 'fiat_on_ramp.resumed' | 'fiat_on_ramp.step' | 'fiat_on_ramp.failed';
  sessionId: string;
  step: OnRampStep;
  reason?: string;
}

export interface OnRampScreenOptions {
  storage: OnRampStorage;
  gateway: OnRampGateway;
  onEvent?: (event: OnRampScreenEvent) => void;
  now?: () => number;
}

export interface OnRampScreenModel {
  heading: string;
  stepNumber: number;
  totalSteps: number;
  actionLabel?: string;
  canCancel: boolean;
}

const COPY: Record<OnRampStep, { heading: string; actionLabel?: string }> = {
  quote: { heading: 'Get a quote', actionLabel: 'Get quote' },
  kyc: { heading: 'Verify your identity', actionLabel: 'Check verification' },
  payment: { heading: 'Pay', actionLabel: 'Pay now' },
  escrow: { heading: 'Fund the escrow', actionLabel: 'Fund escrow' },
  completed: { heading: 'Escrow funded' },
  cancelled: { heading: 'Cancelled' },
};

export function createFiatOnRampScreenModel(progress: OnRampProgress): OnRampScreenModel {
  const index = (FIAT_ON_RAMP_STEPS as readonly string[]).indexOf(progress.step);
  const pendingPayment = progress.step === 'payment' && progress.paymentStarted;
  return {
    ...COPY[progress.step],
    ...(pendingPayment ? { actionLabel: 'Check payment' } : {}),
    stepNumber: index + 1,
    totalSteps: FIAT_ON_RAMP_STEPS.length,
    canCancel: canCancelOnRamp(progress),
  };
}

const storageKey = (sessionId: string) => `fiat_on_ramp:${sessionId}`;

export function createFiatOnRampScreen(options: OnRampScreenOptions) {
  const { storage, gateway } = options;
  const now = options.now ?? Date.now;
  /** One move at a time per session, so a double tap cannot run a step twice. */
  const running = new Map<string, Promise<OnRampProgress>>();

  function emit(name: OnRampScreenEvent['name'], progress: OnRampProgress, reason?: string): void {
    try {
      options.onEvent?.({ name, sessionId: progress.sessionId, step: progress.step, reason });
    } catch {
      // Telemetry must never break the flow.
    }
  }

  const save = (progress: OnRampProgress) => storage.setItem(storageKey(progress.sessionId), JSON.stringify(progress));

  async function apply(progress: OnRampProgress, event: OnRampEvent): Promise<OnRampProgress> {
    const next = applyOnRampEvent(progress, event, now());
    await save(next);
    emit('fiat_on_ramp.step', next, event.type);
    return next;
  }

  async function load(sessionId: string): Promise<OnRampProgress | null> {
    const stored = await storage.getItem(storageKey(sessionId));
    return stored === null ? null : parseOnRampProgress(stored);
  }

  async function runStep(progress: OnRampProgress): Promise<OnRampProgress> {
    const quoteExpired = !!progress.quote && now() >= progress.quote.expiresAt;
    if (quoteExpired && !progress.paymentStarted && (progress.step === 'kyc' || progress.step === 'payment')) {
      return apply(progress, { type: 'quote_expired' });
    }
    switch (progress.step) {
      case 'quote':
        return apply(progress, { type: 'quoted', quote: await gateway.quote(progress) });
      case 'kyc': {
        const kyc = await gateway.checkKyc(progress);
        return kyc.status === 'approved'
          ? apply(progress, { type: 'kyc_approved', kycReference: kyc.kycReference })
          : progress;
      }
      case 'payment': {
        // Saved before the call, so a crash mid-payment cannot lose the fact.
        const started = progress.paymentStarted ? progress : await apply(progress, { type: 'payment_started' });
        const payment = await gateway.collectPayment(started, `${progress.sessionId}:payment`);
        if (payment.status === 'confirmed') {
          return apply(started, { type: 'payment_confirmed', paymentReference: payment.paymentReference });
        }
        return payment.status === 'declined' ? apply(started, { type: 'payment_declined' }) : started;
      }
      case 'escrow': {
        const { escrowTxHash } = await gateway.fundEscrow(progress, `${progress.sessionId}:escrow`);
        return apply(progress, { type: 'escrow_funded', escrowTxHash });
      }
      default:
        return progress;
    }
  }

  function exclusive(sessionId: string, task: () => Promise<OnRampProgress>): Promise<OnRampProgress> {
    const existing = running.get(sessionId);
    if (existing) return existing;
    const promise = task().finally(() => running.delete(sessionId));
    running.set(sessionId, promise);
    return promise;
  }

  async function required(sessionId: string): Promise<OnRampProgress> {
    const progress = await load(sessionId);
    if (!progress) throw new OnRampError('INVALID_REQUEST', 'unknown on-ramp session');
    return progress;
  }

  return {
    /** Starts a session, or resumes it when one is already stored under this id. */
    start(request: OnRampRequest): Promise<OnRampProgress> {
      return exclusive(request.sessionId, async () => {
        const existing = await load(request.sessionId);
        if (existing) {
          emit('fiat_on_ramp.resumed', existing);
          return existing;
        }
        const progress = createOnRampProgress(request, now());
        await save(progress);
        emit('fiat_on_ramp.started', progress);
        return progress;
      });
    },

    async resume(sessionId: string): Promise<OnRampProgress | null> {
      const progress = await load(sessionId);
      if (progress) emit('fiat_on_ramp.resumed', progress);
      return progress;
    },

    /** Runs the current step once. A failure leaves saved progress usable. */
    advance(sessionId: string): Promise<OnRampProgress> {
      return exclusive(sessionId, async () => {
        const progress = await required(sessionId);
        try {
          return await runStep(progress);
        } catch (error) {
          emit('fiat_on_ramp.failed', progress, error instanceof OnRampError ? error.code : 'GATEWAY_ERROR');
          throw error;
        }
      });
    },

    async cancel(sessionId: string): Promise<OnRampProgress> {
      if (running.has(sessionId)) throw new OnRampError('ILLEGAL_TRANSITION', 'a step is still running');
      return exclusive(sessionId, async () => apply(await required(sessionId), { type: 'cancelled' }));
    },
  };
}
