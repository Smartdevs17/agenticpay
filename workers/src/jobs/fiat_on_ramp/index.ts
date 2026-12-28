/**
 * Fiat on-ramp job for high-volume tenants (Issue #1720).
 *
 * Provides tiered velocity & volume controls, exact integer minor-unit fee and
 * BigInt crypto-asset conversion, multi-provider rail routing with automatic
 * failover & circuit breakers, idempotent single/batch execution, structured
 * observability hooks, and immutable SHA-256 receipt-chain anchoring.
 */

import {
  FIAT_ON_RAMP_GENESIS_DIGEST,
  createFiatOnRampReceipt,
  verifyFiatOnRampReceiptChain,
  type FiatOnRampChainVerificationResult,
  type FiatOnRampRail,
  type FiatOnRampReceipt,
  type FiatOnRampTier,
} from '../../../../contracts/receipt_chain/fiat_on_ramp';

export type {
  FiatOnRampChainVerificationResult,
  FiatOnRampRail,
  FiatOnRampReceipt,
  FiatOnRampTier,
};

export interface TenantOnRampProfile {
  readonly tenantId: string;
  readonly tier: FiatOnRampTier;
  readonly minOrderMinor: number;
  readonly maxOrderMinor: number;
  readonly dailyVolumeLimitMinor: number;
  readonly maxOrdersPerMinute: number;
  /** Tenant fee override in basis points (100 bps = 1.00%). */
  readonly feeBps: number;
  readonly allowedRails: readonly FiatOnRampRail[];
  readonly kycVerified: boolean;
}

export interface FiatOnRampOrderInput {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly orderId: string;
  readonly fiatCurrency: string;
  readonly fiatAmountMinor: number;
  readonly assetCode: string;
  /** Number of decimal places for the target asset (default 6 for USDC/EURC, 7 for XLM). */
  readonly assetDecimals?: number;
  readonly rail: FiatOnRampRail;
  readonly destinationAddress: string;
  readonly correlationId?: string;
}

export interface ProviderQuote {
  readonly providerId: string;
  readonly fxRateMicros: number;
  readonly providerFeeBps: number;
  readonly estimatedSettlementSeconds: number;
}

export interface ProviderExecutionResult {
  readonly providerReference: string;
  readonly fxRateMicros: number;
  readonly settled: boolean;
}

export interface FiatOnRampProviderAdapter {
  readonly id: string;
  readonly priority: number;
  readonly supportedCurrencies: readonly string[];
  readonly supportedRails: readonly FiatOnRampRail[];
  readonly feeBps: number;
  quote(input: FiatOnRampOrderInput): Promise<ProviderQuote>;
  execute(
    input: FiatOnRampOrderInput,
    quote: ProviderQuote,
  ): Promise<ProviderExecutionResult>;
}

export interface FiatOnRampOrderSettlement {
  readonly orderId: string;
  readonly tenantId: string;
  readonly tenantTier: FiatOnRampTier;
  readonly provider: string;
  readonly providerReference: string;
  readonly rail: FiatOnRampRail;
  readonly fiatCurrency: string;
  readonly fiatAmountMinor: number;
  readonly feeMinor: number;
  readonly netFiatMinor: number;
  readonly assetCode: string;
  readonly assetAmountUnits: string;
  readonly fxRateMicros: number;
  readonly destinationAddress: string;
  readonly settledAtMs: number;
  readonly attempts: number;
}

export interface FiatOnRampOrderResult {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string;
  readonly deduplicated: boolean;
  readonly settlement?: FiatOnRampOrderSettlement;
  readonly receipt?: FiatOnRampReceipt;
  readonly error?: string;
}

export interface FiatOnRampBatchResult {
  readonly ok: boolean;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly deduplicated: number;
  readonly totalFiatMinor: number;
  readonly results: readonly FiatOnRampOrderResult[];
}

