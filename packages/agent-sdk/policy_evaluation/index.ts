/**
 * Shared payment policy evaluator (#1766).
 *
 * This module is dependency free: it imports nothing, uses no Node built-ins,
 * no Web Crypto and no wall clock. All inputs and outputs are plain data and
 * bigint arithmetic, so the same file can run in the agent SDK, in the escrow
 * gate (contracts/escrow/policy_evaluation.ts) and in constrained no_std style
 * targets such as wasm.
 *
 * A policy is a versioned, ordered list of rules. Every rule is checked and
 * every violation is reported (no short circuit), so a caller gets the full
 * list in one pass. A malformed policy throws before evaluating: the engine
 * fails closed and never returns "allowed" for a policy it cannot understand.
 */

export const POLICY_ENGINE_VERSION = 1 as const;
export const MAX_POLICY_RULES = 64;
export const MAX_RULE_ID_LENGTH = 64;

export type PolicyRule =
  | { id: string; kind: 'max_amount'; amountMinor: bigint | string; currency?: string }
  | { id: string; kind: 'min_amount'; amountMinor: bigint | string }
  | { id: string; kind: 'allowed_currencies'; currencies: readonly string[] }
  | { id: string; kind: 'allowed_destinations'; destinations: readonly string[] }
  | { id: string; kind: 'time_window'; notBefore?: number; notAfter?: number }
  | { id: string; kind: 'velocity'; maxCount: number; windowSeconds: number };

export interface PolicyDocument {
  version: number;
  rules: readonly PolicyRule[];
}

export interface PolicyIntent {
  paymentId: string;
  amountMinor: bigint | string;
  currency: string;
  destination: string;
  createdAt: number;
}

export interface PolicyHistoryEntry {
  at: number;
  destination?: string;
}

export interface PolicyViolation {
  ruleId: string;
  code: string;
  message: string;
}

export interface PolicyDecision {
  allowed: boolean;
  policyVersion: number;
  paymentId: string;
  evaluatedAt: number;
  checkedRules: number;
  violations: PolicyViolation[];
}

export type PolicyEvaluationErrorCode = 'INVALID_POLICY' | 'INVALID_INTENT';

export class PolicyEvaluationError extends Error {
  readonly code: PolicyEvaluationErrorCode;

  constructor(code: PolicyEvaluationErrorCode, message: string) {
    super(message);
    this.name = 'PolicyEvaluationError';
    this.code = code;
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;
const UINT = /^(0|[1-9][0-9]{0,37})$/;
const RULE_KINDS = new Set(['max_amount', 'min_amount', 'allowed_currencies', 'allowed_destinations', 'time_window', 'velocity']);

function invalidPolicy(message: string): never {
  throw new PolicyEvaluationError('INVALID_POLICY', message);
}

function invalidIntent(message: string): never {
  throw new PolicyEvaluationError('INVALID_INTENT', message);
}

function toMinor(value: unknown, name: string, fail: (message: string) => never): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) fail(`${name} must not be negative`);
    return value;
  }
  if (typeof value !== 'string' || !UINT.test(value)) fail(`${name} must be a non-negative integer string in minor units`);
  return BigInt(value);
}

