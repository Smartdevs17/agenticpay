/**
 * SMS fallback coordinator behind a single clock abstraction (#1773).
 *
 * OTP delivery starts on SMS, then moves to each fallback channel in order
 * when a send fails, spaced by `retryAfterMs` and bounded by `maxAttempts` and
 * `expiryMs`. Every time value comes from the injected `Clock`; this module
 * never calls `Date.now()` or `new Date()` outside `systemClock`. Tests pass a
 * manual clock, so no test waits.
 *
 * Every state change emits one structured `sms_fallback.*` event and updates
 * counters.
 */

export interface Clock {
  nowMs(): number;
}

/** The only place this module reads the wall clock. */
export const systemClock: Clock = {
  nowMs: () => Date.now(),
};

export interface SmsFallbackPolicy {
  fallbackChannels: readonly string[];
  retryAfterMs: number;
  maxAttempts: number;
  expiryMs: number;
}

export const DEFAULT_SMS_FALLBACK_POLICY: SmsFallbackPolicy = {
  fallbackChannels: ['voice', 'email'],
  retryAfterMs: 30_000,
  maxAttempts: 3,
  expiryMs: 300_000,
};

export type SmsFallbackStatus = 'pending' | 'delivered' | 'exhausted' | 'expired';

export interface SmsFallbackState {
  messageId: string;
  phoneLast4: string;
  channel: string;
  attempt: number;
  status: SmsFallbackStatus;
  createdAtMs: number;
  nextActionAtMs: number;
  history: string[];
}

export interface DueFallbackAction {
  messageId: string;
  channel: string;
  attempt: number;
}

export type SmsFallbackEventName =
  | 'sms_fallback.started'
  | 'sms_fallback.fallback_planned'
  | 'sms_fallback.delivered'
  | 'sms_fallback.exhausted'
  | 'sms_fallback.expired'
  | 'sms_fallback.due';

