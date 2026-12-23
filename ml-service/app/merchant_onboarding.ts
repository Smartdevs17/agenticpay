/**
 * Merchant onboarding with partial-failure semantics (#1732).
 *
 * Onboarding a merchant is a set of steps (profile, KYB, payout account, API
 * keys, webhook endpoint, ...) that talk to different systems and fail
 * independently. This module runs them so that one failing step never throws
 * away the work of the others:
 *
 * - Steps declare `dependsOn`. They run in dependency order; a step whose
 *   prerequisite did not succeed is `skipped` (never run against missing
 *   state), while unrelated steps still run.
 * - A failing step is retried up to `maxAttempts` while its error is retryable.
 *   `OnboardingStepError` with `retryable: false` (bad input, rejected KYB) is
 *   not retried. Any other thrown error, and a step timeout, is retryable.
 * - Steps are `required` or optional. The run outcome is:
 *     completed                every step succeeded
 *     completed_with_warnings  every required step succeeded, an optional one did not
 *     partial                  a required step is unfinished, but only for retryable reasons
 *     action_required          a required step failed permanently; fix it, then resume
 * - Progress is persisted after every step. `resume` re-runs only the steps
 *   that have not succeeded; a succeeded step and its outputs are never redone.
 *   Every step call carries a stable idempotency key (`merchantId:stepId`) so
 *   downstream systems can deduplicate a retried call.
 * - Only one run per merchant at a time (`ONBOARDING_IN_PROGRESS`).
 *
 * Every step outcome and every run emit one structured
 * `merchant_onboarding.*` event and update counters and duration totals.
 * Error messages from steps are recorded, merchant input values are not.
 */

export const MERCHANT_ONBOARDING_FORMAT = 'agenticpay.merchant-onboarding.v1';
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_ATTEMPTS_LIMIT = 10;
export const DEFAULT_STEP_TIMEOUT_MS = 15_000;
export const MAX_ERROR_LENGTH = 300;

const MERCHANT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STEP_ID = /^[a-z][a-z0-9_]{0,47}$/;
const COUNTRY = /^[A-Z]{2}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export type MerchantOnboardingErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_PLAN'
  | 'MERCHANT_EXISTS'
  | 'MERCHANT_NOT_FOUND'
  | 'ONBOARDING_IN_PROGRESS'
  | 'ALREADY_COMPLETED';

export class MerchantOnboardingError extends Error {
  readonly code: MerchantOnboardingErrorCode;

  constructor(code: MerchantOnboardingErrorCode, message: string) {
    super(message);
    this.name = 'MerchantOnboardingError';
    this.code = code;
  }
}

export const MERCHANT_ONBOARDING_HTTP_STATUS: Record<MerchantOnboardingErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_PLAN: 500,
  MERCHANT_EXISTS: 409,
  MERCHANT_NOT_FOUND: 404,
  ONBOARDING_IN_PROGRESS: 409,
  ALREADY_COMPLETED: 409,
};

/** Thrown by a step to say whether trying again can help. */
export class OnboardingStepError extends Error {
  readonly retryable: boolean;
  readonly code: string;

  constructor(code: string, message: string, options: { retryable: boolean }) {
    super(message);
    this.name = 'OnboardingStepError';
    this.code = code;
    this.retryable = options.retryable;
  }
}

export interface MerchantProfile {
  merchantId: string;
  legalName: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  contactEmail: string;
  webhookUrl?: string;
}

export interface OnboardingStepContext {
  merchant: Readonly<MerchantProfile>;
  /** Stable per merchant and step: send it as the downstream idempotency key. */
  idempotencyKey: string;
  /** 1-based attempt number within this run. */
  attempt: number;
  /** Outputs of steps that already succeeded, by step id. */
  outputs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  signal: AbortSignal;
}

