/**
 * Batch payout fraud signal contract with graceful degradation (Issue #1712).
 *
 * TypeScript contract counterpart to `ml-service/app/fraud_signal/__init__.py`.
 * Recomputes decisions from provider readings (never trusts caller-supplied
 * decisions) and degrades safely when ML or external signal providers time out,
 * return partial/malformed data, or trip their circuit breaker.
 */

export const FRAUD_SIGNAL_FORMAT = 'agenticpay.batch-payout.fraud-signal/v1' as const;

export const MAX_FRAUD_BATCH_SIZE = 500;

export type DegradationMode = 'full' | 'partial' | 'heuristic_fallback' | 'fail_safe_review';
export type ProviderStatus = 'ok' | 'timeout' | 'error' | 'circuit_open' | 'invalid_score';
export type FraudDecision = 'approve' | 'review' | 'block';

export interface ProviderSignalReading {
  providerId: string;
  status: ProviderStatus;
  weight: number;
  required?: boolean;
  score?: number | null;
  latencyMs?: number;
  error?: string | null;
}

export interface BatchPayoutFraudItem {
  itemId: string;
  tenantId: string;
  recipientId: string;
  amountUsd: number;
  velocity1h?: number;
  accountAgeDays?: number;
  newBeneficiary?: boolean;
  countryRiskScore?: number;
  readings?: readonly ProviderSignalReading[];
  correlationId?: string;
  traceId?: string;
}

export interface FraudDegradationPolicy {
  reviewThreshold: number;
  blockThreshold: number;
  minCoverageRatio: number;
  partialUncertaintyUplift: number;
  highValueReviewThresholdUsd: number;
  allowHeuristicFallback: boolean;
}

export const DEFAULT_FRAUD_DEGRADATION_POLICY: Readonly<FraudDegradationPolicy> = Object.freeze({
  reviewThreshold: 0.45,
  blockThreshold: 0.80,
  minCoverageRatio: 0.50,
  partialUncertaintyUplift: 0.08,
  highValueReviewThresholdUsd: 10_000,
  allowHeuristicFallback: true,
});

export interface ItemFraudSignalResult {
  itemId: string;
  riskScore: number;
  confidence: number;
  decision: FraudDecision;
  mode: DegradationMode;
  degradedProviders: string[];
  warnings: string[];
}

export interface BatchFraudSignalContractResult {
  format: typeof FRAUD_SIGNAL_FORMAT;
  batchId: string;
  decision: FraudDecision;
  mode: DegradationMode;
  degradedItemCount: number;
  healthyProviderRatio: number;
  items: ItemFraudSignalResult[];
  warnings: string[];
  correlationId?: string;
  traceId?: string;
}

export interface FraudSignalTelemetryEvent {
  event:
    | 'fraud_signal.batch_evaluated'
    | 'fraud_signal.item_degraded'
    | 'fraud_signal.gate_fallback'
    | 'fraud_signal.gate_circuit_opened'
    | 'fraud_signal.gate_circuit_closed';
  batchId: string;
  itemId?: string;
  mode: DegradationMode;
  decision?: FraudDecision;
  degradedProviders?: string[];
  reason?: string;
  latencyMs?: number;
  correlationId?: string;
  traceId?: string;
}

export interface FraudSignalMetrics {
  batchesEvaluated: number;
  itemsEvaluated: number;
  fullItems: number;
  partialItems: number;
  heuristicFallbackItems: number;
  failSafeReviewItems: number;
  gateFallbacks: number;
  circuitOpens: number;
}

const VALID_PROVIDER_STATUSES: ReadonlySet<ProviderStatus> = new Set([
  'ok',
  'timeout',
  'error',
  'circuit_open',
  'invalid_score',
]);

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function classifyDecision(score: number, policy: FraudDegradationPolicy): FraudDecision {
  if (score >= policy.blockThreshold) return 'block';
  if (score >= policy.reviewThreshold) return 'review';
  return 'approve';
}

/** Deterministic local heuristic matching `compute_heuristic_score` in ml-service. */
export function computeLocalHeuristicScore(item: Pick<
  BatchPayoutFraudItem,
  'amountUsd' | 'velocity1h' | 'accountAgeDays' | 'newBeneficiary' | 'countryRiskScore'
>): number {
  let score = 0.1;
  if (item.amountUsd >= 25_000) score += 0.3;
  else if (item.amountUsd >= 10_000) score += 0.2;
  else if (item.amountUsd >= 2_500) score += 0.1;

  const velocity = item.velocity1h ?? 0;
  if (velocity >= 10) score += 0.25;
  else if (velocity >= 4) score += 0.12;

  const accountAge = item.accountAgeDays ?? 365;
  if (accountAge < 7) score += 0.2;
  else if (accountAge < 30) score += 0.1;

  if (item.newBeneficiary) score += 0.12;

  const countryRisk = clamp01(item.countryRiskScore ?? 0);
  score += countryRisk * 0.2;
  return round4(clamp01(score));
}

