/**
 * Escrow release gate backed by the shared policy evaluator (#1766).
 *
 * Before an escrow is released, this module checks that the escrow is in a
 * releasable state, that it has not expired, that the payment intent matches
 * the escrow's recipient, amount and currency, and that the shared policy
 * (`packages/agent-sdk/policy_evaluation`) allows the payment. Binding and
 * policy violations are combined in one decision, and every gate outcome is
 * emitted as a structured `escrow_policy.*` event with counters.
 */
import {
  evaluatePolicy,
  type PolicyDecision,
  type PolicyDocument,
  type PolicyHistoryEntry,
  type PolicyIntent,
  type PolicyViolation,
} from '../../packages/agent-sdk/policy_evaluation/index';

export type EscrowStatus = 'pending' | 'funded' | 'disputed' | 'released' | 'refunded' | 'expired';
export const RELEASABLE_ESCROW_STATUSES: readonly EscrowStatus[] = ['funded', 'disputed'];

export interface EscrowRecord {
  escrowId: string;
  status: EscrowStatus;
  recipient: string;
  amountMinor: bigint | string;
  currency: string;
  /** Unix seconds. */
  deadline: number;
}

export interface EscrowPolicyDecision extends PolicyDecision {
  escrowId: string;
  bindingViolations: PolicyViolation[];
  releaseAllowed: boolean;
}

export type EscrowPolicyEventName =
  | 'escrow_policy.allowed'
  | 'escrow_policy.denied'
  | 'escrow_policy.invalid';

export interface EscrowPolicyEvent {
  name: EscrowPolicyEventName;
  escrowId?: string;
  reason?: string;
  violations?: string[];
}

export interface EscrowPolicyEvents {
  emit(event: EscrowPolicyEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createEscrowPolicyEvents(
  write: (line: string) => void = (line) => console.info(line),
): EscrowPolicyEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'escrow-policy-evaluation', event: name, ...fields }));
      } catch {
        // Observability must never break release evaluation.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;

function normalizeAmount(value: unknown): string | null {
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'string' && AMOUNT.test(value)) return value;
  return null;
}

export interface EvaluateEscrowReleaseOptions {
  nowSeconds: number;
  history?: readonly PolicyHistoryEntry[];
  events?: EscrowPolicyEvents;
}

/**
 * Run all release gates for one escrow and return the combined decision.
 * Throws `PolicyEvaluationError` when the policy or intent is malformed.
 */
export function evaluateEscrowRelease(
  escrow: EscrowRecord,
  policy: PolicyDocument | unknown,
  intent: PolicyIntent | unknown,
  options: EvaluateEscrowReleaseOptions,
): EscrowPolicyDecision {
  const events = options.events ?? createEscrowPolicyEvents();
  const bindingViolations: PolicyViolation[] = [];

  const amount = normalizeAmount(escrow.amountMinor);
  if (typeof escrow.escrowId !== 'string' || !ID.test(escrow.escrowId) || amount === null || !CURRENCY.test(escrow.currency) || !ID.test(escrow.recipient)) {
    events.emit({ name: 'escrow_policy.invalid', reason: 'invalid_escrow' });
    throw new Error('escrow record is invalid');
  }
  if (!RELEASABLE_ESCROW_STATUSES.includes(escrow.status)) {
    bindingViolations.push({
      ruleId: 'escrow.status',
      code: 'ESCROW_NOT_RELEASABLE',
      message: `escrow status ${escrow.status} cannot be released`,
    });
  }
  if (!Number.isSafeInteger(escrow.deadline) || escrow.deadline < 0) {
    events.emit({ name: 'escrow_policy.invalid', escrowId: escrow.escrowId, reason: 'invalid_deadline' });
    throw new Error('escrow deadline is invalid');
  }
  if (options.nowSeconds > escrow.deadline) {
    bindingViolations.push({ ruleId: 'escrow.deadline', code: 'ESCROW_EXPIRED', message: `escrow expired at ${escrow.deadline}` });
  }

  let decision: PolicyDecision;
  try {
    decision = evaluatePolicy(policy, intent, { nowSeconds: options.nowSeconds, history: options.history });
  } catch (err) {
    events.emit({ name: 'escrow_policy.invalid', escrowId: escrow.escrowId, reason: 'invalid_policy_or_intent' });
    throw err;
  }

  const parsedIntent = intent as PolicyIntent;
  if (parsedIntent.destination !== escrow.recipient) {
    bindingViolations.push({ ruleId: 'escrow.recipient', code: 'RECIPIENT_MISMATCH', message: 'intent destination does not match escrow recipient' });
  }
  if (String(parsedIntent.amountMinor) !== amount) {
    bindingViolations.push({ ruleId: 'escrow.amount', code: 'AMOUNT_MISMATCH', message: 'intent amount does not match escrow amount' });
  }
  if (parsedIntent.currency !== escrow.currency) {
    bindingViolations.push({ ruleId: 'escrow.currency', code: 'CURRENCY_MISMATCH', message: 'intent currency does not match escrow currency' });
  }

  const violations = [...bindingViolations, ...decision.violations];
  const releaseAllowed = bindingViolations.length === 0 && decision.allowed;
  if (releaseAllowed) {
    events.emit({ name: 'escrow_policy.allowed', escrowId: escrow.escrowId });
  } else {
    events.emit({
      name: 'escrow_policy.denied',
      escrowId: escrow.escrowId,
      violations: violations.map((violation) => `${violation.ruleId}:${violation.code}`),
    });
  }
  return { ...decision, allowed: releaseAllowed, escrowId: escrow.escrowId, bindingViolations, releaseAllowed };
}