export interface OnboardingStep {
  id: string;
  required: boolean;
  dependsOn?: readonly string[];
  maxAttempts?: number;
  timeoutMs?: number;
  /** Returns references the merchant now owns (account ids, key prefixes); never secrets. */
  run(context: OnboardingStepContext): Promise<Record<string, string> | void>;
}

export type StepStatus = 'pending' | 'succeeded' | 'failed' | 'skipped';

export interface StepState {
  stepId: string;
  required: boolean;
  status: StepStatus;
  /** Attempts across all runs. */
  attempts: number;
  retryable?: boolean;
  errorCode?: string;
  error?: string;
  /** For `skipped`: the prerequisite that did not succeed. */
  blockedBy?: string;
  output?: Record<string, string>;
  completedAt?: number;
}

export type OnboardingOutcome = 'completed' | 'completed_with_warnings' | 'partial' | 'action_required';

export interface OnboardingRecord {
  format: typeof MERCHANT_ONBOARDING_FORMAT;
  merchant: MerchantProfile;
  outcome: OnboardingOutcome | 'not_started';
  runs: number;
  steps: StepState[];
  createdAt: number;
  updatedAt: number;
}

export interface OnboardingReport {
  merchantId: string;
  outcome: OnboardingOutcome;
  runs: number;
  steps: StepState[];
  /** Step ids the next `resume` would run. */
  pending: string[];
  /** Required steps that need a human before `resume` can help. */
  needsAction: string[];
}

export interface OnboardingStore {
  load(merchantId: string): Promise<OnboardingRecord | null>;
  save(record: OnboardingRecord): Promise<void>;
}

function cloneRecord(record: OnboardingRecord): OnboardingRecord {
  return structuredClone(record);
}

export class InMemoryOnboardingStore implements OnboardingStore {
  private readonly records = new Map<string, OnboardingRecord>();

  async load(merchantId: string): Promise<OnboardingRecord | null> {
    const record = this.records.get(merchantId);
    return record ? cloneRecord(record) : null;
  }

  async save(record: OnboardingRecord): Promise<void> {
    this.records.set(record.merchant.merchantId, cloneRecord(record));
  }
}

export type MerchantOnboardingEventName =
  | 'merchant_onboarding.step_succeeded'
  | 'merchant_onboarding.step_retried'
  | 'merchant_onboarding.step_failed'
  | 'merchant_onboarding.step_skipped'
  | 'merchant_onboarding.run_finished'
  | 'merchant_onboarding.rejected';

export interface MerchantOnboardingEvent {
  name: MerchantOnboardingEventName;
  merchantId?: string;
  stepId?: string;
  attempt?: number;
  outcome?: OnboardingOutcome;
  reason?: string;
  durationMs?: number;
  traceId?: string;
}

export interface MerchantOnboardingEvents {
  emit(event: MerchantOnboardingEvent): void;
  /** Counters keyed by event name (and step id or outcome), plus `*.duration_ms` totals. */
  snapshot(): Readonly<Record<string, number>>;
}

export function createMerchantOnboardingEvents(
  write: (line: string) => void = (line) => console.info(line),
): MerchantOnboardingEvents {
  const counters = new Map<string, number>();
  const bump = (key: string, by = 1) => counters.set(key, (counters.get(key) ?? 0) + by);
  return {
    emit(event) {
      const qualifier = event.stepId ?? event.outcome ?? event.reason;
      const key = qualifier ? `${event.name}.${qualifier}` : event.name;
      bump(key);
      if (event.durationMs !== undefined) bump(`${key}.duration_ms`, event.durationMs);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'merchant-onboarding', event: name, ...fields }));
      } catch {
        // Observability must never break onboarding.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface MerchantOnboardingOptions {
  steps: readonly OnboardingStep[];
  store?: OnboardingStore;
  events?: MerchantOnboardingEvents;
  now?: () => number;
}

export interface RunOptions {
  traceId?: string;
}