function validateRule(rule: unknown, index: number, seen: Set<string>): PolicyRule {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) invalidPolicy(`rule ${index} must be an object`);
  const candidate = rule as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !RULE_ID.test(candidate.id)) invalidPolicy(`rule ${index} has an invalid id`);
  if (seen.has(candidate.id)) invalidPolicy(`rule id ${candidate.id} is duplicated`);
  seen.add(candidate.id);
  if (typeof candidate.kind !== 'string' || !RULE_KINDS.has(candidate.kind)) {
    invalidPolicy(`rule ${candidate.id} has an unknown kind`);
  }

  switch (candidate.kind) {
    case 'max_amount': {
      const amountMinor = toMinor(candidate.amountMinor, 'max_amount.amountMinor', invalidPolicy);
      if (candidate.currency !== undefined && (typeof candidate.currency !== 'string' || !CURRENCY.test(candidate.currency))) {
        invalidPolicy(`rule ${candidate.id} has an invalid currency`);
      }
      return {
        id: candidate.id,
        kind: 'max_amount',
        amountMinor,
        ...(typeof candidate.currency === 'string' ? { currency: candidate.currency } : {}),
      };
    }
    case 'min_amount':
      return { id: candidate.id, kind: 'min_amount', amountMinor: toMinor(candidate.amountMinor, 'min_amount.amountMinor', invalidPolicy) };
    case 'allowed_currencies': {
      const currencies = candidate.currencies;
      if (!Array.isArray(currencies) || currencies.length === 0 || currencies.length > 16) {
        invalidPolicy(`rule ${candidate.id} needs 1-16 currencies`);
      }
      for (const currency of currencies) {
        if (typeof currency !== 'string' || !CURRENCY.test(currency)) invalidPolicy(`rule ${candidate.id} has an invalid currency`);
      }
      return { id: candidate.id, kind: 'allowed_currencies', currencies: [...(currencies as string[])] };
    }
    case 'allowed_destinations': {
      const destinations = candidate.destinations;
      if (!Array.isArray(destinations) || destinations.length === 0 || destinations.length > 64) {
        invalidPolicy(`rule ${candidate.id} needs 1-64 destinations`);
      }
      for (const destination of destinations) {
        if (typeof destination !== 'string' || !ID.test(destination)) {
          invalidPolicy(`rule ${candidate.id} has an invalid destination`);
        }
      }
      return { id: candidate.id, kind: 'allowed_destinations', destinations: [...(destinations as string[])] };
    }
    case 'time_window': {
      const { notBefore, notAfter } = candidate;
      if (notBefore === undefined && notAfter === undefined) invalidPolicy(`rule ${candidate.id} needs notBefore or notAfter`);
      for (const [name, value] of [['notBefore', notBefore], ['notAfter', notAfter]] as const) {
        if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
          invalidPolicy(`rule ${candidate.id}.${name} must be a unix timestamp in seconds`);
        }
      }
      if (typeof notBefore === 'number' && typeof notAfter === 'number' && notAfter <= notBefore) {
        invalidPolicy(`rule ${candidate.id}: notAfter must be after notBefore`);
      }
      return {
        id: candidate.id,
        kind: 'time_window',
        ...(typeof notBefore === 'number' ? { notBefore } : {}),
        ...(typeof notAfter === 'number' ? { notAfter } : {}),
      };
    }
    case 'velocity': {
      const maxCount = candidate.maxCount;
      const windowSeconds = candidate.windowSeconds;
      if (typeof maxCount !== 'number' || !Number.isSafeInteger(maxCount) || maxCount < 1) {
        invalidPolicy(`rule ${candidate.id}.maxCount must be a positive integer`);
      }
      if (typeof windowSeconds !== 'number' || !Number.isSafeInteger(windowSeconds) || windowSeconds < 1) {
        invalidPolicy(`rule ${candidate.id}.windowSeconds must be a positive integer`);
      }
      return { id: candidate.id, kind: 'velocity', maxCount, windowSeconds };
    }
    default:
      return invalidPolicy(`rule ${candidate.id} has an unknown kind`);
  }
}

export function validatePolicy(policy: unknown): PolicyDocument {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) invalidPolicy('policy must be an object');
  const { version, rules } = policy as { version?: unknown; rules?: unknown };
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    invalidPolicy('policy version must be a positive integer');
  }
  if (!Array.isArray(rules) || rules.length > MAX_POLICY_RULES) {
    invalidPolicy(`policy rules must be an array of at most ${MAX_POLICY_RULES} entries`);
  }
  const seen = new Set<string>();
  return { version, rules: rules.map((rule, index) => validateRule(rule, index, seen)) };
}

function validateIntent(intent: unknown): { paymentId: string; amountMinor: bigint; currency: string; destination: string; createdAt: number } {
  if (typeof intent !== 'object' || intent === null || Array.isArray(intent)) invalidIntent('intent must be an object');
  const candidate = intent as Record<string, unknown>;
  if (typeof candidate.paymentId !== 'string' || !ID.test(candidate.paymentId)) invalidIntent('paymentId is invalid');
  if (typeof candidate.currency !== 'string' || !CURRENCY.test(candidate.currency)) invalidIntent('currency must be a 3-letter uppercase code');
  if (typeof candidate.destination !== 'string' || !ID.test(candidate.destination)) invalidIntent('destination is invalid');
  if (typeof candidate.createdAt !== 'number' || !Number.isSafeInteger(candidate.createdAt) || candidate.createdAt < 0) {
    invalidIntent('createdAt must be a unix timestamp in seconds');
  }
  return {
    paymentId: candidate.paymentId,
    amountMinor: toMinor(candidate.amountMinor, 'amountMinor', invalidIntent),
    currency: candidate.currency,
    destination: candidate.destination,
    createdAt: candidate.createdAt,
  };
}

