export type BackoffStrategy = 'fixed' | 'linear' | 'exponential' | 'decorrelated_jitter';

export interface BackoffPolicyConfig {
  id: string;
  strategy: BackoffStrategy;
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
  /** Jitter fraction in [0, 1]. 0 disables jitter completely. */
  jitterRatio?: number;
  /** Optional cumulative retry budget in milliseconds. */
  budgetCapMs?: number;
  /** Error codes that should immediately halt retries (fail-fast). */
  nonRetryableErrorCodes?: readonly string[];
  /** Optional policy-level salt mixed into deterministic jitter derivation. */
  seedSalt?: string;
}

export interface ScheduledAttempt {
  attempt: number;
  rawDelayMs: number;
  jitterDeltaMs: number;
  delayMs: number;
  scheduledAtMs: number;
  cumulativeDelayMs: number;
}

export interface ReplayOutcomeInput {
  attempt: number;
  succeeded: boolean;
  errorCode?: string;
  observedDelayMs?: number;
}

export interface ReplayStepRecord {
  attempt: number;
  decision: 'retry' | 'succeed' | 'halt_non_retryable' | 'halt_budget_exhausted' | 'halt_max_attempts';
  expectedDelayMs: number;
  observedDelayMs?: number;
  scheduledAtMs: number;
  errorCode?: string;
}

export interface ReplayMismatch {
  attempt: number;
  field: 'delayMs' | 'decision';
  expected: number | string;
  observed: number | string;
}

export interface ReplayTraceResult {
  policyId: string;
  replayKey: string;
  deterministic: boolean;
  exhausted: boolean;
  succeeded: boolean;
  totalElapsedMs: number;
  steps: ReplayStepRecord[];
  mismatches: ReplayMismatch[];
  digest: string;
}

export interface BackoffTelemetryEvent {
  type:
    | 'schedule_planned'
    | 'attempt_scheduled'
    | 'attempt_skipped_non_retryable'
    | 'budget_exhausted'
    | 'replay_verified'
    | 'replay_diverged';
  policyId: string;
  replayKey: string;
  attempt?: number;
  delayMs?: number;
  reason?: string;
  timestampMs: number;
}

export interface BackoffMetricsSnapshot {
  schedulesPlanned: number;
  attemptsScheduled: number;
  nonRetryableHalts: number;
  budgetExhaustions: number;
  replaysVerified: number;
  replaysDiverged: number;
}

export interface DeterministicBackoffOptions {
  onEvent?: (event: BackoffTelemetryEvent) => void;
  clock?: () => number;
}

const DEFAULT_NON_RETRYABLE_CODES = new Set([
  'AUTH_INVALID',
  'POLICY_DENIED',
  'INVALID_SIGNATURE',
  'INSUFFICIENT_FUNDS',
  'SCHEMA_VALIDATION_FAILED',
]);

export function validateBackoffPolicy(config: BackoffPolicyConfig): void {
  if (!config.id || !config.id.trim()) {
    throw new RangeError('Backoff policy id must be a non-empty string');
  }
  if (!Number.isFinite(config.baseDelayMs) || config.baseDelayMs <= 0) {
    throw new RangeError('baseDelayMs must be a positive finite number');
  }
  if (!Number.isFinite(config.maxDelayMs) || config.maxDelayMs < config.baseDelayMs) {
    throw new RangeError('maxDelayMs must be >= baseDelayMs');
  }
  if (!Number.isInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 100) {
    throw new RangeError('maxAttempts must be an integer between 1 and 100');
  }
  const jitter = config.jitterRatio ?? 0;
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) {
    throw new RangeError('jitterRatio must be within [0, 1]');
  }
  if (config.budgetCapMs !== undefined && (!Number.isFinite(config.budgetCapMs) || config.budgetCapMs <= 0)) {
    throw new RangeError('budgetCapMs must be a positive finite number when provided');
  }
}

/**
 * Pure, runtime-agnostic 256-bit deterministic hash (8 x 32-bit FNV/Murmur-mixed lanes)
 * returning 64 lowercase hex characters without requiring Node `crypto` in browser/edge runtimes.
 */
function deterministicHexDigest(input: string): string {
  const seeds = [
    0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35,
    0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5,
  ];
  const state = seeds.slice();
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    for (let lane = 0; lane < 8; lane++) {
      let h = state[lane] ^ (ch + lane * 31 + i);
      h = Math.imul(h, 0x01000193);
      h ^= h >>> 16;
      h = Math.imul(h, 0x85ebca6b);
      h ^= h >>> 13;
      state[lane] = h >>> 0;
    }
  }
  return state.map((n) => n.toString(16).padStart(8, '0')).join('');
}

/**
 * Derive a deterministic uniform float in [0, 1) from (policyId, seedSalt, replayKey, attempt)
 * so identical inputs produce identical jitter across Node, browser, and edge runtimes.
 */
