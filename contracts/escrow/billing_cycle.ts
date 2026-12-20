/**
 * Escrow billing cycle coordinator with jurisdictional routing (#1757).
 *
 * Routes recurring escrow billing cycles to their jurisdictional vault/rail,
 * enforces per-subscription cycle monotonicity and idempotency, signs
 * HMAC-SHA256 escrow commitments, and guards settlement state transitions
 * (`scheduled -> funded -> settled | disputed -> refunded`). Uses only Node
 * built-ins (`node:crypto`).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  BillingCycleError,
  DEFAULT_ROUTING_POLICY,
  createBillingCycleTelemetry,
  routeBillingCycle,
  type BillingCycleInput,
  type BillingCycleTelemetry,
  type JurisdictionalRoutingPolicy,
  type RoutedBillingCycle,
} from '../../packages/agent-sdk/billing_cycle/index.js';

export type EscrowCycleStatus =
  | 'scheduled'
  | 'funded'
  | 'settled'
  | 'disputed'
  | 'refunded';

export interface EscrowCycleCommitment {
  commitmentId: string;
  subscriptionId: string;
  orgId: string;
  cycleIndex: number;
  country: string;
  regionCluster: string;
  dataResidencyZone: string;
  escrowVaultId: string;
  settlementRail: string;
  billingCurrency: string;
  subtotalMinor: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
  windowStartMs: number;
  windowEndMs: number;
  status: EscrowCycleStatus;
  createdAt: number;
  updatedAt: number;
  signature: string;
}

export type EscrowCycleErrorCode =
  | 'INVALID_CONFIG'
  | 'CYCLE_NOT_FOUND'
  | 'OUT_OF_ORDER_CYCLE'
  | 'ILLEGAL_TRANSITION'
  | 'INVALID_SIGNATURE';

export class EscrowBillingCycleError extends Error {
  readonly code: EscrowCycleErrorCode;

  constructor(code: EscrowCycleErrorCode, message: string) {
    super(message);
    this.name = 'EscrowBillingCycleError';
    this.code = code;
  }
}

const ALLOWED_TRANSITIONS: Record<EscrowCycleStatus, readonly EscrowCycleStatus[]> =
  {
    scheduled: ['funded', 'refunded'],
    funded: ['settled', 'disputed', 'refunded'],
    disputed: ['settled', 'refunded'],
    settled: [],
    refunded: [],
  };

function commitmentSigningPayload(
  c: Omit<EscrowCycleCommitment, 'signature' | 'status' | 'updatedAt'>,
): string {
  return JSON.stringify({
    billingCurrency: c.billingCurrency,
    commitmentId: c.commitmentId,
    country: c.country,
    createdAt: c.createdAt,
    cycleIndex: c.cycleIndex,
    dataResidencyZone: c.dataResidencyZone,
    escrowVaultId: c.escrowVaultId,
    orgId: c.orgId,
    regionCluster: c.regionCluster,
    settlementRail: c.settlementRail,
    subscriptionId: c.subscriptionId,
    subtotalMinor: c.subtotalMinor.toString(),
    taxMinor: c.taxMinor.toString(),
    totalMinor: c.totalMinor.toString(),
    windowEndMs: c.windowEndMs,
    windowStartMs: c.windowStartMs,
  });
}

export function signCycleCommitment(
  commitment: Omit<EscrowCycleCommitment, 'signature' | 'status' | 'updatedAt'>,
  secret: string,
): string {
  if (!secret || secret.length < 16) {
    throw new EscrowBillingCycleError(
      'INVALID_CONFIG',
      'signing secret must be at least 16 characters',
    );
  }
  return createHmac('sha256', secret)
    .update(commitmentSigningPayload(commitment), 'utf8')
    .digest('hex');
}

export function verifyCycleCommitment(
  commitment: EscrowCycleCommitment,
  secret: string,
): boolean {
  const expected = signCycleCommitment(commitment, secret);
  const a = Buffer.from(commitment.signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface EscrowBillingCycleRouterOptions {
  signingSecret: string;
  policy?: JurisdictionalRoutingPolicy;
  now?: () => number;
  telemetry?: BillingCycleTelemetry;
}

export class EscrowBillingCycleRouter {
  private readonly signingSecret: string;
  private readonly policy: JurisdictionalRoutingPolicy;
  private readonly now: () => number;
  private readonly telemetry: BillingCycleTelemetry;
  private readonly commitments = new Map<string, EscrowCycleCommitment>();
  private readonly latestCycleBySub = new Map<string, number>();

  constructor(options: EscrowBillingCycleRouterOptions) {
    if (!options.signingSecret || options.signingSecret.length < 16) {
      throw new EscrowBillingCycleError(
        'INVALID_CONFIG',
        'signingSecret must be at least 16 characters',
      );
    }
    this.signingSecret = options.signingSecret;
    this.policy = options.policy ?? DEFAULT_ROUTING_POLICY;
    this.now = options.now ?? (() => Date.now());
    this.telemetry = options.telemetry ?? createBillingCycleTelemetry();
  }

  private cycleKey(subscriptionId: string, cycleIndex: number): string {
    return `${subscriptionId}:${cycleIndex}`;
  }

  /**
   * Schedules and routes a billing cycle to its jurisdictional escrow vault.
   * Re-submitting the exact same `(subscriptionId, cycleIndex)` is idempotent;
   * skipping ahead or rewinding out of order throws `OUT_OF_ORDER_CYCLE`.
   */
  scheduleCycle(input: BillingCycleInput): {
    commitment: EscrowCycleCommitment;
    routed: RoutedBillingCycle;
    duplicate: boolean;
  } {
    const routed = routeBillingCycle(input, this.policy, this.telemetry);
    const key = this.cycleKey(routed.subscriptionId, routed.cycleIndex);
    const existing = this.commitments.get(key);
    if (existing) {
      this.telemetry.emit('escrow_billing_cycle.duplicate', {
        commitmentId: existing.commitmentId,
        subscriptionId: existing.subscriptionId,
        cycleIndex: existing.cycleIndex,
      });
      return { commitment: { ...existing }, routed, duplicate: true };
    }

    const lastIndex = this.latestCycleBySub.get(routed.subscriptionId);
    if (lastIndex !== undefined && routed.cycleIndex !== lastIndex + 1) {
      throw new EscrowBillingCycleError(
        'OUT_OF_ORDER_CYCLE',
        `expected next cycleIndex ${lastIndex + 1} for ${routed.subscriptionId}, got ${routed.cycleIndex}`,
      );
    }

    const createdAt = this.now();
    const base = {
      commitmentId: `esc_cyc_${routed.subscriptionId}_${routed.cycleIndex}`,
      subscriptionId: routed.subscriptionId,
      orgId: routed.orgId,
      cycleIndex: routed.cycleIndex,
      country: routed.country,
      regionCluster: routed.route.regionCluster,
      dataResidencyZone: routed.route.dataResidencyZone,
      escrowVaultId: routed.route.escrowVaultId,
      settlementRail: routed.route.settlementRail,
      billingCurrency: routed.route.billingCurrency,
      subtotalMinor: routed.subtotalMinor,
      taxMinor: routed.taxMinor,
      totalMinor: routed.totalMinor,
      windowStartMs: routed.window.startMs,
      windowEndMs: routed.window.endMs,
      createdAt,
    };

    const commitment: EscrowCycleCommitment = {
      ...base,
      status: 'scheduled',
      updatedAt: createdAt,
      signature: signCycleCommitment(base, this.signingSecret),
    };

    this.commitments.set(key, commitment);
    this.latestCycleBySub.set(routed.subscriptionId, routed.cycleIndex);
    this.telemetry.emit('escrow_billing_cycle.scheduled', {
      commitmentId: commitment.commitmentId,
      escrowVaultId: commitment.escrowVaultId,
      settlementRail: commitment.settlementRail,
      totalMinor: commitment.totalMinor.toString(),
    });
    return { commitment: { ...commitment }, routed, duplicate: false };
  }

  transitionStatus(
    subscriptionId: string,
    cycleIndex: number,
    nextStatus: EscrowCycleStatus,
    actorId: string,
  ): EscrowCycleCommitment {
    const key = this.cycleKey(subscriptionId, cycleIndex);
    const existing = this.commitments.get(key);
    if (!existing) {
      throw new EscrowBillingCycleError(
        'CYCLE_NOT_FOUND',
        `escrow billing cycle ${key} not found`,
      );
    }
    if (!ALLOWED_TRANSITIONS[existing.status].includes(nextStatus)) {
      throw new EscrowBillingCycleError(
        'ILLEGAL_TRANSITION',
        `cannot transition cycle ${key} from ${existing.status} to ${nextStatus}`,
      );
    }

    const updated: EscrowCycleCommitment = {
      ...existing,
      status: nextStatus,
      updatedAt: this.now(),
    };
    this.commitments.set(key, updated);
    this.telemetry.emit('escrow_billing_cycle.transitioned', {
      commitmentId: updated.commitmentId,
      from: existing.status,
      to: nextStatus,
      actorId,
    });
    return { ...updated };
  }

  getCommitment(
    subscriptionId: string,
    cycleIndex: number,
  ): EscrowCycleCommitment | null {
    const found = this.commitments.get(
      this.cycleKey(subscriptionId, cycleIndex),
    );
    return found ? { ...found } : null;
  }

  metricsSnapshot(): Readonly<Record<string, number>> {
    return this.telemetry.snapshot();
  }
}

export { BillingCycleError };