export interface EvaluatePolicyOptions {
  /** Evaluation time in unix seconds. */
  nowSeconds: number;
  /** Recent payment attempts for velocity rules. */
  history?: readonly PolicyHistoryEntry[];
}

/** Evaluate every rule and return all violations in rule order. */
export function evaluatePolicy(
  policy: unknown,
  intent: PolicyIntent | unknown,
  options: EvaluatePolicyOptions,
): PolicyDecision {
  const parsedPolicy = validatePolicy(policy);
  const parsedIntent = validateIntent(intent);
  if (!options || typeof options !== 'object' || !Number.isSafeInteger(options.nowSeconds) || options.nowSeconds < 0) {
    throw new PolicyEvaluationError('INVALID_INTENT', 'nowSeconds must be a unix timestamp in seconds');
  }
  if (options.history !== undefined && !Array.isArray(options.history)) {
    throw new PolicyEvaluationError('INVALID_INTENT', 'history must be an array');
  }
  const history = (options.history ?? []).filter(
    (entry): entry is PolicyHistoryEntry =>
      typeof entry === 'object' && entry !== null && typeof entry.at === 'number' && Number.isSafeInteger(entry.at),
  );

  const violations: PolicyViolation[] = [];
  for (const rule of parsedPolicy.rules) {
    switch (rule.kind) {
      case 'max_amount': {
        const limit = toMinor(rule.amountMinor, 'amountMinor', invalidPolicy);
        if (rule.currency !== undefined && rule.currency !== parsedIntent.currency) break;
        if (parsedIntent.amountMinor > limit) {
          violations.push({
            ruleId: rule.id,
            code: 'AMOUNT_TOO_HIGH',
            message: `amount ${parsedIntent.amountMinor.toString()} exceeds limit ${limit.toString()}`,
          });
        }
        break;
      }
      case 'min_amount': {
        const floor = toMinor(rule.amountMinor, 'amountMinor', invalidPolicy);
        if (parsedIntent.amountMinor < floor) {
          violations.push({
            ruleId: rule.id,
            code: 'AMOUNT_TOO_LOW',
            message: `amount ${parsedIntent.amountMinor.toString()} is below minimum ${floor.toString()}`,
          });
        }
        break;
      }
      case 'allowed_currencies':
        if (!rule.currencies.includes(parsedIntent.currency)) {
          violations.push({ ruleId: rule.id, code: 'CURRENCY_NOT_ALLOWED', message: `currency ${parsedIntent.currency} is not allowed` });
        }
        break;
      case 'allowed_destinations':
        if (!rule.destinations.includes(parsedIntent.destination)) {
          violations.push({ ruleId: rule.id, code: 'DESTINATION_NOT_ALLOWED', message: 'destination is not allowed' });
        }
        break;
      case 'time_window':
        if (rule.notBefore !== undefined && options.nowSeconds < rule.notBefore) {
          violations.push({ ruleId: rule.id, code: 'NOT_YET_VALID', message: `policy is not valid before ${rule.notBefore}` });
        }
        if (rule.notAfter !== undefined && options.nowSeconds > rule.notAfter) {
          violations.push({ ruleId: rule.id, code: 'EXPIRED', message: `policy expired at ${rule.notAfter}` });
        }
        break;
      case 'velocity': {
        const windowStart = options.nowSeconds - rule.windowSeconds;
        const count = history.filter((entry) => entry.at > windowStart && entry.at <= options.nowSeconds).length;
        if (count >= rule.maxCount) {
          violations.push({
            ruleId: rule.id,
            code: 'VELOCITY_EXCEEDED',
            message: `${count} payments in the last ${rule.windowSeconds}s reached the limit of ${rule.maxCount}`,
          });
        }
        break;
      }
    }
  }

  return {
    allowed: violations.length === 0,
    policyVersion: parsedPolicy.version,
    paymentId: parsedIntent.paymentId,
    evaluatedAt: options.nowSeconds,
    checkedRules: parsedPolicy.rules.length,
    violations,
  };
}