function validateItem(item: BatchPayoutFraudItem): void {
  if (!item || typeof item.itemId !== 'string' || !item.itemId.trim()) {
    throw new Error('invalid payout itemId');
  }
  if (typeof item.tenantId !== 'string' || !item.tenantId.trim()) {
    throw new Error(`payout item ${item.itemId} is missing tenantId`);
  }
  if (typeof item.recipientId !== 'string' || !item.recipientId.trim()) {
    throw new Error(`payout item ${item.itemId} is missing recipientId`);
  }
  if (typeof item.amountUsd !== 'number' || !Number.isFinite(item.amountUsd) || item.amountUsd < 0) {
    throw new Error(`payout item ${item.itemId} has invalid amountUsd`);
  }
  if (item.countryRiskScore !== undefined && (!Number.isFinite(item.countryRiskScore) || item.countryRiskScore < 0 || item.countryRiskScore > 1)) {
    throw new Error(`payout item ${item.itemId} has invalid countryRiskScore`);
  }
}

/** Recompute an item's fraud decision from provider readings with graceful degradation. */
export function decideItemFraudSignal(
  item: BatchPayoutFraudItem,
  policyOverrides?: Partial<FraudDegradationPolicy>,
): ItemFraudSignalResult {
  validateItem(item);
  const policy: FraudDegradationPolicy = { ...DEFAULT_FRAUD_DEGRADATION_POLICY, ...policyOverrides };
  const readings = item.readings ?? [];
  const warnings: string[] = [];
  const degradedProviders: string[] = [];

  let totalWeight = 0;
  let healthyWeight = 0;
  let weightedScoreSum = 0;
  let requiredFailed = false;
  let healthyCount = 0;

  const seenProviders = new Set<string>();
  for (const reading of readings) {
    if (!reading || typeof reading.providerId !== 'string' || !reading.providerId.trim()) {
      throw new Error(`payout item ${item.itemId} contains invalid provider reading`);
    }
    if (seenProviders.has(reading.providerId)) {
      throw new Error(`payout item ${item.itemId} contains duplicate provider ${reading.providerId}`);
    }
    seenProviders.add(reading.providerId);

    if (typeof reading.weight !== 'number' || !Number.isFinite(reading.weight) || reading.weight <= 0) {
      throw new Error(`payout item ${item.itemId} provider ${reading.providerId} has invalid weight`);
    }
    totalWeight += reading.weight;

    const validStatus = VALID_PROVIDER_STATUSES.has(reading.status);
    const validScore =
      reading.status === 'ok' &&
      typeof reading.score === 'number' &&
      Number.isFinite(reading.score) &&
      reading.score >= 0 &&
      reading.score <= 1;

    if (validStatus && validScore) {
      healthyCount += 1;
      healthyWeight += reading.weight;
      weightedScoreSum += (reading.score as number) * reading.weight;
    } else {
      const effectiveStatus = !validStatus ? 'error' : reading.status === 'ok' ? 'invalid_score' : reading.status;
      degradedProviders.push(reading.providerId);
      warnings.push(`provider:${reading.providerId}:${effectiveStatus}`);
      if (reading.required) {
        requiredFailed = true;
      }
    }
  }

  const coverageRatio = totalWeight > 0 ? healthyWeight / totalWeight : 0;
  let mode: DegradationMode;
  let riskScore: number;
  let confidence: number;
  let decision: FraudDecision;

  if (requiredFailed) {
    mode = 'fail_safe_review';
    const heuristic = computeLocalHeuristicScore(item);
    const healthyAvg = healthyWeight > 0 ? weightedScoreSum / healthyWeight : 0;
    riskScore = round4(Math.max(heuristic, healthyAvg, policy.reviewThreshold));
    confidence = round4(Math.min(0.4, coverageRatio * 0.4));
    decision = riskScore >= policy.blockThreshold ? 'block' : 'review';
    warnings.push('required_provider_unavailable:fail_safe_review');
  } else if (readings.length > 0 && healthyCount === readings.length) {
    mode = 'full';
    riskScore = round4(weightedScoreSum / healthyWeight);
    confidence = 1;
    decision = classifyDecision(riskScore, policy);
  } else if (healthyCount > 0 && coverageRatio >= policy.minCoverageRatio) {
    mode = 'partial';
    const baseScore = weightedScoreSum / healthyWeight;
    const uplift = policy.partialUncertaintyUplift * (1 - coverageRatio);
    riskScore = round4(clamp01(baseScore + uplift));
    confidence = round4(coverageRatio);
    decision = classifyDecision(riskScore, policy);
    if (decision === 'approve' && item.amountUsd >= policy.highValueReviewThresholdUsd) {
      decision = 'review';
      warnings.push('degraded_high_value_payout:escalated_to_review');
    }
  } else if (policy.allowHeuristicFallback) {
    mode = 'heuristic_fallback';
    riskScore = computeLocalHeuristicScore(item);
    confidence = 0.45;
    decision = classifyDecision(riskScore, policy);
    if (decision === 'approve' && item.amountUsd >= policy.highValueReviewThresholdUsd) {
      decision = 'review';
      warnings.push('degraded_high_value_payout:escalated_to_review');
    }
    warnings.push('heuristic_fallback_active');
  } else {
    mode = 'fail_safe_review';
    riskScore = round4(Math.max(computeLocalHeuristicScore(item), policy.reviewThreshold));
    confidence = 0;
    decision = riskScore >= policy.blockThreshold ? 'block' : 'review';
    warnings.push('heuristic_fallback_disabled:fail_safe_review');
  }

  return {
    itemId: item.itemId.trim(),
    riskScore,
    confidence,
    decision,
    mode,
    degradedProviders,
    warnings,
  };
}

