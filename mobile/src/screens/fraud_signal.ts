import {
  FRAUD_SIGNAL_CATEGORIES,
  fraudSignalCategoryLabel,
  normaliseFraudSignal,
  type FraudSignalAction,
  type FraudSignalCategory,
  type FraudSignalIssue,
  type FraudSignalObserver,
  type FraudSignalSeverity,
} from '../../../packages/agent-sdk/fraud_signal';

// The vocabulary and validation live in packages/agent-sdk/fraud_signal (#1787);
// this screen only turns a normalised signal into what it displays.
export { FRAUD_SIGNAL_CATEGORIES };
export type { FraudSignalCategory, FraudSignalSeverity };

export interface FraudSignalScreenModel {
  heading: string;
  transactionReference: string;
  categoryLabel: string;
  severity: FraudSignalSeverity;
  confidencePercent: number;
  observedAt: string;
  recommendedAction: FraudSignalAction;
}

export class FraudSignalError extends Error {
  constructor(
    message: string,
    readonly issues: readonly FraudSignalIssue[] = [],
  ) {
    super(message);
    this.name = 'FraudSignalError';
  }
}

export function createFraudSignalScreenModel(
  input: unknown,
  observer?: FraudSignalObserver,
): FraudSignalScreenModel {
  const result = normaliseFraudSignal(input, observer);
  if (!result.ok) {
    const message =
      result.issues[0]?.code === 'not_an_object'
        ? 'Fraud signal must be an object'
        : 'Fraud signal contains invalid fields';
    throw new FraudSignalError(message, result.issues);
  }
  const { signal } = result;
  return {
    heading: 'Potential fraud signal',
    transactionReference: signal.transactionId,
    categoryLabel: fraudSignalCategoryLabel(signal.category),
    severity: signal.severity,
    confidencePercent: Math.round(signal.confidenceBps / 100),
    observedAt: signal.observedAt,
    recommendedAction: signal.recommendedAction,
  };
}