export interface MerchantOnboarding {
  start(profile: unknown, options?: RunOptions): Promise<OnboardingReport>;
  resume(merchantId: unknown, options?: RunOptions): Promise<OnboardingReport>;
  status(merchantId: unknown): Promise<OnboardingReport | null>;
}

function fail(code: MerchantOnboardingErrorCode, message: string): never {
  throw new MerchantOnboardingError(code, message);
}

export function parseMerchantProfile(input: unknown): MerchantProfile {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('INVALID_INPUT', 'merchant profile must be an object');
  const data = input as Record<string, unknown>;
  const allowed = new Set(['merchantId', 'legalName', 'country', 'contactEmail', 'webhookUrl']);
  const unknownField = Object.keys(data).find((key) => !allowed.has(key));
  if (unknownField) fail('INVALID_INPUT', `unknown field ${unknownField}`);
  if (typeof data.merchantId !== 'string' || !MERCHANT_ID.test(data.merchantId)) fail('INVALID_INPUT', 'merchantId is invalid');
  if (typeof data.legalName !== 'string' || data.legalName.trim().length < 2 || data.legalName.length > 200) {
    fail('INVALID_INPUT', 'legalName must be 2-200 characters');
  }
  if (typeof data.country !== 'string' || !COUNTRY.test(data.country)) fail('INVALID_INPUT', 'country must be ISO 3166-1 alpha-2');
  if (typeof data.contactEmail !== 'string' || !EMAIL.test(data.contactEmail)) fail('INVALID_INPUT', 'contactEmail is invalid');
  const profile: MerchantProfile = {
    merchantId: data.merchantId,
    legalName: data.legalName.trim(),
    country: data.country,
    contactEmail: data.contactEmail.toLowerCase(),
  };
  if (data.webhookUrl !== undefined) {
    let url: URL | null = null;
    try {
      url = typeof data.webhookUrl === 'string' && data.webhookUrl.length <= 2048 ? new URL(data.webhookUrl) : null;
    } catch {
      url = null;
    }
    if (!url || url.protocol !== 'https:') fail('INVALID_INPUT', 'webhookUrl must be an https URL');
    profile.webhookUrl = url.toString();
  }
  return profile;
}

/** Validate the plan once and return the steps in dependency order. */
export function orderSteps(steps: readonly OnboardingStep[]): OnboardingStep[] {
  if (steps.length === 0) fail('INVALID_PLAN', 'onboarding needs at least one step');
  const byId = new Map<string, OnboardingStep>();
  for (const step of steps) {
    if (!STEP_ID.test(step.id)) fail('INVALID_PLAN', `step id ${step.id} is invalid`);
    if (byId.has(step.id)) fail('INVALID_PLAN', `step ${step.id} is declared twice`);
    const attempts = step.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS_LIMIT) {
      fail('INVALID_PLAN', `step ${step.id} maxAttempts must be 1-${MAX_ATTEMPTS_LIMIT}`);
    }
    if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 1)) {
      fail('INVALID_PLAN', `step ${step.id} timeoutMs must be a positive integer`);
    }
    byId.set(step.id, step);
  }
  const ordered: OnboardingStep[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (step: OnboardingStep) => {
    if (state.get(step.id) === 'done') return;
    if (state.get(step.id) === 'visiting') fail('INVALID_PLAN', `dependency cycle through ${step.id}`);
    state.set(step.id, 'visiting');
    for (const dependency of step.dependsOn ?? []) {
      const prerequisite = byId.get(dependency);
      if (!prerequisite) fail('INVALID_PLAN', `step ${step.id} depends on unknown step ${dependency}`);
      if (step.required && !prerequisite.required) {
        fail('INVALID_PLAN', `required step ${step.id} cannot depend on optional step ${dependency}`);
      }
      visit(prerequisite);
    }
    state.set(step.id, 'done');
    ordered.push(step);
  };
  for (const step of steps) visit(step);
  return ordered;
}