const MODE_SEVERITY: Record<DegradationMode, number> = {
  full: 0,
  partial: 1,
  heuristic_fallback: 2,
  fail_safe_review: 3,
};

/** Evaluate a batch of payout items deterministically; caller decisions are never trusted. */
export function evaluateBatchFraudSignals(
  batchId: string,
  items: readonly BatchPayoutFraudItem[],
  options?: {
    policy?: Partial<FraudDegradationPolicy>;
    onEvent?: (event: FraudSignalTelemetryEvent) => void;
    correlationId?: string;
    traceId?: string;
  },
): BatchFraudSignalContractResult {
  if (
    typeof batchId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(batchId) ||
    items.length < 1 ||
    items.length > MAX_FRAUD_BATCH_SIZE
  ) {
    throw new Error('invalid fraud signal batch');
  }

  const seen = new Set<string>();
  const results: ItemFraudSignalResult[] = [];
  const batchWarnings: string[] = [];
  let worstMode: DegradationMode = 'full';
  let totalReadings = 0;
  let healthyReadings = 0;

  for (const item of items) {
    validateItem(item);
    const id = item.itemId.trim();
    if (seen.has(id)) {
      throw new Error(`duplicate payout item ${id}`);
    }
    seen.add(id);

    const itemResult = decideItemFraudSignal(item, options?.policy);
    results.push(itemResult);

    const itemReadings = item.readings ?? [];
    totalReadings += itemReadings.length;
    healthyReadings += itemReadings.length - itemResult.degradedProviders.length;

    if (MODE_SEVERITY[itemResult.mode] > MODE_SEVERITY[worstMode]) {
      worstMode = itemResult.mode;
    }
    if (itemResult.mode !== 'full') {
      options?.onEvent?.({
        event: 'fraud_signal.item_degraded',
        batchId,
        itemId: itemResult.itemId,
        mode: itemResult.mode,
        decision: itemResult.decision,
        degradedProviders: itemResult.degradedProviders,
        reason: itemResult.warnings[0],
        correlationId: item.correlationId ?? options.correlationId,
        traceId: item.traceId ?? options.traceId,
      });
    }
  }

  const decision: FraudDecision = results.some((r) => r.decision === 'block')
    ? 'block'
    : results.some((r) => r.decision === 'review')
      ? 'review'
      : 'approve';

  const degradedItemCount = results.filter((r) => r.mode !== 'full').length;
  const healthyProviderRatio = totalReadings > 0 ? round4(healthyReadings / totalReadings) : 0;

  if (degradedItemCount > 0) {
    batchWarnings.push(`degraded_items:${degradedItemCount}/${results.length}`);
  }

  options?.onEvent?.({
    event: 'fraud_signal.batch_evaluated',
    batchId,
    mode: worstMode,
    decision,
    reason: batchWarnings[0],
    correlationId: options.correlationId,
    traceId: options.traceId,
  });

  return {
    format: FRAUD_SIGNAL_FORMAT,
    batchId,
    decision,
    mode: worstMode,
    degradedItemCount,
    healthyProviderRatio,
    items: results,
    warnings: batchWarnings,
    correlationId: options?.correlationId,
    traceId: options?.traceId,
  };
}

export interface RemoteFraudSignalClient {
  fetchReadings(
    batchId: string,
    items: readonly BatchPayoutFraudItem[],
  ): Promise<Record<string, readonly ProviderSignalReading[]>>;
}

export interface FraudSignalBatchGateOptions {
  client?: RemoteFraudSignalClient;
  policy?: Partial<FraudDegradationPolicy>;
  timeoutMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  now?: () => number;
  onEvent?: (event: FraudSignalTelemetryEvent) => void;
}

