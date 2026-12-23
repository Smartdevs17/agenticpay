/**
 * Multi-Provider Fraud Signal Aggregator with Partial-Failure Semantics (#1718).
 *
 * Evaluates payment/account transactions across multiple independent fraud signal
 * providers in parallel with per-provider timeouts, weighted scoring, quorum
 * thresholds, fail-closed critical provider gates, degraded partial-failure states,
 * and structured observability hooks.
 */

export type FraudDecision = 'allow' | 'review' | 'block';

export type FraudEvaluationMode = 'full' | 'degraded_partial' | 'fail_closed';

export interface FraudSignalInput {
  readonly transactionId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly ipAddress?: string;
  readonly deviceFingerprint?: string;
}

export interface ProviderFraudSignal {
  readonly score: number; // 0..100
  readonly flags: readonly string[];
  readonly confidence?: number; // 0..1
}

export interface FraudSignalProvider {
  readonly id: string;
  readonly weight: number;
  readonly critical?: boolean;
  readonly timeoutMs?: number;
  evaluate(input: FraudSignalInput): Promise<ProviderFraudSignal>;
}

export interface ProviderExecutionRecord {
  readonly providerId: string;
  readonly status: 'ok' | 'timeout' | 'error';
  readonly score: number | null;
  readonly flags: readonly string[];
  readonly latencyMs: number;
  readonly error?: string;
}

export interface FraudSignalReport {
  readonly transactionId: string;
  readonly tenantId: string;
  readonly mode: FraudEvaluationMode;
  readonly decision: FraudDecision;
  readonly compositeScore: number;
  readonly flags: readonly string[];
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly providers: readonly ProviderExecutionRecord[];
  readonly evaluatedAtMs: number;
}

export interface FraudTelemetryEvent {
  readonly type:
    | 'fraud_signal.evaluated'
    | 'fraud_signal.degraded'
    | 'fraud_signal.fail_closed';
  readonly transactionId: string;
  readonly tenantId: string;
  readonly mode: FraudEvaluationMode;
  readonly decision: FraudDecision;
  readonly compositeScore: number;
  readonly failedProviders: readonly string[];
}

export interface FraudEvaluatorOptions {
  readonly providers: readonly FraudSignalProvider[];
  readonly minQuorum?: number;
  readonly reviewThreshold?: number;
  readonly blockThreshold?: number;
  readonly partialFailurePenalty?: number;
  readonly defaultTimeoutMs?: number;
  readonly clock?: () => number;
  readonly onTelemetry?: (event: FraudTelemetryEvent) => void;
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class FraudSignalEvaluator {
  private readonly providers: readonly FraudSignalProvider[];
  private readonly minQuorum: number;
  private readonly reviewThreshold: number;
  private readonly blockThreshold: number;
  private readonly partialFailurePenalty: number;
  private readonly defaultTimeoutMs: number;
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: FraudTelemetryEvent) => void;

  constructor(options: FraudEvaluatorOptions) {
    if (!options.providers.length) {
      throw new Error('At least one FraudSignalProvider is required');
    }
    this.providers = options.providers;
    this.minQuorum = options.minQuorum ?? Math.max(1, Math.ceil(options.providers.length / 2));
    this.reviewThreshold = options.reviewThreshold ?? 50;
    this.blockThreshold = options.blockThreshold ?? 80;
    this.partialFailurePenalty = options.partialFailurePenalty ?? 10;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 500;
    this.clock = options.clock ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
  }

  async evaluate(input: FraudSignalInput): Promise<FraudSignalReport> {
    if (!input.transactionId.trim() || !input.tenantId.trim() || !input.actorId.trim()) {
      throw new Error('transactionId, tenantId, and actorId are required');
    }
    if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0) {
      throw new Error('amountMinor must be a non-negative integer');
    }

    const records = await Promise.all(
      this.providers.map(async (provider): Promise<ProviderExecutionRecord> => {
        const start = this.clock();
        const timeoutMs = provider.timeoutMs ?? this.defaultTimeoutMs;
        try {
          const sig = await runWithTimeout(provider.evaluate(input), timeoutMs);
          if (!Number.isFinite(sig.score) || sig.score < 0 || sig.score > 100) {
            throw new Error(`invalid score ${sig.score}`);
          }
          return {
            providerId: provider.id,
            status: 'ok',
            score: sig.score,
            flags: [...sig.flags],
            latencyMs: Math.max(0, this.clock() - start),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            providerId: provider.id,
            status: msg.startsWith('timeout after') ? 'timeout' : 'error',
            score: null,
            flags: [],
            latencyMs: Math.max(0, this.clock() - start),
            error: msg,
          };
        }
      }),
    );

    const succeeded = records.filter((r) => r.status === 'ok');
    const failed = records.filter((r) => r.status !== 'ok');
    const criticalFailed = this.providers.some(
      (p) => p.critical && failed.some((f) => f.providerId === p.id),
    );

    const flags = new Set<string>();
    for (const r of succeeded) {
      for (const fl of r.flags) flags.add(fl);
    }

    let mode: FraudEvaluationMode;
    let compositeScore: number;
    let decision: FraudDecision;

    if (criticalFailed || succeeded.length < this.minQuorum) {
      mode = 'fail_closed';
      compositeScore = 100;
      decision = 'block';
      flags.add(criticalFailed ? 'critical_provider_unavailable' : 'quorum_not_met');
    } else {
      let weightedSum = 0;
      let totalWeight = 0;
      for (const rec of succeeded) {
        const provider = this.providers.find((p) => p.id === rec.providerId);
        const w = Math.max(0.01, provider?.weight ?? 1);
        weightedSum += (rec.score ?? 0) * w;
        totalWeight += w;
      }
      const baseScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
      const penalty = failed.length > 0 ? this.partialFailurePenalty * failed.length : 0;
      compositeScore = Math.min(100, Math.round((baseScore + penalty) * 100) / 100);
      mode = failed.length > 0 ? 'degraded_partial' : 'full';

      if (failed.length > 0) {
        flags.add('partial_provider_failure');
      }

      if (compositeScore >= this.blockThreshold) {
        decision = 'block';
      } else if (compositeScore >= this.reviewThreshold || (mode === 'degraded_partial' && compositeScore >= this.reviewThreshold - 10)) {
        decision = 'review';
      } else {
        decision = 'allow';
      }
    }

    const report: FraudSignalReport = {
      transactionId: input.transactionId,
      tenantId: input.tenantId,
      mode,
      decision,
      compositeScore,
      flags: [...flags],
      succeededCount: succeeded.length,
      failedCount: failed.length,
      providers: records,
      evaluatedAtMs: this.clock(),
    };

    const type =
      mode === 'fail_closed'
        ? 'fraud_signal.fail_closed'
        : mode === 'degraded_partial'
          ? 'fraud_signal.degraded'
          : 'fraud_signal.evaluated';

    this.onTelemetry?.({
      type,
      transactionId: input.transactionId,
      tenantId: input.tenantId,
      mode,
      decision,
      compositeScore,
      failedProviders: failed.map((f) => f.providerId),
    });

    return report;
  }
}
