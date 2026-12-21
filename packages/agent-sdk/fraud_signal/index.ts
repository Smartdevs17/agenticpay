/**
 * Fraud signal: one reviewable definition (#1787).
 *
 * Signals reach AgenticPay in two shapes today: the risk service's
 * `{ confidence: 0..1, observedAt: ISO string }` and the receipt shape
 * `{ signalId, confidenceBps: 0..10000, observedAt: unix seconds }`. This module
 * owns the vocabulary (categories, severities), turns either shape into one
 * normalised record, and decides the recommended action. Callers such as the
 * mobile screen render the result instead of re-validating on their own.
 *
 * Normalisation never throws on bad input: it returns every problem it found,
 * so a reviewer sees the whole picture in one pass.
 */

export const FRAUD_SIGNAL_CATEGORIES = [
  'velocity',
  'device',
  'location',
  'identity',
  'behavior',
] as const;

export const FRAUD_SIGNAL_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

export type FraudSignalCategory = (typeof FRAUD_SIGNAL_CATEGORIES)[number];
export type FraudSignalSeverity = (typeof FRAUD_SIGNAL_SEVERITIES)[number];
export type FraudSignalAction = 'monitor' | 'review' | 'block';

/** Longest id or transaction reference accepted, matching the receipt format. */
export const MAX_FRAUD_SIGNAL_ID_LENGTH = 128;

/** The single normalised form every consumer works from. */
export interface NormalisedFraudSignal {
  id: string;
  transactionId: string;
  category: FraudSignalCategory;
  severity: FraudSignalSeverity;
  /** Integer basis points, 0 to 10 000. */
  confidenceBps: number;
  /** UTC ISO-8601 with milliseconds. */
  observedAt: string;
  recommendedAction: FraudSignalAction;
}

export type FraudSignalField =
  | 'signal'
  | 'id'
  | 'transactionId'
  | 'category'
  | 'severity'
  | 'confidence'
  | 'observedAt';

export type FraudSignalIssueCode =
  | 'not_an_object'
  | 'missing'
  | 'too_long'
  | 'unknown_value'
  | 'out_of_range'
  | 'conflicting'
  | 'invalid_time';

export interface FraudSignalIssue {
  field: FraudSignalField;
  code: FraudSignalIssueCode;
  message: string;
}

export type FraudSignalResult =
  | { ok: true; signal: NormalisedFraudSignal }
  | { ok: false; issues: FraudSignalIssue[] };

/** Metrics and log hook. It receives categories and issue codes, never ids. */
export interface FraudSignalObserver {
  onNormalised?(event: {
    category: FraudSignalCategory;
    severity: FraudSignalSeverity;
    action: FraudSignalAction;
  }): void;
  onRejected?(event: { codes: FraudSignalIssueCode[]; fields: FraudSignalField[] }): void;
}

const ACTION_BY_SEVERITY: Readonly<Record<FraudSignalSeverity, FraudSignalAction>> = {
  low: 'monitor',
  medium: 'monitor',
  high: 'review',
  critical: 'block',
};

export function recommendedAction(severity: FraudSignalSeverity): FraudSignalAction {
  return ACTION_BY_SEVERITY[severity];
}

export function isFraudSignalCategory(value: unknown): value is FraudSignalCategory {
  return (FRAUD_SIGNAL_CATEGORIES as readonly unknown[]).includes(value);
}

export function isFraudSignalSeverity(value: unknown): value is FraudSignalSeverity {
  return (FRAUD_SIGNAL_SEVERITIES as readonly unknown[]).includes(value);
}

function readId(
  raw: Record<string, unknown>,
  field: 'id' | 'transactionId',
  aliases: readonly string[],
  issues: FraudSignalIssue[],
): string | undefined {
  const present = aliases.filter((name) => raw[name] !== undefined);
  if (present.length === 0) {
    issues.push({ field, code: 'missing', message: `${field} is required` });
    return undefined;
  }
  const values = present.map((name) => raw[name]);
  if (values.some((v) => v !== values[0])) {
    issues.push({ field, code: 'conflicting', message: `${present.join(' and ')} disagree` });
    return undefined;
  }
  const value = values[0];
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push({ field, code: 'missing', message: `${field} must be a non-empty string` });
    return undefined;
  }
  if (value.length > MAX_FRAUD_SIGNAL_ID_LENGTH) {
    issues.push({
      field,
      code: 'too_long',
      message: `${field} is longer than ${MAX_FRAUD_SIGNAL_ID_LENGTH} characters`,
    });
    return undefined;
  }
  return value;
}

