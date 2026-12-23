/**
 * Fiat On-Ramp Rollout Worker for High-Volume Tenants (#1720).
 *
 * Manages tiered high-volume tenant fiat-to-USDC on-ramp jobs with daily/per-order
 * quota enforcement, chunked batching with bounded concurrency, provider failover,
 * idempotency keys, and structured observability metrics.
 */

export type TenantTier = 'standard' | 'high_volume' | 'enterprise';

export type OnRampJobStatus = 'settled' | 'partial' | 'rejected' | 'failed';

export interface HighVolumeTenantPolicy {
  readonly tenantId: string;
  readonly tier: TenantTier;
  readonly enabled: boolean;
  readonly maxSingleOrderMinor: number;
  readonly dailyVolumeCapMinor: number;
  readonly maxChunkSizeMinor: number;
  readonly allowedCorridors: readonly string[];
  readonly maxConcurrentChunks: number;
}

export interface FiatOnRampOrder {
  readonly orderId: string;
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly fiatCurrency: string;
  readonly assetCode: string;
  readonly amountMinor: number;
  readonly destinationAddress: string;
  readonly requestedAtMs: number;
}

export interface OnRampChunkExecution {
  readonly chunkId: string;
  readonly orderId: string;
  readonly amountMinor: number;
  readonly provider: string;
  readonly txReference: string;
  readonly settledAtMs: number;
}

export interface FiatOnRampProvider {
  readonly name: string;
  executeChunk(input: {
    chunkId: string;
    tenantId: string;
    fiatCurrency: string;
    assetCode: string;
    amountMinor: number;
    destinationAddress: string;
  }): Promise<{ txReference: string }>;
}

export interface OnRampOrderOutcome {
  readonly orderId: string;
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly status: OnRampJobStatus;
  readonly requestedMinor: number;
  readonly settledMinor: number;
  readonly failedMinor: number;
  readonly chunks: readonly OnRampChunkExecution[];
  readonly errors: readonly string[];
  readonly replayed: boolean;
}

export interface FiatOnRampTelemetry {
  readonly type:
    | 'fiat_on_ramp.order.settled'
    | 'fiat_on_ramp.order.partial'
    | 'fiat_on_ramp.order.rejected'
    | 'fiat_on_ramp.order.replayed'
    | 'fiat_on_ramp.provider.failover';
  readonly orderId: string;
  readonly tenantId: string;
  readonly amountMinor: number;
  readonly detail?: string;
}

export function splitOrderIntoChunks(amountMinor: number, maxChunkSizeMinor: number): number[] {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new Error('amountMinor must be a positive integer');
  }
  if (!Number.isInteger(maxChunkSizeMinor) || maxChunkSizeMinor <= 0) {
    throw new Error('maxChunkSizeMinor must be a positive integer');
  }
  const chunks: number[] = [];
  let remaining = amountMinor;
  while (remaining > 0) {
    const next = Math.min(remaining, maxChunkSizeMinor);
    chunks.push(next);
    remaining -= next;
  }
  return chunks;
}