/**
 * Stateful batch payout gate that fetches fraud signals from the ML service
 * with timeout isolation, circuit breaking, heuristic fallback, and metrics.
 */
export class FraudSignalBatchGate {
  private readonly client?: RemoteFraudSignalClient;
  private readonly policy?: Partial<FraudDegradationPolicy>;
  private readonly timeoutMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitCooldownMs: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: FraudSignalTelemetryEvent) => void;

  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;
  private readonly metrics: FraudSignalMetrics = {
    batchesEvaluated: 0,
    itemsEvaluated: 0,
    fullItems: 0,
    partialItems: 0,
    heuristicFallbackItems: 0,
    failSafeReviewItems: 0,
    gateFallbacks: 0,
    circuitOpens: 0,
  };

  constructor(options: FraudSignalBatchGateOptions = {}) {
    this.client = options.client;
    this.policy = options.policy;
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.circuitFailureThreshold = options.circuitFailureThreshold ?? 3;
    this.circuitCooldownMs = options.circuitCooldownMs ?? 30_000;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
  }

  get isCircuitOpen(): boolean {
    if (this.circuitOpenedAt === null) return false;
    return this.now() - this.circuitOpenedAt < this.circuitCooldownMs;
  }

  getMetrics(): FraudSignalMetrics {
    return { ...this.metrics };
  }

  async evaluateBatch(
    batchId: string,
    items: readonly BatchPayoutFraudItem[],
    meta?: { correlationId?: string; traceId?: string },
  ): Promise<BatchFraudSignalContractResult> {
    const started = this.now();
    let enrichedItems: BatchPayoutFraudItem[] = items.map((item) => ({ ...item }));

    if (this.client) {
      if (this.isCircuitOpen) {
        this.metrics.gateFallbacks += 1;
        this.onEvent?.({
          event: 'fraud_signal.gate_fallback',
          batchId,
          mode: 'heuristic_fallback',
          reason: 'ml_service_circuit_open',
          correlationId: meta?.correlationId,
          traceId: meta?.traceId,
        });
      } else {
        try {
          const remoteMap = await this.fetchWithTimeout(batchId, items);
          const wasOpened = this.circuitOpenedAt !== null;
          this.consecutiveFailures = 0;
          this.circuitOpenedAt = null;
          if (wasOpened) {
            this.onEvent?.({
              event: 'fraud_signal.gate_circuit_closed',
              batchId,
              mode: 'full',
              reason: 'ml_service_recovered',
              latencyMs: Math.max(0, this.now() - started),
              correlationId: meta?.correlationId,
              traceId: meta?.traceId,
            });
          }
          enrichedItems = items.map((item) => ({
            ...item,
            readings: remoteMap[item.itemId] ?? item.readings ?? [],
          }));
        } catch (err) {
          this.metrics.gateFallbacks += 1;
          this.consecutiveFailures += 1;
          const reason = err instanceof Error ? err.message : 'ml_service_error';
          if (this.consecutiveFailures >= this.circuitFailureThreshold) {
            const newlyOpened = this.circuitOpenedAt === null || !this.isCircuitOpen;
            this.circuitOpenedAt = this.now();
            if (newlyOpened) {
              this.metrics.circuitOpens += 1;
              this.onEvent?.({
                event: 'fraud_signal.gate_circuit_opened',
                batchId,
                mode: 'heuristic_fallback',
                reason,
                correlationId: meta?.correlationId,
                traceId: meta?.traceId,
              });
            }
          }
          this.onEvent?.({
            event: 'fraud_signal.gate_fallback',
            batchId,
            mode: 'heuristic_fallback',
            reason,
            latencyMs: Math.max(0, this.now() - started),
            correlationId: meta?.correlationId,
            traceId: meta?.traceId,
          });
        }
      }
    }

    const result = evaluateBatchFraudSignals(batchId, enrichedItems, {
      policy: this.policy,
      onEvent: this.onEvent,
      correlationId: meta?.correlationId,
      traceId: meta?.traceId,
    });

    this.metrics.batchesEvaluated += 1;
    this.metrics.itemsEvaluated += result.items.length;
    for (const item of result.items) {
      if (item.mode === 'full') this.metrics.fullItems += 1;
      else if (item.mode === 'partial') this.metrics.partialItems += 1;
      else if (item.mode === 'heuristic_fallback') this.metrics.heuristicFallbackItems += 1;
      else this.metrics.failSafeReviewItems += 1;
    }

    return result;
  }

  private fetchWithTimeout(
    batchId: string,
    items: readonly BatchPayoutFraudItem[],
  ): Promise<Record<string, readonly ProviderSignalReading[]>> {
    if (!this.client) return Promise.resolve({});
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`ml_service_timeout_${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this.client!.fetchReadings(batchId, items).then(
        (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}