export type FiatOnRampTelemetryEventName =
  | 'fiat_on_ramp.settled'
  | 'fiat_on_ramp.deduplicated'
  | 'fiat_on_ramp.failover'
  | 'fiat_on_ramp.circuit_opened'
  | 'fiat_on_ramp.rejected'
  | 'fiat_on_ramp.batch_completed';

export interface FiatOnRampTelemetryEvent {
  readonly event: FiatOnRampTelemetryEventName;
  readonly timestampMs: number;
  readonly correlationId?: string;
  readonly tenantId: string;
  readonly orderId?: string;
  readonly provider?: string;
  readonly rail?: FiatOnRampRail;
  readonly code?: string;
  readonly latencyMs?: number;
  readonly fiatAmountMinor?: number;
}

export interface ProviderHealthSnapshot {
  readonly providerId: string;
  readonly circuitOpen: boolean;
  readonly consecutiveFailures: number;
  readonly totalSuccesses: number;
  readonly totalFailures: number;
  readonly reopenAtMs?: number;
}

export interface FiatOnRampMetrics {
  readonly totalRequests: number;
  readonly settledCount: number;
  readonly deduplicatedCount: number;
  readonly rejectedCount: number;
  readonly failoverCount: number;
  readonly circuitBreakerTrips: number;
  readonly totalFiatVolumeMinor: number;
  readonly totalFeesMinor: number;
  readonly providers: readonly ProviderHealthSnapshot[];
}

export interface FiatOnRampJobOptions {
  readonly providers: readonly FiatOnRampProviderAdapter[];
  readonly issuer?: string;
  readonly now?: () => number;
  readonly circuitBreakerThreshold?: number;
  readonly circuitBreakerCooldownMs?: number;
  readonly maxBatchSize?: number;
  readonly onEvent?: (event: FiatOnRampTelemetryEvent) => void;
}

const DEFAULT_TIER_CONFIGS: Readonly<
  Record<FiatOnRampTier, Omit<TenantOnRampProfile, 'tenantId' | 'kycVerified'>>
> = {
  standard: {
    tier: 'standard',
    minOrderMinor: 1_000, // $10.00
    maxOrderMinor: 500_000, // $5,000.00
    dailyVolumeLimitMinor: 2_500_000, // $25,000.00
    maxOrdersPerMinute: 10,
    feeBps: 120, // 1.20%
    allowedRails: ['card', 'ach_same_day', 'sepa_instant'],
  },
  growth: {
    tier: 'growth',
    minOrderMinor: 1_000,
    maxOrderMinor: 2_500_000, // $25,000.00
    dailyVolumeLimitMinor: 25_000_000, // $250,000.00
    maxOrdersPerMinute: 40,
    feeBps: 80, // 0.80%
    allowedRails: ['card', 'ach_same_day', 'sepa_instant', 'fps', 'fednow'],
  },
  enterprise: {
    tier: 'enterprise',
    minOrderMinor: 5_000,
    maxOrderMinor: 25_000_000, // $250,000.00
    dailyVolumeLimitMinor: 250_000_000, // $2,500,000.00
    maxOrdersPerMinute: 150,
    feeBps: 45, // 0.45%
    allowedRails: ['ach_same_day', 'sepa_instant', 'fps', 'fednow', 'wire', 'card'],
  },
  high_volume: {
    tier: 'high_volume',
    minOrderMinor: 10_000,
    maxOrderMinor: 100_000_000, // $1,000,000.00
    dailyVolumeLimitMinor: 1_000_000_000, // $10,000,000.00
    maxOrdersPerMinute: 600,
    feeBps: 25, // 0.25%
    allowedRails: ['fednow', 'sepa_instant', 'ach_same_day', 'fps', 'wire'],
  },
};

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const ASSET_CODE_RE = /^[A-Z0-9_-]{1,16}$/;
const DAY_MS = 24 * 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;