function dayBucket(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class HighVolumeFiatOnRampWorker {
  private readonly providers: readonly FiatOnRampProvider[];
  private readonly policies = new Map<string, HighVolumeTenantPolicy>();
  private readonly dailyUsed = new Map<string, number>();
  private readonly outcomesByIdem = new Map<string, OnRampOrderOutcome>();
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: FiatOnRampTelemetry) => void;

  constructor(options: {
    providers: readonly FiatOnRampProvider[];
    policies?: readonly HighVolumeTenantPolicy[];
    clock?: () => number;
    onTelemetry?: (event: FiatOnRampTelemetry) => void;
  }) {
    if (!options.providers.length) {
      throw new Error('At least one FiatOnRampProvider is required');
    }
    this.providers = options.providers;
    for (const p of options.policies ?? []) {
      this.policies.set(p.tenantId, p);
    }
    this.clock = options.clock ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
  }

  registerTenantPolicy(policy: HighVolumeTenantPolicy): void {
    this.policies.set(policy.tenantId, policy);
  }

  getDailyUsedMinor(tenantId: string, nowMs = this.clock()): number {
    return this.dailyUsed.get(`${tenantId}:${dayBucket(nowMs)}`) ?? 0;
  }

  async processOrder(order: FiatOnRampOrder): Promise<OnRampOrderOutcome> {
    if (!order.orderId.trim() || !order.idempotencyKey.trim() || !order.tenantId.trim()) {
      throw new Error('orderId, idempotencyKey, and tenantId are required');
    }
    if (!Number.isInteger(order.amountMinor) || order.amountMinor <= 0) {
      throw new Error('amountMinor must be a positive integer');
    }

    const cached = this.outcomesByIdem.get(order.idempotencyKey);
    if (cached) {
      this.onTelemetry?.({
        type: 'fiat_on_ramp.order.replayed',
        orderId: cached.orderId,
        tenantId: cached.tenantId,
        amountMinor: cached.settledMinor,
      });
      return { ...cached, replayed: true };
    }

    const policy = this.policies.get(order.tenantId);
    const corridor = `${order.fiatCurrency.toUpperCase()}-${order.assetCode.toUpperCase()}`;
    const nowMs = this.clock();
    const bucketKey = `${order.tenantId}:${dayBucket(nowMs)}`;
    const usedToday = this.dailyUsed.get(bucketKey) ?? 0;

    const reject = (reason: string): OnRampOrderOutcome => {
      const outcome: OnRampOrderOutcome = {
        orderId: order.orderId,
        idempotencyKey: order.idempotencyKey,
        tenantId: order.tenantId,
        status: 'rejected',
        requestedMinor: order.amountMinor,
        settledMinor: 0,
        failedMinor: order.amountMinor,
        chunks: [],
        errors: [reason],
        replayed: false,
      };
      this.onTelemetry?.({
        type: 'fiat_on_ramp.order.rejected',
        orderId: order.orderId,
        tenantId: order.tenantId,
        amountMinor: order.amountMinor,
        detail: reason,
      });
      return outcome;
    };

    if (!policy || !policy.enabled || policy.tier === 'standard') {
      return reject(`Tenant ${order.tenantId} is not enrolled in high-volume fiat on-ramp rollout`);
    }
    if (!policy.allowedCorridors.includes(corridor)) {
      return reject(`Corridor ${corridor} is not enabled for tenant ${order.tenantId}`);
    }
    if (order.amountMinor > policy.maxSingleOrderMinor) {
      return reject(`Order amount ${order.amountMinor} exceeds single-order cap ${policy.maxSingleOrderMinor}`);
    }
    if (usedToday + order.amountMinor > policy.dailyVolumeCapMinor) {
      return reject(`Order exceeds daily volume cap (${usedToday}/${policy.dailyVolumeCapMinor})`);
    }

    const chunkAmounts = splitOrderIntoChunks(order.amountMinor, policy.maxChunkSizeMinor);
    const settledChunks: OnRampChunkExecution[] = [];
    const errors: string[] = [];
    const concurrency = Math.max(1, policy.maxConcurrentChunks);

    for (let i = 0; i < chunkAmounts.length; i += concurrency) {
      const batch = chunkAmounts.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (chunkMinor, offset) => {
          const chunkIndex = i + offset;
          const chunkId = `${order.orderId}-chunk-${chunkIndex}`;
          return this.executeWithFailover(chunkId, order, chunkMinor);
        }),
      );
      for (const r of results) {
        if (r.ok) {
          settledChunks.push(r.execution);
        } else {
          errors.push(r.error);
        }
      }
    }

    const settledMinor = settledChunks.reduce((acc, c) => acc + c.amountMinor, 0);
    const failedMinor = order.amountMinor - settledMinor;
    const status: OnRampJobStatus =
      settledMinor === order.amountMinor ? 'settled' : settledMinor > 0 ? 'partial' : 'failed';

    if (settledMinor > 0) {
      this.dailyUsed.set(bucketKey, usedToday + settledMinor);
    }

    const outcome: OnRampOrderOutcome = {
      orderId: order.orderId,
      idempotencyKey: order.idempotencyKey,
      tenantId: order.tenantId,
      status,
      requestedMinor: order.amountMinor,
      settledMinor,
      failedMinor,
      chunks: settledChunks,
      errors,
      replayed: false,
    };

    if (status === 'settled' || status === 'partial') {
      this.outcomesByIdem.set(order.idempotencyKey, outcome);
    }
    this.onTelemetry?.({
      type: status === 'settled' ? 'fiat_on_ramp.order.settled' : 'fiat_on_ramp.order.partial',
      orderId: order.orderId,
      tenantId: order.tenantId,
      amountMinor: settledMinor,
      detail: errors.length ? errors.join('; ') : undefined,
    });
    return outcome;
  }

  private async executeWithFailover(
    chunkId: string,
    order: FiatOnRampOrder,
    amountMinor: number,
  ): Promise<{ ok: true; execution: OnRampChunkExecution } | { ok: false; error: string }> {
    const failures: string[] = [];
    for (let idx = 0; idx < this.providers.length; idx += 1) {
      const provider = this.providers[idx];
      try {
        const res = await provider.executeChunk({
          chunkId,
          tenantId: order.tenantId,
          fiatCurrency: order.fiatCurrency,
          assetCode: order.assetCode,
          amountMinor,
          destinationAddress: order.destinationAddress,
        });
        if (idx > 0) {
          this.onTelemetry?.({
            type: 'fiat_on_ramp.provider.failover',
            orderId: order.orderId,
            tenantId: order.tenantId,
            amountMinor,
            detail: `chunk=${chunkId} provider=${provider.name}`,
          });
        }
        return {
          ok: true,
          execution: {
            chunkId,
            orderId: order.orderId,
            amountMinor,
            provider: provider.name,
            txReference: res.txReference,
            settledAtMs: this.clock(),
          },
        };
      } catch (err) {
        failures.push(`${provider.name}:${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { ok: false, error: `${chunkId}(${failures.join(',')})` };
  }
}
