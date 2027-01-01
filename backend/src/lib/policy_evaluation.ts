/**
 * Self-serve escrow policy evaluation backend service (#1719).
 *
 * Provides versioned tenant+flow policy storage, HMAC-SHA256 signed evaluation
 * decisions with TTL replay checks, dry-run simulation, and structured
 * observability telemetry with isolated metric counters.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  buildDefaultSelfServeProfile,
  evaluateSelfServePolicy,
  SelfServePolicyError,
  simulateSelfServePolicy,
  validateSelfServeProfile,
  type SelfServeDecisionOutcome,
  type SelfServeEvaluationInput,
  type SelfServeFlowKind,
  type SelfServePolicyDecision,
  type SelfServePolicyProfile,
  type SelfServeSimulationResult,
  type SelfServeTier,
} from '../../../contracts/escrow/policy_evaluation/index.js';

export const MIN_POLICY_SIGNING_SECRET_LENGTH = 32;
export const DEFAULT_DECISION_TTL_SECONDS = 300;

export interface SignedSelfServeDecision {
  decision: SelfServePolicyDecision;
  expiresAt: number;
  signature: string;
}

export interface SelfServePolicyStore {
  getProfile(tenantId: string, flow: SelfServeFlowKind): Promise<SelfServePolicyProfile | null>;
  saveProfile(profile: SelfServePolicyProfile): Promise<void>;
}

function cloneProfile(profile: SelfServePolicyProfile): SelfServePolicyProfile {
  return {
    ...profile,
    allowedActors: profile.allowedActors ? [...profile.allowedActors] : undefined,
    blockedDestinations: profile.blockedDestinations ? [...profile.blockedDestinations] : undefined,
    basePolicy: {
      version: profile.basePolicy.version,
      rules: profile.basePolicy.rules.map((r) => ({ ...r })),
    },
  };
}

export class InMemorySelfServePolicyStore implements SelfServePolicyStore {
  private readonly profiles = new Map<string, SelfServePolicyProfile>();

  private key(tenantId: string, flow: SelfServeFlowKind): string {
    return `${tenantId}::${flow}`;
  }

  async getProfile(
    tenantId: string,
    flow: SelfServeFlowKind,
  ): Promise<SelfServePolicyProfile | null> {
    const existing = this.profiles.get(this.key(tenantId, flow));
    return existing ? cloneProfile(existing) : null;
  }

  async saveProfile(profile: SelfServePolicyProfile): Promise<void> {
    this.profiles.set(this.key(profile.tenantId, profile.flow), cloneProfile(profile));
  }
}

export type SelfServePolicyTelemetryEventType =
  | 'self_serve_policy.profile_saved'
  | 'self_serve_policy.evaluated'
  | 'self_serve_policy.simulated'
  | 'self_serve_policy.verification_failed';

export interface SelfServePolicyTelemetryEvent {
  type: SelfServePolicyTelemetryEventType;
  tenantId: string;
  flow: SelfServeFlowKind;
  profileId?: string;
  revision?: number;
  escrowId?: string;
  outcome?: SelfServeDecisionOutcome;
  reason?: string;
}

export type SelfServePolicyTelemetrySink = (event: SelfServePolicyTelemetryEvent) => void;

export interface SelfServePolicyServiceOptions {
  signingSecret: string;
  store?: SelfServePolicyStore;
  decisionTtlSeconds?: number;
  now?: () => number;
  onEvent?: SelfServePolicyTelemetrySink;
}

export interface VerifyDecisionResult {
  valid: boolean;
  reason?: 'INVALID_SIGNATURE' | 'DECISION_EXPIRED';
}

function signDecision(decision: SelfServePolicyDecision, expiresAt: number, secret: string): string {
  const violationCodes = decision.violations.map((v) => `${v.ruleId}:${v.code}`).join(',');
  const payload = [
    decision.schemaVersion,
    decision.profileId,
    decision.tenantId,
    decision.revision,
    decision.escrowId,
    decision.paymentId,
    decision.flow,
    decision.outcome,
    decision.evaluatedAt,
    expiresAt,
    decision.rollingDailyVolumeMinor,
    violationCodes,
  ].join('|');
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export class SelfServePolicyEvaluationService {
  private readonly secret: string;
  private readonly store: SelfServePolicyStore;
  private readonly decisionTtlSeconds: number;
  private readonly now: () => number;
  private readonly onEvent?: SelfServePolicyTelemetrySink;
  private readonly counters = new Map<string, number>();

  constructor(options: SelfServePolicyServiceOptions) {
    if (
      typeof options.signingSecret !== 'string' ||
      options.signingSecret.length < MIN_POLICY_SIGNING_SECRET_LENGTH
    ) {
      throw new Error(
        `signingSecret must be at least ${MIN_POLICY_SIGNING_SECRET_LENGTH} characters`,
      );
    }
    const ttl = options.decisionTtlSeconds ?? DEFAULT_DECISION_TTL_SECONDS;
    if (!Number.isSafeInteger(ttl) || ttl < 1) {
      throw new Error('decisionTtlSeconds must be a positive safe integer');
    }
    this.secret = options.signingSecret;
    this.store = options.store ?? new InMemorySelfServePolicyStore();
    this.decisionTtlSeconds = ttl;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
  }

  private record(metric: string, event?: SelfServePolicyTelemetryEvent): void {
    this.counters.set(metric, (this.counters.get(metric) ?? 0) + 1);
    if (!event || !this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // Observability sinks must never interrupt policy evaluation.
    }
  }

  getMetricsSnapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }

  /**
   * Persist a validated self-serve policy profile, enforcing monotonic revisions.
   */
  async saveProfile(profile: SelfServePolicyProfile): Promise<SelfServePolicyProfile> {
    validateSelfServeProfile(profile);
    const existing = await this.store.getProfile(profile.tenantId, profile.flow);
    if (existing && profile.revision <= existing.revision) {
      throw new SelfServePolicyError(
        'INVALID_PROFILE',
        `revision ${profile.revision} must be greater than active revision ${existing.revision}`,
      );
    }
    await this.store.saveProfile(profile);
    this.record('profile_saved', {
      type: 'self_serve_policy.profile_saved',
      tenantId: profile.tenantId,
      flow: profile.flow,
      profileId: profile.profileId,
      revision: profile.revision,
    });
    return cloneProfile(profile);
  }

  async getActiveProfile(
    tenantId: string,
    flow: SelfServeFlowKind,
  ): Promise<SelfServePolicyProfile | null> {
    return this.store.getProfile(tenantId, flow);
  }

  /**
   * Provision and store the default fail-closed profile for a self-serve tenant flow.
   */
  async provisionDefaultProfile(
    tenantId: string,
    flow: SelfServeFlowKind,
    tier: SelfServeTier,
    currency = 'USD',
  ): Promise<SelfServePolicyProfile> {
    const profile = buildDefaultSelfServeProfile(tenantId, flow, tier, currency);
    return this.saveProfile(profile);
  }

  /**
   * Evaluate an intent against the tenant's active profile for the flow and return a signed decision.
   */
  async evaluate(
    tenantId: string,
    input: Omit<SelfServeEvaluationInput, 'nowSeconds'> & { nowSeconds?: number },
  ): Promise<SignedSelfServeDecision> {
    const profile = await this.store.getProfile(tenantId, input.flow);
    if (!profile) {
      throw new SelfServePolicyError(
        'INVALID_PROFILE',
        `no active self-serve policy profile for tenant "${tenantId}" and flow "${input.flow}"`,
      );
    }
    const nowSeconds = input.nowSeconds ?? this.now();
    const decision = evaluateSelfServePolicy(profile, { ...input, nowSeconds });
    const expiresAt = nowSeconds + this.decisionTtlSeconds;
    const signature = signDecision(decision, expiresAt, this.secret);

    this.record('evaluated');
    this.record(`outcome.${decision.outcome}`, {
      type: 'self_serve_policy.evaluated',
      tenantId,
      flow: input.flow,
      profileId: profile.profileId,
      revision: profile.revision,
      escrowId: decision.escrowId,
      outcome: decision.outcome,
    });

    return { decision, expiresAt, signature };
  }

  /**
   * Dry-run a candidate profile without persisting it.
   */
  simulate(
    candidateProfile: SelfServePolicyProfile,
    inputs: readonly SelfServeEvaluationInput[],
  ): SelfServeSimulationResult {
    const result = simulateSelfServePolicy(candidateProfile, inputs);
    this.record('simulated', {
      type: 'self_serve_policy.simulated',
      tenantId: candidateProfile.tenantId,
      flow: candidateProfile.flow,
      profileId: candidateProfile.profileId,
      revision: candidateProfile.revision,
    });
    return result;
  }

  /**
   * Verify HMAC-SHA256 integrity and TTL expiry of a signed self-serve decision.
   */
  verifyDecision(
    signed: SignedSelfServeDecision,
    nowSeconds: number = this.now(),
  ): VerifyDecisionResult {
    const expected = signDecision(signed.decision, signed.expiresAt, this.secret);
    const actualBuf = Buffer.from(signed.signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      this.record('verification_failed', {
        type: 'self_serve_policy.verification_failed',
        tenantId: signed.decision.tenantId,
        flow: signed.decision.flow,
        escrowId: signed.decision.escrowId,
        reason: 'INVALID_SIGNATURE',
      });
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }
    if (nowSeconds > signed.expiresAt) {
      this.record('verification_failed', {
        type: 'self_serve_policy.verification_failed',
        tenantId: signed.decision.tenantId,
        flow: signed.decision.flow,
        escrowId: signed.decision.escrowId,
        reason: 'DECISION_EXPIRED',
      });
      return { valid: false, reason: 'DECISION_EXPIRED' };
    }
    return { valid: true };
  }
}