/**
 * Exact integer minor-unit fee calculation using basis points (10_000 bps = 100%)
 * with deterministic half-up rounding.
 */
export function computeFeeMinor(fiatAmountMinor: number, feeBps: number): number {
  if (!Number.isSafeInteger(fiatAmountMinor) || fiatAmountMinor < 0) {
    throw new RangeError('fiatAmountMinor must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    throw new RangeError('feeBps must be an integer in [0, 9999]');
  }
  if (fiatAmountMinor === 0 || feeBps === 0) return 0;
  return Math.floor((fiatAmountMinor * feeBps + 5_000) / 10_000);
}

/**
 * Exact BigInt conversion from net fiat minor units (assumed 2 decimal places)
 * into target digital asset base units using fxRateMicros (1_000_000 = 1.000000).
 *
 * Formula: floor(netFiatMinor * fxRateMicros * 10^assetDecimals / (100 * 1_000_000))
 */
export function computeAssetAmountUnits(
  netFiatMinor: number,
  fxRateMicros: number,
  assetDecimals = 6,
): string {
  if (!Number.isSafeInteger(netFiatMinor) || netFiatMinor <= 0) {
    throw new RangeError('netFiatMinor must be a positive safe integer');
  }
  if (!Number.isSafeInteger(fxRateMicros) || fxRateMicros <= 0) {
    throw new RangeError('fxRateMicros must be a positive safe integer');
  }
  if (!Number.isInteger(assetDecimals) || assetDecimals < 0 || assetDecimals > 18) {
    throw new RangeError('assetDecimals must be an integer in [0, 18]');
  }
  const scale = 10n ** BigInt(assetDecimals);
  const numerator = BigInt(netFiatMinor) * BigInt(fxRateMicros) * scale;
  const denominator = 100n * 1_000_000n;
  return (numerator / denominator).toString();
}

export function createDefaultTenantProfile(
  tenantId: string,
  tier: FiatOnRampTier = 'standard',
  kycVerified = true,
): TenantOnRampProfile {
  return {
    tenantId,
    kycVerified,
    ...DEFAULT_TIER_CONFIGS[tier],
  };
}

interface ProviderRuntimeState {
  consecutiveFailures: number;
  totalSuccesses: number;
  totalFailures: number;
  reopenAtMs: number;
}

interface VolumeEntry {
  timestampMs: number;
  amountMinor: number;
}

export class FiatOnRampJob {
  private readonly providers: readonly FiatOnRampProviderAdapter[];
  private readonly issuer: string;
  private readonly now: () => number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;
  private readonly maxBatchSize: number;
  private readonly onEvent?: (event: FiatOnRampTelemetryEvent) => void;

  private readonly profiles = new Map<string, TenantOnRampProfile>();
  private readonly idempotencyCache = new Map<string, FiatOnRampOrderResult>();
  private readonly receiptChains = new Map<string, FiatOnRampReceipt[]>();
  private readonly volumeLedger = new Map<string, VolumeEntry[]>();
  private readonly minuteWindow = new Map<string, number[]>();
  private readonly providerStates = new Map<string, ProviderRuntimeState>();

  private totalRequests = 0;
  private settledCount = 0;
  private deduplicatedCount = 0;
  private rejectedCount = 0;
  private failoverCount = 0;
  private circuitBreakerTrips = 0;
  private totalFiatVolumeMinor = 0;
  private totalFeesMinor = 0;
  private receiptSequence = 0;

  constructor(options: FiatOnRampJobOptions) {
    if (!options.providers || options.providers.length === 0) {
      throw new Error('At least one FiatOnRampProviderAdapter must be configured');
    }
    this.providers = [...options.providers].sort(
      (a, b) => a.priority - b.priority || a.feeBps - b.feeBps,
    );
    this.issuer = options.issuer ?? 'fiat-on-ramp-worker';
    this.now = options.now ?? (() => Date.now());
    this.circuitBreakerThreshold = options.circuitBreakerThreshold ?? 3;
    this.circuitBreakerCooldownMs = options.circuitBreakerCooldownMs ?? 60_000;
    this.maxBatchSize = options.maxBatchSize ?? 100;
    this.onEvent = options.onEvent;

    for (const p of this.providers) {
      this.providerStates.set(p.id, {
        consecutiveFailures: 0,
        totalSuccesses: 0,
        totalFailures: 0,
        reopenAtMs: 0,
      });
    }
  }

  registerTenantProfile(profile: TenantOnRampProfile): void {
    this.profiles.set(profile.tenantId, profile);
  }

  getTenantProfile(tenantId: string): TenantOnRampProfile {
    return this.profiles.get(tenantId) ?? createDefaultTenantProfile(tenantId, 'standard', true);
  }

  getTenantReceipts(tenantId: string): readonly FiatOnRampReceipt[] {
    return this.receiptChains.get(tenantId) ?? [];
  }

  async verifyTenantReceipts(tenantId: string): Promise<FiatOnRampChainVerificationResult> {
    return verifyFiatOnRampReceiptChain(this.getTenantReceipts(tenantId));
  }

  getMetrics(): FiatOnRampMetrics {
    const nowMs = this.now();
    const providers: ProviderHealthSnapshot[] = this.providers.map((p) => {
      const state = this.providerStates.get(p.id)!;
      const circuitOpen = state.reopenAtMs > nowMs;
      return {
        providerId: p.id,
        circuitOpen,
        consecutiveFailures: state.consecutiveFailures,
        totalSuccesses: state.totalSuccesses,
        totalFailures: state.totalFailures,
        ...(circuitOpen ? { reopenAtMs: state.reopenAtMs } : {}),
      };
    });
    return {
      totalRequests: this.totalRequests,
      settledCount: this.settledCount,
      deduplicatedCount: this.deduplicatedCount,
      rejectedCount: this.rejectedCount,
      failoverCount: this.failoverCount,
      circuitBreakerTrips: this.circuitBreakerTrips,
      totalFiatVolumeMinor: this.totalFiatVolumeMinor,
      totalFeesMinor: this.totalFeesMinor,
      providers,
    };
  }

  private emit(event: FiatOnRampTelemetryEvent): void {
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {
        // Telemetry hooks must never break settlement execution.
      }
    }
  }

  private reject(
    input: Partial<FiatOnRampOrderInput>,
    status: number,
    code: string,
    error: string,
    startedAtMs: number,
  ): FiatOnRampOrderResult {
    this.rejectedCount += 1;
    this.emit({
      event: 'fiat_on_ramp.rejected',
      timestampMs: this.now(),
      correlationId: input.correlationId,
      tenantId: input.tenantId ?? 'unknown',
      orderId: input.orderId,
      rail: input.rail,
      code,
      latencyMs: Math.max(0, this.now() - startedAtMs),
      fiatAmountMinor: input.fiatAmountMinor,
    });
    return { ok: false, status, code, deduplicated: false, error };
  }

  private validateOrderInput(input: FiatOnRampOrderInput): string | null {
    if (!input || typeof input !== 'object') return 'Order payload must be an object';
    if (!input.idempotencyKey || input.idempotencyKey.trim().length === 0) {
      return 'idempotencyKey is required';
    }
    if (!input.tenantId || input.tenantId.trim().length === 0) {
      return 'tenantId is required';
    }
    if (!input.orderId || input.orderId.trim().length === 0) {
      return 'orderId is required';
    }
    if (!ISO_CURRENCY_RE.test(input.fiatCurrency)) {
      return 'fiatCurrency must be a 3-letter uppercase ISO 4217 code';
    }
    if (!ASSET_CODE_RE.test(input.assetCode)) {
      return 'assetCode must be 1-16 uppercase alphanumeric characters';
    }
    if (!Number.isSafeInteger(input.fiatAmountMinor) || input.fiatAmountMinor <= 0) {
      return 'fiatAmountMinor must be a positive safe integer';
    }
    if (!input.destinationAddress || input.destinationAddress.trim().length === 0) {
      return 'destinationAddress is required';
    }
    return null;
  }

  private pruneAndCheckLimits(
    profile: TenantOnRampProfile,
    amountMinor: number,
    nowMs: number,
  ): { ok: true } | { ok: false; status: number; code: string; error: string } {
    if (!profile.kycVerified) {
      return {
        ok: false,
        status: 403,
        code: 'KYC_REQUIRED',
        error: `Tenant ${profile.tenantId} must complete KYC verification before fiat on-ramp`,
      };
    }
    if (profile.allowedRails.length === 0) {
      return {
        ok: false,
        status: 403,
        code: 'NO_ALLOWED_RAILS',
        error: `Tenant ${profile.tenantId} has no enabled fiat rails`,
      };
    }
    if (amountMinor < profile.minOrderMinor) {
      return {
        ok: false,
        status: 400,
        code: 'BELOW_MIN_ORDER',
        error: `Order amount ${amountMinor} is below tier minimum ${profile.minOrderMinor}`,
      };
    }
    if (amountMinor > profile.maxOrderMinor) {
      return {
        ok: false,
        status: 400,
        code: 'EXCEEDS_MAX_ORDER',
        error: `Order amount ${amountMinor} exceeds tier maximum ${profile.maxOrderMinor}`,
      };
    }

    const recentTimestamps = (this.minuteWindow.get(profile.tenantId) ?? []).filter(
      (ts) => nowMs - ts < MINUTE_MS,
    );
    this.minuteWindow.set(profile.tenantId, recentTimestamps);
    if (recentTimestamps.length >= profile.maxOrdersPerMinute) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        error: `Tenant ${profile.tenantId} exceeded ${profile.maxOrdersPerMinute} orders/min`,
      };
    }

    const recentVolume = (this.volumeLedger.get(profile.tenantId) ?? []).filter(
      (entry) => nowMs - entry.timestampMs < DAY_MS,
    );
    this.volumeLedger.set(profile.tenantId, recentVolume);
    const used24h = recentVolume.reduce((acc, entry) => acc + entry.amountMinor, 0);
    if (used24h + amountMinor > profile.dailyVolumeLimitMinor) {
      return {
        ok: false,
        status: 429,
        code: 'DAILY_VOLUME_LIMIT_EXCEEDED',
        error: `Order would exceed 24h volume limit (${used24h + amountMinor} > ${profile.dailyVolumeLimitMinor})`,
      };
    }

    return { ok: true };
  }

  private selectCandidates(
    currency: string,
    rail: FiatOnRampRail,
    nowMs: number,
  ): FiatOnRampProviderAdapter[] {
    return this.providers.filter((provider) => {
      if (!provider.supportedCurrencies.includes(currency)) return false;
      if (!provider.supportedRails.includes(rail)) return false;
      const state = this.providerStates.get(provider.id)!;
      if (state.reopenAtMs > nowMs) return false;
      return true;
    });
  }

  async submitOrder(input: FiatOnRampOrderInput): Promise<FiatOnRampOrderResult> {
    this.totalRequests += 1;
    const startedAtMs = this.now();

    const validationError = this.validateOrderInput(input);
    if (validationError) {
      return this.reject(input, 400, 'INVALID_INPUT', validationError, startedAtMs);
    }

    const cacheKey = `${input.tenantId}::${input.idempotencyKey}`;
    const cached = this.idempotencyCache.get(cacheKey);
    if (cached) {
      this.deduplicatedCount += 1;
      const dedupResult: FiatOnRampOrderResult = { ...cached, deduplicated: true };
      this.emit({
        event: 'fiat_on_ramp.deduplicated',
        timestampMs: this.now(),
        correlationId: input.correlationId,
        tenantId: input.tenantId,
        orderId: input.orderId,
        provider: cached.settlement?.provider,
        rail: input.rail,
        code: 'DEDUPLICATED',
        latencyMs: Math.max(0, this.now() - startedAtMs),
        fiatAmountMinor: input.fiatAmountMinor,
      });
      return dedupResult;
    }

    const profile = this.getTenantProfile(input.tenantId);
    if (!profile.allowedRails.includes(input.rail)) {
      return this.reject(
        input,
        403,
        'RAIL_NOT_ALLOWED',
        `Rail ${input.rail} is not enabled for tenant tier ${profile.tier}`,
        startedAtMs,
      );
    }

    const limitCheck = this.pruneAndCheckLimits(profile, input.fiatAmountMinor, startedAtMs);
    if (!limitCheck.ok) {
      return this.reject(input, limitCheck.status, limitCheck.code, limitCheck.error, startedAtMs);
    }

    const candidates = this.selectCandidates(input.fiatCurrency, input.rail, startedAtMs);
    if (candidates.length === 0) {
      return this.reject(
        input,
        503,
        'NO_AVAILABLE_PROVIDER',
        `No healthy provider supports ${input.fiatCurrency} on rail ${input.rail}`,
        startedAtMs,
      );
    }

    let lastError = 'Provider execution failed';
    let attempts = 0;

    for (let i = 0; i < candidates.length; i += 1) {
      const provider = candidates[i];
      const state = this.providerStates.get(provider.id)!;
      attempts += 1;

      try {
        const quote = await provider.quote(input);
        const exec = await provider.execute(input, quote);
        if (!exec.settled) {
          throw new Error(`Provider ${provider.id} returned unsettled response`);
        }

        // Provider succeeded — reset consecutive failure counter.
        state.consecutiveFailures = 0;
        state.reopenAtMs = 0;
        state.totalSuccesses += 1;

        const effectiveFeeBps = Math.min(profile.feeBps, quote.providerFeeBps);
        const feeMinor = computeFeeMinor(input.fiatAmountMinor, effectiveFeeBps);
        const netFiatMinor = input.fiatAmountMinor - feeMinor;
        const assetAmountUnits = computeAssetAmountUnits(
          netFiatMinor,
          exec.fxRateMicros,
          input.assetDecimals ?? 6,
        );

        const settledAtMs = this.now();
        const tenantChain = this.receiptChains.get(input.tenantId) ?? [];
        const prevDigest =
          tenantChain.length > 0
            ? tenantChain[tenantChain.length - 1].digest
            : FIAT_ON_RAMP_GENESIS_DIGEST;

        this.receiptSequence += 1;
        const receipt = await createFiatOnRampReceipt({
          receiptId: `for-rcpt-${this.receiptSequence}`,
          tenantId: input.tenantId,
          orderId: input.orderId,
          provider: provider.id,
          rail: input.rail,
          tenantTier: profile.tier,
          fiatCurrency: input.fiatCurrency,
          fiatAmountMinor: input.fiatAmountMinor,
          feeMinor,
          assetCode: input.assetCode,
          assetAmountUnits,
          fxRateMicros: exec.fxRateMicros,
          destinationAddress: input.destinationAddress,
          status: 'settled',
          prevDigest,
          issuedAt: settledAtMs,
          issuer: this.issuer,
        });

        tenantChain.push(receipt);
        this.receiptChains.set(input.tenantId, tenantChain);

        // Update velocity & volume trackers.
        const minuteHits = this.minuteWindow.get(input.tenantId) ?? [];
        minuteHits.push(settledAtMs);
        this.minuteWindow.set(input.tenantId, minuteHits);

        const volEntries = this.volumeLedger.get(input.tenantId) ?? [];
        volEntries.push({ timestampMs: settledAtMs, amountMinor: input.fiatAmountMinor });
        this.volumeLedger.set(input.tenantId, volEntries);

        this.settledCount += 1;
        this.totalFiatVolumeMinor += input.fiatAmountMinor;
        this.totalFeesMinor += feeMinor;

        const settlement: FiatOnRampOrderSettlement = {
          orderId: input.orderId,
          tenantId: input.tenantId,
          tenantTier: profile.tier,
          provider: provider.id,
          providerReference: exec.providerReference,
          rail: input.rail,
          fiatCurrency: input.fiatCurrency,
          fiatAmountMinor: input.fiatAmountMinor,
          feeMinor,
          netFiatMinor,
          assetCode: input.assetCode,
          assetAmountUnits,
          fxRateMicros: exec.fxRateMicros,
          destinationAddress: input.destinationAddress,
          settledAtMs,
          attempts,
        };

        const result: FiatOnRampOrderResult = {
          ok: true,
          status: 201,
          code: 'SETTLED',
          deduplicated: false,
          settlement,
          receipt,
        };
        this.idempotencyCache.set(cacheKey, result);

        this.emit({
          event: 'fiat_on_ramp.settled',
          timestampMs: settledAtMs,
          correlationId: input.correlationId,
          tenantId: input.tenantId,
          orderId: input.orderId,
          provider: provider.id,
          rail: input.rail,
          code: 'SETTLED',
          latencyMs: Math.max(0, settledAtMs - startedAtMs),
          fiatAmountMinor: input.fiatAmountMinor,
        });

        return result;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        state.consecutiveFailures += 1;
        state.totalFailures += 1;

        const nowMs = this.now();
        if (state.consecutiveFailures >= this.circuitBreakerThreshold) {
          state.reopenAtMs = nowMs + this.circuitBreakerCooldownMs;
          this.circuitBreakerTrips += 1;
          this.emit({
            event: 'fiat_on_ramp.circuit_opened',
            timestampMs: nowMs,
            correlationId: input.correlationId,
            tenantId: input.tenantId,
            orderId: input.orderId,
            provider: provider.id,
            rail: input.rail,
            code: 'CIRCUIT_OPENED',
          });
        }

        if (i + 1 < candidates.length) {
          this.failoverCount += 1;
          this.emit({
            event: 'fiat_on_ramp.failover',
            timestampMs: nowMs,
            correlationId: input.correlationId,
            tenantId: input.tenantId,
            orderId: input.orderId,
            provider: provider.id,
            rail: input.rail,
            code: 'PROVIDER_FAILOVER',
          });
        }
      }
    }

    return this.reject(
      input,
      502,
      'ALL_PROVIDERS_FAILED',
      `All ${candidates.length} provider(s) failed: ${lastError}`,
      startedAtMs,
    );
  }

  async submitBatch(
    orders: readonly FiatOnRampOrderInput[],
    correlationId?: string,
  ): Promise<FiatOnRampBatchResult> {
    if (!Array.isArray(orders) || orders.length === 0) {
      return {
        ok: false,
        total: 0,
        succeeded: 0,
        failed: 0,
        deduplicated: 0,
        totalFiatMinor: 0,
        results: [],
      };
    }
    if (orders.length > this.maxBatchSize) {
      throw new RangeError(`Batch size ${orders.length} exceeds limit ${this.maxBatchSize}`);
    }

    const startedAtMs = this.now();
    const results: FiatOnRampOrderResult[] = [];
    let succeeded = 0;
    let failed = 0;
    let deduplicated = 0;
    let totalFiatMinor = 0;

    for (const order of orders) {
      const res = await this.submitOrder(
        correlationId && !order.correlationId ? { ...order, correlationId } : order,
      );
      results.push(res);
      if (res.ok) {
        succeeded += 1;
        if (res.deduplicated) {
          deduplicated += 1;
        } else if (res.settlement) {
          totalFiatMinor += res.settlement.fiatAmountMinor;
        }
      } else {
        failed += 1;
      }
    }

    this.emit({
      event: 'fiat_on_ramp.batch_completed',
      timestampMs: this.now(),
      correlationId,
      tenantId: orders[0]?.tenantId ?? 'unknown',
      code: failed === 0 ? 'BATCH_OK' : 'BATCH_PARTIAL',
      latencyMs: Math.max(0, this.now() - startedAtMs),
      fiatAmountMinor: totalFiatMinor,
    });

    return {
      ok: failed === 0,
      total: orders.length,
      succeeded,
      failed,
      deduplicated,
      totalFiatMinor,
      results,
    };
  }
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