export function deriveDeterministicUnit(
  policyId: string,
  replayKey: string,
  attempt: number,
  seedSalt = ''
): number {
  const hex = deterministicHexDigest(`${policyId}\u0000${seedSalt}\u0000${replayKey}\u0000${attempt}`);
  const u32 = parseInt(hex.slice(0, 8), 16) >>> 0;
  return u32 / 0x1_0000_0000;
}

export class DeterministicBackoffEngine {
  private readonly config: Required<Pick<BackoffPolicyConfig, 'jitterRatio' | 'seedSalt'>> &
    BackoffPolicyConfig;
  private readonly nonRetryable: Set<string>;
  private readonly onEvent?: (event: BackoffTelemetryEvent) => void;
  private readonly clock: () => number;
  private readonly metrics: BackoffMetricsSnapshot = {
    schedulesPlanned: 0,
    attemptsScheduled: 0,
    nonRetryableHalts: 0,
    budgetExhaustions: 0,
    replaysVerified: 0,
    replaysDiverged: 0,
  };

  constructor(config: BackoffPolicyConfig, options: DeterministicBackoffOptions = {}) {
    validateBackoffPolicy(config);
    this.config = {
      ...config,
      jitterRatio: config.jitterRatio ?? 0.2,
      seedSalt: config.seedSalt ?? 'agenticpay-backoff-v1',
    };
    this.nonRetryable = new Set([
      ...DEFAULT_NON_RETRYABLE_CODES,
      ...(config.nonRetryableErrorCodes ?? []),
    ]);
    this.onEvent = options.onEvent;
    this.clock = options.clock ?? (() => Date.now());
  }

  getPolicy(): BackoffPolicyConfig {
    return { ...this.config };
  }

  getMetrics(): BackoffMetricsSnapshot {
    return { ...this.metrics };
  }

  isRetryableError(errorCode?: string): boolean {
    if (!errorCode) return true;
    return !this.nonRetryable.has(errorCode.trim().toUpperCase());
  }

  computeRawDelayMs(attempt: number, previousDelayMs?: number): number {
    if (!Number.isInteger(attempt) || attempt < 1) {
      throw new RangeError('attempt must be a positive integer');
    }
    let raw: number;
    switch (this.config.strategy) {
      case 'fixed':
        raw = this.config.baseDelayMs;
        break;
      case 'linear':
        raw = this.config.baseDelayMs * attempt;
        break;
      case 'exponential':
        raw = this.config.baseDelayMs * Math.pow(2, attempt - 1);
        break;
      case 'decorrelated_jitter': {
        const prev = previousDelayMs ?? this.config.baseDelayMs;
        raw = Math.max(this.config.baseDelayMs, prev * 3);
        break;
      }
    }
    return Math.min(this.config.maxDelayMs, Math.round(raw));
  }

  computeDelay(attempt: number, replayKey: string, previousDelayMs?: number): {
    rawDelayMs: number;
    jitterDeltaMs: number;
    delayMs: number;
  } {
    if (!replayKey || !replayKey.trim()) {
      throw new RangeError('replayKey must be a non-empty string');
    }
    const unit = deriveDeterministicUnit(
      this.config.id,
      replayKey,
      attempt,
      this.config.seedSalt
    );

    if (this.config.strategy === 'decorrelated_jitter') {
      const prev = previousDelayMs ?? this.config.baseDelayMs;
      const upper = Math.min(this.config.maxDelayMs, Math.max(this.config.baseDelayMs, prev * 3));
      const delayMs = Math.round(this.config.baseDelayMs + unit * (upper - this.config.baseDelayMs));
      return {
        rawDelayMs: upper,
        jitterDeltaMs: delayMs - upper,
        delayMs,
      };
    }

    const rawDelayMs = this.computeRawDelayMs(attempt, previousDelayMs);
    if (this.config.jitterRatio === 0) {
      return { rawDelayMs, jitterDeltaMs: 0, delayMs: rawDelayMs };
    }

    // Symmetric deterministic jitter centered at rawDelayMs within [-ratio, +ratio]
    const spread = (unit * 2 - 1) * this.config.jitterRatio;
    const unclamped = Math.round(rawDelayMs * (1 + spread));
    const delayMs = Math.max(1, Math.min(this.config.maxDelayMs, unclamped));
    return {
      rawDelayMs,
      jitterDeltaMs: delayMs - rawDelayMs,
      delayMs,
    };
  }

