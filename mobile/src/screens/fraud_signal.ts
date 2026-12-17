export const FRAUD_SIGNAL_CATEGORIES = [
  'velocity',
  'device',
  'location',
  'identity',
  'behavior',
] as const;

export type FraudSignalCategory = (typeof FRAUD_SIGNAL_CATEGORIES)[number];
export type FraudSignalSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface FraudSignal {
  id: string;
  transactionId: string;
  category: FraudSignalCategory;
  severity: FraudSignalSeverity;
  confidence: number;
  observedAt: string;
}

export interface FraudSignalScreenModel {
  heading: string;
  transactionReference: string;
  categoryLabel: string;
  severity: FraudSignalSeverity;
  confidencePercent: number;
  observedAt: string;
  recommendedAction: 'monitor' | 'review' | 'block';
}

const SEVERITIES: readonly FraudSignalSeverity[] = ['low', 'medium', 'high', 'critical'];

export class FraudSignalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FraudSignalError';
  }
}

export function createFraudSignalScreenModel(input: unknown): FraudSignalScreenModel {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new FraudSignalError('Fraud signal must be an object');
  }
  const signal = input as Record<string, unknown>;
  if (
    typeof signal.id !== 'string' ||
    signal.id.length === 0 ||
    signal.id.length > 128 ||
    typeof signal.transactionId !== 'string' ||
    signal.transactionId.length === 0 ||
    signal.transactionId.length > 128 ||
    !FRAUD_SIGNAL_CATEGORIES.includes(signal.category as FraudSignalCategory) ||
    !SEVERITIES.includes(signal.severity as FraudSignalSeverity) ||
    typeof signal.confidence !== 'number' ||
    !Number.isFinite(signal.confidence) ||
    signal.confidence < 0 ||
    signal.confidence > 1 ||
    typeof signal.observedAt !== 'string' ||
    !Number.isFinite(Date.parse(signal.observedAt))
  ) {
    throw new FraudSignalError('Fraud signal contains invalid fields');
  }

  const severity = signal.severity as FraudSignalSeverity;
  const category = signal.category as FraudSignalCategory;
  const categoryLabel = category.charAt(0).toUpperCase() + category.slice(1);
  return {
    heading: 'Potential fraud signal',
    transactionReference: signal.transactionId,
    categoryLabel,
    severity,
    confidencePercent: Math.round((signal.confidence as number) * 100),
    observedAt: new Date(signal.observedAt).toISOString(),
    recommendedAction: severity === 'critical' ? 'block' : severity === 'high' ? 'review' : 'monitor',
  };
}