export function createFiatOnRampWorkerHandler(job: FiatOnRampJob) {
  return async function handleFiatOnRampRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const traceId = request.headers.get('X-Trace-Id') ?? `trace-${Date.now()}`;

    if (request.method === 'POST' && url.pathname === '/api/v1/fiat-on-ramp/orders') {
      let body: FiatOnRampOrderInput;
      try {
        body = (await request.json()) as FiatOnRampOrderInput;
      } catch {
        return jsonResponse(
          { ok: false, code: 'INVALID_JSON', error: 'Malformed JSON body' },
          400,
          { 'X-Trace-Id': traceId },
        );
      }
      const res = await job.submitOrder({ ...body, correlationId: body.correlationId ?? traceId });
      const headers: Record<string, string> = { 'X-Trace-Id': traceId };
      if (res.receipt) headers['X-Receipt-Digest'] = res.receipt.digest;
      if (res.settlement) headers['X-OnRamp-Provider'] = res.settlement.provider;
      return jsonResponse(res, res.status, headers);
    }

    if (request.method === 'POST' && url.pathname === '/api/v1/fiat-on-ramp/orders/batch') {
      let payload: { orders?: FiatOnRampOrderInput[] };
      try {
        payload = (await request.json()) as { orders?: FiatOnRampOrderInput[] };
      } catch {
        return jsonResponse(
          { ok: false, code: 'INVALID_JSON', error: 'Malformed JSON body' },
          400,
          { 'X-Trace-Id': traceId },
        );
      }
      if (!Array.isArray(payload.orders) || payload.orders.length === 0) {
        return jsonResponse(
          { ok: false, code: 'EMPTY_BATCH', error: 'orders must be a non-empty array' },
          400,
          { 'X-Trace-Id': traceId },
        );
      }
      try {
        const batch = await job.submitBatch(payload.orders, traceId);
        return jsonResponse(batch, batch.ok ? 201 : 207, { 'X-Trace-Id': traceId });
      } catch (err) {
        return jsonResponse(
          { ok: false, code: 'BATCH_LIMIT_EXCEEDED', error: (err as Error).message },
          400,
          { 'X-Trace-Id': traceId },
        );
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/v1/fiat-on-ramp/receipts') {
      const tenantId = url.searchParams.get('tenantId');
      if (!tenantId) {
        return jsonResponse(
          { ok: false, code: 'MISSING_TENANT_ID', error: 'tenantId query param is required' },
          400,
          { 'X-Trace-Id': traceId },
        );
      }
      const receipts = job.getTenantReceipts(tenantId);
      const verification = await job.verifyTenantReceipts(tenantId);
      return jsonResponse(
        { ok: true, tenantId, receipts, verification },
        200,
        { 'X-Trace-Id': traceId },
      );
    }

    if (request.method === 'GET' && url.pathname === '/api/v1/fiat-on-ramp/metrics') {
      return jsonResponse(
        { ok: true, metrics: job.getMetrics() },
        200,
        { 'X-Trace-Id': traceId },
      );
    }

    return jsonResponse(
      { ok: false, code: 'NOT_FOUND', error: `Unsupported route ${request.method} ${url.pathname}` },
      404,
      { 'X-Trace-Id': traceId },
    );
  };
}
