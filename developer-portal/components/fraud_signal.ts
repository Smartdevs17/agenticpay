/**
 * Developer Portal fraud signal view-model adapter for partial-failure diagnostics (#1718).
 */

import type {
  FraudDecision,
  FraudEvaluationMode,
  FraudSignalReport,
} from '../../backend/src/lib/fraud_signal/index';

export interface FraudSignalCardModel {
  readonly transactionId: string;
  readonly decision: FraudDecision;
  readonly mode: FraudEvaluationMode;
  readonly scoreLabel: string;
  readonly showPartialFailureBanner: boolean;
  readonly bannerMessage: string | null;
  readonly providerChips: ReadonlyArray<{
    readonly id: string;
    readonly state: 'ok' | 'timeout' | 'error';
    readonly detail: string;
  }>;
}

export function buildFraudSignalCardModel(report: FraudSignalReport): FraudSignalCardModel {
  const failedNames = report.providers
    .filter((p) => p.status !== 'ok')
    .map((p) => p.providerId);

  const showPartialFailureBanner = report.mode !== 'full';
  let bannerMessage: string | null = null;
  if (report.mode === 'fail_closed') {
    bannerMessage = `Fail-closed block triggered: unavailable providers (${failedNames.join(', ') || 'quorum not met'}).`;
  } else if (report.mode === 'degraded_partial') {
    bannerMessage = `Degraded evaluation: ${failedNames.length} provider(s) unavailable (${failedNames.join(', ')}). Risk penalty applied.`;
  }

  return {
    transactionId: report.transactionId,
    decision: report.decision,
    mode: report.mode,
    scoreLabel: `${report.compositeScore.toFixed(0)} / 100`,
    showPartialFailureBanner,
    bannerMessage,
    providerChips: report.providers.map((p) => ({
      id: p.providerId,
      state: p.status,
      detail: p.status === 'ok' ? `score=${p.score}` : (p.error ?? p.status),
    })),
  };
}