export interface SmsFallbackEvents {
  emit(event: { name: SmsFallbackEventName; messageId?: string; channel?: string; attempt?: number }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createSmsFallbackEvents(
  write: (line: string) => void = (line) => console.info(line),
): SmsFallbackEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      counters.set(event.name, (counters.get(event.name) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'sms-fallback', event: name, ...fields }));
      } catch {
        // Observability must never break fallback planning.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CHANNEL = /^[a-z][a-z0-9_-]{1,31}$/;
const LAST4 = /^\d{4}$/;

export type SmsFallbackErrorCode = 'INVALID_POLICY' | 'INVALID_INPUT' | 'UNKNOWN_MESSAGE';

export class SmsFallbackError extends Error {
  readonly code: SmsFallbackErrorCode;

  constructor(code: SmsFallbackErrorCode, message: string) {
    super(message);
    this.name = 'SmsFallbackError';
    this.code = code;
  }
}

function validatePolicy(policy: SmsFallbackPolicy): SmsFallbackPolicy {
  if (!Array.isArray(policy.fallbackChannels) || policy.fallbackChannels.length === 0
    || policy.fallbackChannels.some((channel) => typeof channel !== 'string' || !CHANNEL.test(channel))
    || new Set(policy.fallbackChannels).size !== policy.fallbackChannels.length) {
    throw new SmsFallbackError('INVALID_POLICY', 'fallbackChannels must be 1+ unique lowercase channel names');
  }
  for (const field of ['retryAfterMs', 'expiryMs'] as const) {
    const value = policy[field];
    if (!Number.isSafeInteger(value) || value < 1) throw new SmsFallbackError('INVALID_POLICY', `${field} must be a positive integer`);
  }
  if (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1 || policy.maxAttempts > 10) {
    throw new SmsFallbackError('INVALID_POLICY', 'maxAttempts must be an integer from 1 to 10');
  }
  return policy;
}

export interface SmsFallbackCoordinatorOptions {
  clock: Clock;
  policy?: SmsFallbackPolicy;
  events?: SmsFallbackEvents;
}

export class SmsFallbackCoordinator {
  private readonly clock: Clock;
  private readonly policy: SmsFallbackPolicy;
  private readonly events: SmsFallbackEvents;
  private readonly states = new Map<string, SmsFallbackState>();

  constructor(options: SmsFallbackCoordinatorOptions) {
    if (!options || typeof options.clock?.nowMs !== 'function') {
      throw new SmsFallbackError('INVALID_INPUT', 'a clock with nowMs() is required');
    }
    this.clock = options.clock;
    this.policy = validatePolicy(options.policy ?? DEFAULT_SMS_FALLBACK_POLICY);
    this.events = options.events ?? createSmsFallbackEvents();
  }

  start(messageId: string, phoneLast4: string): SmsFallbackState {
    if (!ID.test(messageId)) throw new SmsFallbackError('INVALID_INPUT', 'messageId is invalid');
    if (!LAST4.test(phoneLast4)) throw new SmsFallbackError('INVALID_INPUT', 'phoneLast4 must be 4 digits');
    if (this.states.has(messageId)) throw new SmsFallbackError('INVALID_INPUT', `message ${messageId} already has a fallback plan`);
    const now = this.clock.nowMs();
    const state: SmsFallbackState = {
      messageId,
      phoneLast4,
      channel: 'sms',
      attempt: 1,
      status: 'pending',
      createdAtMs: now,
      nextActionAtMs: now + this.policy.retryAfterMs,
      history: ['sms'],
    };
    this.states.set(messageId, state);
    this.events.emit({ name: 'sms_fallback.started', messageId, channel: 'sms', attempt: 1 });
    return { ...state, history: [...state.history] };
  }

  markDelivered(messageId: string): SmsFallbackState {
    const state = this.require(messageId);
    state.status = 'delivered';
    this.events.emit({ name: 'sms_fallback.delivered', messageId, channel: state.channel, attempt: state.attempt });
    return { ...state, history: [...state.history] };
  }

  recordFailure(messageId: string): SmsFallbackState {
    const state = this.require(messageId);
    if (state.status !== 'pending') return { ...state, history: [...state.history] };
    const now = this.clock.nowMs();
    if (now - state.createdAtMs > this.policy.expiryMs) {
      state.status = 'expired';
      this.events.emit({ name: 'sms_fallback.expired', messageId, channel: state.channel, attempt: state.attempt });
      return { ...state, history: [...state.history] };
    }
    const fallbackIndex = state.attempt - 1;
    if (state.attempt >= this.policy.maxAttempts || fallbackIndex >= this.policy.fallbackChannels.length) {
      state.status = 'exhausted';
      this.events.emit({ name: 'sms_fallback.exhausted', messageId, channel: state.channel, attempt: state.attempt });
      return { ...state, history: [...state.history] };
    }
    state.channel = this.policy.fallbackChannels[fallbackIndex];
    state.attempt += 1;
    state.nextActionAtMs = now + this.policy.retryAfterMs;
    state.history.push(state.channel);
    this.events.emit({ name: 'sms_fallback.fallback_planned', messageId, channel: state.channel, attempt: state.attempt });
    return { ...state, history: [...state.history] };
  }

  /** Pending messages whose next action time has arrived, checked against the clock. */
  dueActions(): DueFallbackAction[] {
    const now = this.clock.nowMs();
    const actions: DueFallbackAction[] = [];
    for (const state of this.states.values()) {
      if (state.status !== 'pending') continue;
      if (now - state.createdAtMs > this.policy.expiryMs) {
        state.status = 'expired';
        this.events.emit({ name: 'sms_fallback.expired', messageId: state.messageId, channel: state.channel, attempt: state.attempt });
        continue;
      }
      if (now >= state.nextActionAtMs) {
        actions.push({ messageId: state.messageId, channel: state.channel, attempt: state.attempt });
        this.events.emit({ name: 'sms_fallback.due', messageId: state.messageId, channel: state.channel, attempt: state.attempt });
      }
    }
    return actions;
  }

  get(messageId: string): SmsFallbackState | undefined {
    const state = this.states.get(messageId);
    return state ? { ...state, history: [...state.history] } : undefined;
  }

  private require(messageId: string): SmsFallbackState {
    const state = this.states.get(messageId);
    if (!state) throw new SmsFallbackError('UNKNOWN_MESSAGE', `unknown message ${messageId}`);
    return state;
  }
}