export function summarizeOutcome(steps: readonly StepState[]): OnboardingOutcome {
  const required = steps.filter((step) => step.required);
  if (required.some((step) => step.status === 'failed' && step.retryable === false)) return 'action_required';
  if (required.some((step) => step.status !== 'succeeded')) return 'partial';
  return steps.every((step) => step.status === 'succeeded') ? 'completed' : 'completed_with_warnings';
}

function report(record: OnboardingRecord): OnboardingReport {
  const steps = structuredClone(record.steps);
  return {
    merchantId: record.merchant.merchantId,
    outcome: record.outcome === 'not_started' ? 'partial' : record.outcome,
    runs: record.runs,
    steps,
    pending: steps.filter((step) => step.status !== 'succeeded').map((step) => step.stepId),
    needsAction: steps
      .filter((step) => step.required && step.status === 'failed' && step.retryable === false)
      .map((step) => step.stepId),
  };
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}...` : message;
}

async function runWithTimeout<T>(
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new OnboardingStepError('STEP_TIMEOUT', `step timed out after ${timeoutMs}ms`, { retryable: true }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([task(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createMerchantOnboarding(options: MerchantOnboardingOptions): MerchantOnboarding {
  const steps = orderSteps(options.steps);
  const store = options.store ?? new InMemoryOnboardingStore();
  const events = options.events ?? createMerchantOnboardingEvents();
  const now = options.now ?? Date.now;
  const running = new Set<string>();

  function freshStates(): StepState[] {
    return steps.map((step) => ({ stepId: step.id, required: step.required, status: 'pending', attempts: 0 }));
  }

  async function runStep(step: OnboardingStep, record: OnboardingRecord, state: StepState, traceId?: string) {
    const outputs: Record<string, Record<string, string>> = {};
    for (const done of record.steps) if (done.status === 'succeeded' && done.output) outputs[done.stepId] = done.output;
    const maxAttempts = step.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const merchantId = record.merchant.merchantId;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      state.attempts += 1;
      const startedAt = now();
      try {
        const output = await runWithTimeout(step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS, (signal) =>
          step.run({
            merchant: Object.freeze({ ...record.merchant }),
            idempotencyKey: `${merchantId}:${step.id}`,
            attempt,
            outputs,
            signal,
          }),
        );
        Object.assign(state, { status: 'succeeded', completedAt: now(), output: output ?? {} });
        delete state.retryable;
        delete state.errorCode;
        delete state.error;
        delete state.blockedBy;
        events.emit({ name: 'merchant_onboarding.step_succeeded', merchantId, stepId: step.id, attempt, durationMs: now() - startedAt, traceId });
        return;
      } catch (error) {
        const retryable = error instanceof OnboardingStepError ? error.retryable : true;
        Object.assign(state, {
          status: 'failed',
          retryable,
          errorCode: error instanceof OnboardingStepError ? error.code : 'STEP_ERROR',
          error: errorText(error),
        });
        delete state.blockedBy;
        if (!retryable || attempt === maxAttempts) {
          events.emit({
            name: 'merchant_onboarding.step_failed',
            merchantId,
            stepId: step.id,
            attempt,
            reason: state.errorCode,
            durationMs: now() - startedAt,
            traceId,
          });
          return;
        }
        events.emit({ name: 'merchant_onboarding.step_retried', merchantId, stepId: step.id, attempt, reason: state.errorCode, traceId });
      }
    }
  }

  async function execute(record: OnboardingRecord, traceId?: string): Promise<OnboardingReport> {
    const merchantId = record.merchant.merchantId;
    const startedAt = now();
    record.runs += 1;
    for (const step of steps) {
      const state = record.steps.find((candidate) => candidate.stepId === step.id)!;
      if (state.status === 'succeeded') continue;
      const blocker = (step.dependsOn ?? []).find(
        (dependency) => record.steps.find((candidate) => candidate.stepId === dependency)?.status !== 'succeeded',
      );
      if (blocker) {
        state.status = 'skipped';
        state.blockedBy = blocker;
        events.emit({ name: 'merchant_onboarding.step_skipped', merchantId, stepId: step.id, reason: `blocked_by:${blocker}`, traceId });
      } else {
        await runStep(step, record, state, traceId);
      }
      record.updatedAt = now();
      await store.save(record);
    }
    record.outcome = summarizeOutcome(record.steps);
    record.updatedAt = now();
    await store.save(record);
    events.emit({ name: 'merchant_onboarding.run_finished', merchantId, outcome: record.outcome, durationMs: now() - startedAt, traceId });
    return report(record);
  }

  async function exclusive(merchantId: string, task: () => Promise<OnboardingReport>, traceId?: string) {
    if (running.has(merchantId)) {
      events.emit({ name: 'merchant_onboarding.rejected', merchantId, reason: 'onboarding_in_progress', traceId });
      fail('ONBOARDING_IN_PROGRESS', `onboarding for ${merchantId} is already running`);
    }
    running.add(merchantId);
    try {
      return await task();
    } finally {
      running.delete(merchantId);
    }
  }

  function rejectInvalid(error: unknown, traceId?: string): never {
    if (error instanceof MerchantOnboardingError) {
      events.emit({ name: 'merchant_onboarding.rejected', reason: error.code.toLowerCase(), traceId });
    }
    throw error;
  }

  function parseMerchantId(value: unknown): string {
    if (typeof value !== 'string' || !MERCHANT_ID.test(value)) fail('INVALID_INPUT', 'merchantId is invalid');
    return value;
  }

  return {
    async start(profileInput, runOptions = {}) {
      let profile: MerchantProfile;
      try {
        profile = parseMerchantProfile(profileInput);
      } catch (error) {
        rejectInvalid(error, runOptions.traceId);
      }
      return exclusive(
        profile.merchantId,
        async () => {
          if (await store.load(profile.merchantId)) {
            events.emit({ name: 'merchant_onboarding.rejected', merchantId: profile.merchantId, reason: 'merchant_exists', traceId: runOptions.traceId });
            fail('MERCHANT_EXISTS', `merchant ${profile.merchantId} is already onboarding; resume it instead`);
          }
          const at = now();
          const record: OnboardingRecord = {
            format: MERCHANT_ONBOARDING_FORMAT,
            merchant: profile,
            outcome: 'not_started',
            runs: 0,
            steps: freshStates(),
            createdAt: at,
            updatedAt: at,
          };
          await store.save(record);
          return execute(record, runOptions.traceId);
        },
        runOptions.traceId,
      );
    },

    async resume(merchantIdInput, runOptions = {}) {
      let merchantId: string;
      try {
        merchantId = parseMerchantId(merchantIdInput);
      } catch (error) {
        rejectInvalid(error, runOptions.traceId);
      }
      return exclusive(
        merchantId,
        async () => {
          const record = await store.load(merchantId);
          if (!record) {
            events.emit({ name: 'merchant_onboarding.rejected', merchantId, reason: 'merchant_not_found', traceId: runOptions.traceId });
            fail('MERCHANT_NOT_FOUND', `merchant ${merchantId} has no onboarding to resume`);
          }
          if (record.outcome === 'completed') {
            events.emit({ name: 'merchant_onboarding.rejected', merchantId, reason: 'already_completed', traceId: runOptions.traceId });
            fail('ALREADY_COMPLETED', `merchant ${merchantId} is fully onboarded`);
          }
          // Follow the current plan: steps added since the merchant started are
          // picked up, steps since removed no longer count towards the outcome.
          record.steps = freshStates().map(
            (fresh) => record.steps.find((existing) => existing.stepId === fresh.stepId) ?? fresh,
          );
          return execute(record, runOptions.traceId);
        },
        runOptions.traceId,
      );
    },

    async status(merchantIdInput) {
      const record = await store.load(parseMerchantId(merchantIdInput));
      return record ? report(record) : null;
    },
  };
}