  planSchedule(replayKey: string, startAtMs: number): ScheduledAttempt[] {
    const plan: ScheduledAttempt[] = [];
    let cumulative = 0;
    let prevDelay: number | undefined;

    for (let attempt = 1; attempt <= this.config.maxAttempts; attempt++) {
      const { rawDelayMs, jitterDeltaMs, delayMs } = this.computeDelay(
        attempt,
        replayKey,
        prevDelay
      );
      if (this.config.budgetCapMs !== undefined && cumulative + delayMs > this.config.budgetCapMs) {
        this.metrics.budgetExhaustions += 1;
        this.emit({
          type: 'budget_exhausted',
          policyId: this.config.id,
          replayKey,
          attempt,
          delayMs,
          reason: `Cumulative delay ${cumulative + delayMs}ms exceeds budget ${this.config.budgetCapMs}ms`,
        });
        break;
      }
      cumulative += delayMs;
      prevDelay = delayMs;
      plan.push({
        attempt,
        rawDelayMs,
        jitterDeltaMs,
        delayMs,
        scheduledAtMs: startAtMs + cumulative,
        cumulativeDelayMs: cumulative,
      });
      this.metrics.attemptsScheduled += 1;
      this.emit({
        type: 'attempt_scheduled',
        policyId: this.config.id,
        replayKey,
        attempt,
        delayMs,
      });
    }

    this.metrics.schedulesPlanned += 1;
    this.emit({
      type: 'schedule_planned',
      policyId: this.config.id,
      replayKey,
    });
    return plan;
  }

  replay(
    replayKey: string,
    startAtMs: number,
    outcomes: readonly ReplayOutcomeInput[]
  ): ReplayTraceResult {
    const steps: ReplayStepRecord[] = [];
    const mismatches: ReplayMismatch[] = [];
    let cumulative = 0;
    let prevDelay: number | undefined;
    let succeeded = false;
    let exhausted = false;

    for (const outcome of outcomes) {
      if (outcome.attempt > this.config.maxAttempts) {
        exhausted = true;
        steps.push({
          attempt: outcome.attempt,
          decision: 'halt_max_attempts',
          expectedDelayMs: 0,
          observedDelayMs: outcome.observedDelayMs,
          scheduledAtMs: startAtMs + cumulative,
          errorCode: outcome.errorCode,
        });
        break;
      }

      if (outcome.succeeded) {
        succeeded = true;
        steps.push({
          attempt: outcome.attempt,
          decision: 'succeed',
          expectedDelayMs: 0,
          observedDelayMs: outcome.observedDelayMs,
          scheduledAtMs: startAtMs + cumulative,
        });
        break;
      }

      if (!this.isRetryableError(outcome.errorCode)) {
        exhausted = true;
        this.metrics.nonRetryableHalts += 1;
        this.emit({
          type: 'attempt_skipped_non_retryable',
          policyId: this.config.id,
          replayKey,
          attempt: outcome.attempt,
          reason: outcome.errorCode,
        });
        steps.push({
          attempt: outcome.attempt,
          decision: 'halt_non_retryable',
          expectedDelayMs: 0,
          observedDelayMs: outcome.observedDelayMs,
          scheduledAtMs: startAtMs + cumulative,
          errorCode: outcome.errorCode,
        });
        break;
      }

      const { delayMs } = this.computeDelay(outcome.attempt, replayKey, prevDelay);
      if (this.config.budgetCapMs !== undefined && cumulative + delayMs > this.config.budgetCapMs) {
        exhausted = true;
        this.metrics.budgetExhaustions += 1;
        steps.push({
          attempt: outcome.attempt,
          decision: 'halt_budget_exhausted',
          expectedDelayMs: 0,
          observedDelayMs: outcome.observedDelayMs,
          scheduledAtMs: startAtMs + cumulative,
          errorCode: outcome.errorCode,
        });
        break;
      }

      if (outcome.observedDelayMs !== undefined && outcome.observedDelayMs !== delayMs) {
        mismatches.push({
          attempt: outcome.attempt,
          field: 'delayMs',
          expected: delayMs,
          observed: outcome.observedDelayMs,
        });
      }

      cumulative += delayMs;
      prevDelay = delayMs;
      steps.push({
        attempt: outcome.attempt,
        decision: outcome.attempt === this.config.maxAttempts ? 'halt_max_attempts' : 'retry',
        expectedDelayMs: delayMs,
        observedDelayMs: outcome.observedDelayMs,
        scheduledAtMs: startAtMs + cumulative,
        errorCode: outcome.errorCode,
      });

      if (outcome.attempt === this.config.maxAttempts) {
        exhausted = true;
        break;
      }
    }

    const deterministic = mismatches.length === 0;
    const canonical = JSON.stringify({
      policyId: this.config.id,
      replayKey,
      startAtMs,
      steps,
    });
    const digest = deterministicHexDigest(canonical);

    if (deterministic) {
      this.metrics.replaysVerified += 1;
      this.emit({ type: 'replay_verified', policyId: this.config.id, replayKey });
    } else {
      this.metrics.replaysDiverged += 1;
      this.emit({
        type: 'replay_diverged',
        policyId: this.config.id,
        replayKey,
        reason: `${mismatches.length} mismatch(es)`,
      });
    }

    return {
      policyId: this.config.id,
      replayKey,
      deterministic,
      exhausted,
      succeeded,
      totalElapsedMs: cumulative,
      steps,
      mismatches,
      digest,
    };
  }

  private emit(event: Omit<BackoffTelemetryEvent, 'timestampMs'>): void {
    this.onEvent?.({
      ...event,
      timestampMs: this.clock(),
    });
  }
}