function readConfidenceBps(raw: Record<string, unknown>, issues: FraudSignalIssue[]): number | undefined {
  const hasRatio = raw.confidence !== undefined;
  const hasBps = raw.confidenceBps !== undefined;
  if (!hasRatio && !hasBps) {
    issues.push({ field: 'confidence', code: 'missing', message: 'confidence or confidenceBps is required' });
    return undefined;
  }
  let fromRatio: number | undefined;
  if (hasRatio) {
    const v = raw.confidence;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      issues.push({ field: 'confidence', code: 'out_of_range', message: 'confidence must be a number from 0 to 1' });
      return undefined;
    }
    fromRatio = Math.round(v * 10_000);
  }
  let fromBps: number | undefined;
  if (hasBps) {
    const v = raw.confidenceBps;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 10_000) {
      issues.push({
        field: 'confidence',
        code: 'out_of_range',
        message: 'confidenceBps must be an integer from 0 to 10000',
      });
      return undefined;
    }
    fromBps = v;
  }
  if (fromRatio !== undefined && fromBps !== undefined && fromRatio !== fromBps) {
    issues.push({ field: 'confidence', code: 'conflicting', message: 'confidence and confidenceBps disagree' });
    return undefined;
  }
  return fromBps ?? fromRatio;
}

function readObservedAt(raw: Record<string, unknown>, issues: FraudSignalIssue[]): string | undefined {
  const v = raw.observedAt;
  if (v === undefined) {
    issues.push({ field: 'observedAt', code: 'missing', message: 'observedAt is required' });
    return undefined;
  }
  let ms: number;
  if (typeof v === 'number') {
    // The receipt format carries whole unix seconds.
    if (!Number.isSafeInteger(v) || v <= 0) {
      issues.push({ field: 'observedAt', code: 'invalid_time', message: 'observedAt seconds must be a positive integer' });
      return undefined;
    }
    ms = v * 1000;
  } else if (typeof v === 'string') {
    ms = Date.parse(v);
  } else {
    ms = Number.NaN;
  }
  if (!Number.isFinite(ms)) {
    issues.push({ field: 'observedAt', code: 'invalid_time', message: 'observedAt is not a valid time' });
    return undefined;
  }
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) {
    issues.push({ field: 'observedAt', code: 'invalid_time', message: 'observedAt is out of range' });
    return undefined;
  }
  return date.toISOString();
}

/**
 * Turns a raw signal in either supported shape into a normalised record, or
 * returns every issue found. `id` may be given as `id` or `signalId`; when both
 * are present they must agree, and the same holds for `confidence` and
 * `confidenceBps`.
 */
export function normaliseFraudSignal(input: unknown, observer: FraudSignalObserver = {}): FraudSignalResult {
  const issues: FraudSignalIssue[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    issues.push({ field: 'signal', code: 'not_an_object', message: 'fraud signal must be an object' });
    observer.onRejected?.({ codes: ['not_an_object'], fields: ['signal'] });
    return { ok: false, issues };
  }
  const raw = input as Record<string, unknown>;

  const id = readId(raw, 'id', ['id', 'signalId'], issues);
  const transactionId = readId(raw, 'transactionId', ['transactionId'], issues);

  let category: FraudSignalCategory | undefined;
  if (raw.category === undefined) {
    issues.push({ field: 'category', code: 'missing', message: 'category is required' });
  } else if (isFraudSignalCategory(raw.category)) {
    category = raw.category;
  } else {
    issues.push({ field: 'category', code: 'unknown_value', message: 'category is not a known fraud signal category' });
  }

  let severity: FraudSignalSeverity | undefined;
  if (raw.severity === undefined) {
    issues.push({ field: 'severity', code: 'missing', message: 'severity is required' });
  } else if (isFraudSignalSeverity(raw.severity)) {
    severity = raw.severity;
  } else {
    issues.push({ field: 'severity', code: 'unknown_value', message: 'severity is not a known severity' });
  }

  const confidenceBps = readConfidenceBps(raw, issues);
  const observedAt = readObservedAt(raw, issues);

  if (
    issues.length > 0 ||
    id === undefined ||
    transactionId === undefined ||
    category === undefined ||
    severity === undefined ||
    confidenceBps === undefined ||
    observedAt === undefined
  ) {
    observer.onRejected?.({ codes: issues.map((i) => i.code), fields: issues.map((i) => i.field) });
    return { ok: false, issues };
  }

  const signal: NormalisedFraudSignal = {
    id,
    transactionId,
    category,
    severity,
    confidenceBps,
    observedAt,
    recommendedAction: recommendedAction(severity),
  };
  observer.onNormalised?.({ category, severity, action: signal.recommendedAction });
  return { ok: true, signal };
}

/** Human label for a category, for display surfaces. */
export function fraudSignalCategoryLabel(category: FraudSignalCategory): string {
  return category.charAt(0).toUpperCase() + category.slice(1);
}
