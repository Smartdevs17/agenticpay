/**
 * Backend Chargeback Record Service with Staged Rollout (Issue #1730).
 *
 * Exposes chargeback records behind deterministic FNV-1a cohort rollout stages
 * (`off` -> `canary` -> `ramp` -> `ga`) matching `ml-service/app/chargeback_record`.
 */

export type RolloutStage = 'off' | 'canary' | 'ramp' | 'ga';

export type ChargebackStatus =
  | 'open'
  | 'evidence_submitted'
  | 'under_review'
  | 'won'
  | 'lost';

export interface StagedRolloutConfig {
  readonly stage: RolloutStage;
  readonly percentage?: number;
  readonly allowlist?: readonly string[];
  readonly denylist?: readonly string[];
  readonly killSwitch?: boolean;
  readonly salt?: string;
}

export interface ChargebackIngestInput {
  readonly chargebackId: string;
  readonly tenantId: string;
  readonly paymentId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly reasonCode: string;
  readonly evidenceDueAtMs: number;
  readonly idempotencyKey: string;
  readonly riskScore?: number;
  readonly correlationId?: string;
}

export interface ChargebackRecord {
  readonly chargebackId: string;
  readonly tenantId: string;
  readonly paymentId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly reasonCode: string;
  readonly status: ChargebackStatus;
  readonly evidenceDueAtMs: number;
  readonly evidenceRefs: readonly string[];
  readonly riskScore?: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface RolloutEvaluation {
  readonly exposed: boolean;
  readonly reason: string;
  readonly stage: RolloutStage;
  readonly bucket: number;
}

export interface ServiceResult<T> {
  readonly status: number;
  readonly code: string;
  readonly replayed?: boolean;
  readonly data?: T;
  readonly rollout?: RolloutEvaluation;
  readonly error?: string;
}

export interface ChargebackServiceEvent {
  readonly event:
    | 'chargeback_record.ingested'
    | 'chargeback_record.replayed'
    | 'chargeback_record.exposed'
    | 'chargeback_record.gated_out'
    | 'chargeback_record.transitioned'
    | 'chargeback_record.kill_switch_changed';
  readonly timestampMs: number;
  readonly tenantId: string;
  readonly chargebackId?: string;
  readonly correlationId?: string;
  readonly detail?: Record<string, string | number | boolean>;
}

export interface ChargebackServiceMetrics {
  readonly ingested: number;
  readonly replayed: number;
  readonly exposedReads: number;
  readonly gatedOutReads: number;
  readonly transitions: number;
}

export interface ChargebackRecordServiceOptions {
  readonly rollout?: StagedRolloutConfig;
  readonly now?: () => number;
  readonly onEvent?: (event: ChargebackServiceEvent) => void;
}

const STAGE_DEFAULTS: Record<RolloutStage, number> = {
  off: 0,
  canary: 5,
  ramp: 25,
  ga: 100,
};

const VALID_TRANSITIONS: Record<ChargebackStatus, readonly ChargebackStatus[]> = {
  open: ['evidence_submitted', 'lost'],
  evidence_submitted: ['under_review', 'won', 'lost'],
  under_review: ['won', 'lost'],
  won: [],
  lost: [],
};

/**
 * Deterministic 0..99 FNV-1a bucket identical to Python `compute_rollout_bucket`.
 */
export function computeRolloutBucket(
  tenantId: string,
  salt = 'chargeback-record-v1',
): number {
  const input = `${salt}:${tenantId.trim()}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100;
}

export class ChargebackRecordService {
  private readonly now: () => number;
  private readonly onEvent?: (event: ChargebackServiceEvent) => void;
  private readonly records = new Map<string, ChargebackRecord>();
  private readonly idempotencyMap = new Map<string, string>();

  private stage: RolloutStage;
  private percentage?: number;
  private allowlist: Set<string>;
  private denylist: Set<string>;
  private killSwitch: boolean;
  private salt: string;

  private ingested = 0;
  private replayed = 0;
  private exposedReads = 0;
  private gatedOutReads = 0;
  private transitions = 0;

  constructor(options: ChargebackRecordServiceOptions = {}) {
    const r = options.rollout ?? { stage: 'canary' };
    this.stage = r.stage;
    this.percentage = r.percentage;
    this.allowlist = new Set((r.allowlist ?? []).map((t) => t.trim()));
    this.denylist = new Set((r.denylist ?? []).map((t) => t.trim()));
    this.killSwitch = Boolean(r.killSwitch);
    this.salt = r.salt ?? 'chargeback-record-v1';
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
  }

  updateRollout(config: StagedRolloutConfig): void {
    const prevKill = this.killSwitch;
    this.stage = config.stage;
    this.percentage = config.percentage;
    this.allowlist = new Set((config.allowlist ?? []).map((t) => t.trim()));
    this.denylist = new Set((config.denylist ?? []).map((t) => t.trim()));
    this.killSwitch = Boolean(config.killSwitch);
    if (config.salt) this.salt = config.salt;

    if (prevKill !== this.killSwitch) {
      this.onEvent?.({
        event: 'chargeback_record.kill_switch_changed',
        timestampMs: this.now(),
        tenantId: '*',
        detail: { killSwitch: this.killSwitch, stage: this.stage },
      });
    }
  }

  setKillSwitch(enabled: boolean): void {
    if (this.killSwitch === enabled) return;
    this.killSwitch = enabled;
    this.onEvent?.({
      event: 'chargeback_record.kill_switch_changed',
      timestampMs: this.now(),
      tenantId: '*',
      detail: { killSwitch: enabled, stage: this.stage },
    });
  }

  evaluateRollout(tenantId: string): RolloutEvaluation {
    const tid = tenantId.trim();
    const bucket = computeRolloutBucket(tid, this.salt);

    if (this.killSwitch) {
      return { exposed: false, reason: 'kill_switch_active', stage: this.stage, bucket };
    }
    if (this.denylist.has(tid)) {
      return { exposed: false, reason: 'tenant_denylisted', stage: this.stage, bucket };
    }
    if (this.allowlist.has(tid)) {
      return { exposed: true, reason: 'tenant_allowlisted', stage: this.stage, bucket };
    }

    const effectivePct =
      this.stage === 'off'
        ? 0
        : this.percentage !== undefined
          ? Math.max(0, Math.min(100, Math.trunc(this.percentage)))
          : STAGE_DEFAULTS[this.stage];

    if (effectivePct <= 0) {
      return { exposed: false, reason: 'stage_off', stage: this.stage, bucket };
    }
    if (bucket < effectivePct) {
      return {
        exposed: true,
        reason: `stage_${this.stage}_bucket`,
        stage: this.stage,
        bucket,
      };
    }
    return { exposed: false, reason: 'outside_rollout_bucket', stage: this.stage, bucket };
  }

  ingestChargeback(input: ChargebackIngestInput): ServiceResult<ChargebackRecord> {
    if (
      !input.chargebackId.trim() ||
      !input.tenantId.trim() ||
      !input.paymentId.trim() ||
      !input.idempotencyKey.trim() ||
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor <= 0
    ) {
      return {
        status: 400,
        code: 'INVALID_CHARGEBACK',
        error: 'chargebackId, tenantId, paymentId, positive integer amountMinor, and idempotencyKey are required',
      };
    }

    const scopedKey = `${input.tenantId.trim()}::${input.idempotencyKey.trim()}`;
    const existingId = this.idempotencyMap.get(scopedKey);
    const nowMs = this.now();
    if (existingId) {
      const existing = this.records.get(existingId);
      if (existing) {
        this.replayed += 1;
        this.onEvent?.({
          event: 'chargeback_record.replayed',
          timestampMs: nowMs,
          tenantId: existing.tenantId,
          chargebackId: existing.chargebackId,
          correlationId: input.correlationId,
        });
        return {
          status: 200,
          code: 'CHARGEBACK_REPLAYED',
          replayed: true,
          data: existing,
        };
      }
    }

    const record: ChargebackRecord = {
      chargebackId: input.chargebackId.trim(),
      tenantId: input.tenantId.trim(),
      paymentId: input.paymentId.trim(),
      amountMinor: input.amountMinor,
      currency: input.currency.trim().toUpperCase(),
      reasonCode: input.reasonCode.trim().toLowerCase(),
      status: 'open',
      evidenceDueAtMs: input.evidenceDueAtMs,
      evidenceRefs: [],
      riskScore: input.riskScore,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    this.records.set(record.chargebackId, record);
    this.idempotencyMap.set(scopedKey, record.chargebackId);
    this.ingested += 1;

    this.onEvent?.({
      event: 'chargeback_record.ingested',
      timestampMs: nowMs,
      tenantId: record.tenantId,
      chargebackId: record.chargebackId,
      correlationId: input.correlationId,
    });

    return {
      status: 201,
      code: 'CHARGEBACK_INGESTED',
      replayed: false,
      data: record,
    };
  }

  exposeRecord(
    tenantId: string,
    chargebackId: string,
    correlationId?: string,
  ): ServiceResult<ChargebackRecord> {
    const rollout = this.evaluateRollout(tenantId);
    const nowMs = this.now();

    if (!rollout.exposed) {
      this.gatedOutReads += 1;
      this.onEvent?.({
        event: 'chargeback_record.gated_out',
        timestampMs: nowMs,
        tenantId: tenantId.trim(),
        chargebackId,
        correlationId,
        detail: { reason: rollout.reason, stage: rollout.stage, bucket: rollout.bucket },
      });
      return {
        status: 403,
        code: 'ROLLOUT_NOT_ENABLED',
        rollout,
        error: `Chargeback record exposure is not enabled for tenant (${rollout.reason})`,
      };
    }

    const record = this.records.get(chargebackId.trim());
    if (!record || record.tenantId !== tenantId.trim()) {
      return {
        status: 404,
        code: 'CHARGEBACK_NOT_FOUND',
        rollout,
        error: 'Chargeback record not found for tenant',
      };
    }

    this.exposedReads += 1;
    this.onEvent?.({
      event: 'chargeback_record.exposed',
      timestampMs: nowMs,
      tenantId: record.tenantId,
      chargebackId: record.chargebackId,
      correlationId,
      detail: { reason: rollout.reason, stage: rollout.stage, bucket: rollout.bucket },
    });

    return {
      status: 200,
      code: 'CHARGEBACK_EXPOSED',
      rollout,
      data: record,
    };
  }

  transitionStatus(
    tenantId: string,
    chargebackId: string,
    nextStatus: ChargebackStatus,
    evidenceRef?: string,
    correlationId?: string,
  ): ServiceResult<ChargebackRecord> {
    const record = this.records.get(chargebackId.trim());
    if (!record || record.tenantId !== tenantId.trim()) {
      return {
        status: 404,
        code: 'CHARGEBACK_NOT_FOUND',
        error: 'Chargeback record not found for tenant',
      };
    }

    const allowed = VALID_TRANSITIONS[record.status];
    if (!allowed.includes(nextStatus)) {
      return {
        status: 409,
        code: 'INVALID_STATUS_TRANSITION',
        error: `Cannot transition chargeback from ${record.status} to ${nextStatus}`,
      };
    }

    const nowMs = this.now();
    const updated: ChargebackRecord = {
      ...record,
      status: nextStatus,
      evidenceRefs: evidenceRef
        ? [...record.evidenceRefs, evidenceRef.trim()]
        : record.evidenceRefs,
      updatedAtMs: nowMs,
    };

    this.records.set(record.chargebackId, updated);
    this.transitions += 1;
    this.onEvent?.({
      event: 'chargeback_record.transitioned',
      timestampMs: nowMs,
      tenantId: updated.tenantId,
      chargebackId: updated.chargebackId,
      correlationId,
      detail: { from: record.status, to: nextStatus },
    });

    return {
      status: 200,
      code: 'CHARGEBACK_UPDATED',
      data: updated,
    };
  }

  getMetrics(): ChargebackServiceMetrics {
    return {
      ingested: this.ingested,
      replayed: this.replayed,
      exposedReads: this.exposedReads,
      gatedOutReads: this.gatedOutReads,
      transitions: this.transitions,
    };
  }
}
