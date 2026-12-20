import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_TRANSITION_GUARDS,
  DEFAULT_TRANSITION_GUARD_POLICY,
  SecretRotationEventBus,
  evaluateTransitionGuards,
  type SecretKeyDescriptor,
  type SecretRotationEventHandler,
  type SecretRotationEventType,
  type SecretRotationObservabilityHooks,
  type SecretRotationRecord,
  type SecretRotationState,
  type SecretTransitionEntry,
  type TransitionGuard,
  type TransitionGuardPolicy,
  type TransitionGuardViolation,
  type TransitionRequest,
} from '../events/secret_rotation/index.js';

const SECRET_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{1,127}$/i;
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const DEFAULT_OVERLAP_MS = 24 * 60 * 60 * 1_000;

export class SecretRotationTransitionError extends Error {
  readonly code: string;
  readonly secretId: string;
  readonly fromState: SecretRotationState;
  readonly toState: SecretRotationState;
  readonly violations: readonly TransitionGuardViolation[];

  constructor(params: {
    secretId: string;
    fromState: SecretRotationState;
    toState: SecretRotationState;
    violations: readonly TransitionGuardViolation[];
  }) {
    const primary = params.violations[0];
    const summary = params.violations.map((v) => `[${v.code}] ${v.message}`).join('; ');
    super(
      `Secret rotation transition rejected for '${params.secretId}' (${params.fromState} -> ${params.toState}): ${summary}`,
    );
    this.name = 'SecretRotationTransitionError';
    this.code = primary?.code ?? 'INVALID_STATE_TRANSITION';
    this.secretId = params.secretId;
    this.fromState = params.fromState;
    this.toState = params.toState;
    this.violations = [...params.violations];
  }
}

export class SecretNotFoundError extends Error {
  readonly secretId: string;

  constructor(secretId: string) {
    super(`Secret rotation record '${secretId}' not found.`);
    this.name = 'SecretNotFoundError';
    this.secretId = secretId;
  }
}

export interface SecretRotationServiceOptions {
  policy?: Partial<TransitionGuardPolicy>;
  guards?: readonly TransitionGuard[];
  eventBus?: SecretRotationEventBus;
  observability?: SecretRotationObservabilityHooks;
  now?: () => Date;
}

export interface RegisterSecretInput {
  secretId: string;
  provider: string;
  initialKeyId?: string;
  initialPlaintext?: string;
  actor?: string;
  correlationId?: string;
}

export interface StageRotationResult {
  record: SecretRotationRecord;
  stagedPlaintext: string;
}

export function fingerprintSecret(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

function generateSecretPlaintext(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

function generateKeyId(provider: string): string {
  return `key_${provider}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function assertValidSecretId(secretId: string): string {
  if (typeof secretId !== 'string' || !SECRET_ID_PATTERN.test(secretId)) {
    throw new Error(`Invalid secretId: '${String(secretId)}'`);
  }
  return secretId;
}

function assertValidProvider(provider: string): string {
  if (typeof provider !== 'string' || !PROVIDER_PATTERN.test(provider)) {
    throw new Error(`Invalid provider: '${String(provider)}'`);
  }
  return provider.toLowerCase();
}

function cloneRecord(record: SecretRotationRecord): SecretRotationRecord {
  return {
    ...record,
    activeKey: { ...record.activeKey },
    stagedKey: record.stagedKey ? { ...record.stagedKey } : undefined,
    previousKey: record.previousKey ? { ...record.previousKey } : undefined,
    history: record.history.map((entry) => ({ ...entry })),
  };
}

/**
 * Rebased secret rotation service driven by an explicit state machine and
 * composable transition guards. Plaintext secret material is never persisted
 * inside records, transition history, domain events, logs, metrics, or traces.
 */
export class SecretRotationService {
  private readonly records = new Map<string, SecretRotationRecord>();
  private readonly policy: TransitionGuardPolicy;
  private readonly guards: readonly TransitionGuard[];
  private readonly eventBus: SecretRotationEventBus;
  private readonly clock: () => Date;

  constructor(options: SecretRotationServiceOptions = {}) {
    this.policy = {
      ...DEFAULT_TRANSITION_GUARD_POLICY,
      ...options.policy,
    };
    this.guards = options.guards ?? DEFAULT_TRANSITION_GUARDS;
    this.eventBus =
      options.eventBus ?? new SecretRotationEventBus(options.observability);
    if (options.eventBus && options.observability) {
      this.eventBus.setObservabilityHooks(options.observability);
    }
    this.clock = options.now ?? (() => new Date());
  }

  getEventBus(): SecretRotationEventBus {
    return this.eventBus;
  }

  subscribe(
    type: SecretRotationEventType,
    handler: SecretRotationEventHandler,
  ): () => void {
    return this.eventBus.subscribe(type, handler);
  }

  registerSecret(input: RegisterSecretInput): {
    record: SecretRotationRecord;
    initialPlaintext: string;
  } {
    const secretId = assertValidSecretId(input.secretId);
    const provider = assertValidProvider(input.provider);

    if (this.records.has(secretId)) {
      throw new Error(`Secret '${secretId}' is already registered.`);
    }

    const nowIso = this.clock().toISOString();
    const initialPlaintext = input.initialPlaintext ?? generateSecretPlaintext();
    const activeKey: SecretKeyDescriptor = {
      keyId: input.initialKeyId ?? generateKeyId(provider),
      fingerprint: fingerprintSecret(initialPlaintext),
      createdAt: nowIso,
    };

    const record: SecretRotationRecord = {
      secretId,
      provider,
      state: 'idle',
      version: 1,
      activeKey,
      correlationId: input.correlationId,
      createdAt: nowIso,
      updatedAt: nowIso,
      history: [],
    };

    this.records.set(secretId, record);
    return {
      record: cloneRecord(record),
      initialPlaintext,
    };
  }

  getRecord(secretId: string): SecretRotationRecord | undefined {
    const existing = this.records.get(secretId);
    return existing ? cloneRecord(existing) : undefined;
  }

  listRecords(): SecretRotationRecord[] {
    return Array.from(this.records.values()).map(cloneRecord);
  }

  getTransitionHistory(secretId: string): readonly SecretTransitionEntry[] {
    const existing = this.requireRecord(secretId);
    return existing.history.map((entry) => ({ ...entry }));
  }

  async scheduleRotation(params: {
    secretId: string;
    actor: string;
    expectedVersion?: number;
    force?: boolean;
    reason?: string;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    return this.applyTransition(params.secretId, {
      toState: 'scheduled',
      trigger: 'schedule',
      actor: params.actor,
      expectedVersion: params.expectedVersion,
      force: params.force,
      reason: params.reason,
      correlationId: params.correlationId,
    });
  }

  async stageNewSecret(params: {
    secretId: string;
    actor: string;
    stagedKeyId?: string;
    stagedPlaintext?: string;
    expectedVersion?: number;
    force?: boolean;
    reason?: string;
    correlationId?: string;
  }): Promise<StageRotationResult> {
    const current = this.requireRecord(params.secretId);
    const nowIso = this.clock().toISOString();
    const stagedPlaintext = params.stagedPlaintext ?? generateSecretPlaintext();
    const stagedKey: SecretKeyDescriptor = {
      keyId: params.stagedKeyId ?? generateKeyId(current.provider),
      fingerprint: fingerprintSecret(stagedPlaintext),
      createdAt: nowIso,
    };

    const record = await this.applyTransition(params.secretId, {
      toState: 'staging',
      trigger: 'stage',
      actor: params.actor,
      expectedVersion: params.expectedVersion,
      stagedKey,
      force: params.force,
      reason: params.reason,
      correlationId: params.correlationId,
    });

    return { record, stagedPlaintext };
  }

  async activateDualActive(params: {
    secretId: string;
    actor: string;
    overlapMs?: number;
    expectedVersion?: number;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    return this.applyTransition(params.secretId, {
      toState: 'dual_active',
      trigger: 'activate_overlap',
      actor: params.actor,
      overlapMs: params.overlapMs ?? DEFAULT_OVERLAP_MS,
      expectedVersion: params.expectedVersion,
      correlationId: params.correlationId,
    });
  }

  async verifyStagedSecret(params: {
    secretId: string;
    actor: string;
    expectedVersion?: number;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    return this.applyTransition(params.secretId, {
      toState: 'verifying',
      trigger: 'verify',
      actor: params.actor,
      verified: true,
      expectedVersion: params.expectedVersion,
      correlationId: params.correlationId,
    });
  }

  async commitRotation(params: {
    secretId: string;
    actor: string;
    expectedVersion?: number;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    const committing = await this.applyTransition(params.secretId, {
      toState: 'committing',
      trigger: 'commit',
      actor: params.actor,
      expectedVersion: params.expectedVersion,
      correlationId: params.correlationId,
    });

    return this.applyTransition(params.secretId, {
      toState: 'completed',
      trigger: 'complete',
      actor: params.actor,
      expectedVersion: committing.version,
      correlationId: params.correlationId,
    });
  }

  async rollbackRotation(params: {
    secretId: string;
    actor: string;
    reason: string;
    expectedVersion?: number;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    const rollingBack = await this.applyTransition(params.secretId, {
      toState: 'rolling_back',
      trigger: 'rollback',
      actor: params.actor,
      reason: params.reason,
      expectedVersion: params.expectedVersion,
      correlationId: params.correlationId,
    });

    return this.applyTransition(params.secretId, {
      toState: 'rolled_back',
      trigger: 'complete_rollback',
      actor: params.actor,
      reason: params.reason,
      expectedVersion: rollingBack.version,
      correlationId: params.correlationId,
    });
  }

  async failRotation(params: {
    secretId: string;
    actor: string;
    reason: string;
    expectedVersion?: number;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    return this.applyTransition(params.secretId, {
      toState: 'failed',
      trigger: 'fail',
      actor: params.actor,
      reason: params.reason,
      expectedVersion: params.expectedVersion,
      correlationId: params.correlationId,
    });
  }

  async resetToIdle(params: {
    secretId: string;
    actor: string;
    reason?: string;
    expectedVersion?: number;
    correlationId?: string;
  }): Promise<SecretRotationRecord> {
    return this.applyTransition(params.secretId, {
      toState: 'idle',
      trigger: 'reset',
      actor: params.actor,
      reason: params.reason,
      expectedVersion: params.expectedVersion,
      correlationId: params.correlationId,
    });
  }

  /**
   * Checks whether a dual-active or verifying rotation's overlap window has
   * expired and transitions it safely into rolled_back so stale staged keys
   * are retired deterministically.
   */
  async settleExpiredOverlap(
    secretId: string,
    actor = 'system:overlap-settler',
  ): Promise<{ expired: boolean; record: SecretRotationRecord }> {
    const current = this.requireRecord(secretId);
    if (
      (current.state !== 'dual_active' && current.state !== 'verifying') ||
      !current.overlapExpiresAt
    ) {
      return { expired: false, record: cloneRecord(current) };
    }

    const now = this.clock();
    const expiresAtMs = Date.parse(current.overlapExpiresAt);
    if (!Number.isFinite(expiresAtMs) || now.getTime() <= expiresAtMs) {
      return { expired: false, record: cloneRecord(current) };
    }

    const nowIso = now.toISOString();
    this.eventBus.recordMetric({
      name: 'secret_rotation.overlap.expired',
      value: 1,
      tags: {
        provider: current.provider,
        state: current.state,
      },
      timestamp: nowIso,
    });

    await this.eventBus.emit(
      'secret_rotation.overlap_expired',
      {
        secretId: current.secretId,
        provider: current.provider,
        fromState: current.state,
        toState: 'rolling_back',
        trigger: 'rollback',
        actor,
        version: current.version,
        activeKeyId: current.activeKey.keyId,
        stagedKeyId: current.stagedKey?.keyId,
        previousKeyId: current.previousKey?.keyId,
        overlapExpiresAt: current.overlapExpiresAt,
        reason: 'Overlap window expired before rotation commit.',
      },
      { correlationId: current.correlationId, occurredAt: nowIso },
    );

    const settled = await this.rollbackRotation({
      secretId,
      actor,
      reason: `Overlap window expired at ${current.overlapExpiresAt}.`,
      expectedVersion: current.version,
      correlationId: current.correlationId,
    });

    return { expired: true, record: settled };
  }

  private requireRecord(secretId: string): SecretRotationRecord {
    const record = this.records.get(secretId);
    if (!record) {
      throw new SecretNotFoundError(secretId);
    }
    return record;
  }

  private async applyTransition(
    secretId: string,
    request: Omit<TransitionRequest, 'now'>,
  ): Promise<SecretRotationRecord> {
    const startedAtMs = Date.now();
    const current = this.requireRecord(secretId);
    const now = this.clock();
    const nowIso = now.toISOString();
    const correlationId = request.correlationId ?? current.correlationId;

    const fullRequest: TransitionRequest = {
      ...request,
      correlationId,
      now,
    };

    const evaluation = evaluateTransitionGuards(current, fullRequest, {
      policy: this.policy,
      guards: this.guards,
    });

    if (!evaluation.allowed) {
      const durationMs = Math.max(0, Date.now() - startedAtMs);

      this.eventBus.recordLog({
        level: 'warn',
        message: `Secret rotation transition rejected (${current.state} -> ${request.toState})`,
        secretId: current.secretId,
        provider: current.provider,
        fromState: current.state,
        toState: request.toState,
        trigger: request.trigger,
        actor: request.actor,
        version: current.version,
        correlationId,
        violations: evaluation.violations,
        timestamp: nowIso,
      });

      this.eventBus.recordMetric({
        name: 'secret_rotation.transition.rejected',
        value: 1,
        tags: {
          provider: current.provider,
          fromState: current.state,
          toState: request.toState,
          code: evaluation.violations[0]?.code ?? 'INVALID_STATE_TRANSITION',
        },
        timestamp: nowIso,
      });

      this.eventBus.recordTrace({
        name: 'secret_rotation.transition',
        secretId: current.secretId,
        correlationId,
        startedAt: nowIso,
        endedAt: nowIso,
        durationMs,
        status: 'error',
        attributes: {
          provider: current.provider,
          fromState: current.state,
          toState: request.toState,
          trigger: request.trigger,
          violationCount: evaluation.violations.length,
        },
      });

      await this.eventBus.emit(
        'secret_rotation.transition_rejected',
        {
          secretId: current.secretId,
          provider: current.provider,
          fromState: current.state,
          toState: request.toState,
          trigger: request.trigger,
          actor: request.actor,
          version: current.version,
          activeKeyId: current.activeKey.keyId,
          stagedKeyId: request.stagedKey?.keyId ?? current.stagedKey?.keyId,
          previousKeyId: current.previousKey?.keyId,
          overlapExpiresAt: current.overlapExpiresAt,
          reason: request.reason,
          violations: evaluation.violations,
        },
        { correlationId, occurredAt: nowIso },
      );

      throw new SecretRotationTransitionError({
        secretId: current.secretId,
        fromState: current.state,
        toState: request.toState,
        violations: evaluation.violations,
      });
    }

    const nextVersion = current.version + 1;
    const transitionEntry: SecretTransitionEntry = {
      fromState: current.state,
      toState: request.toState,
      trigger: request.trigger,
      actor: request.actor,
      version: nextVersion,
      occurredAt: nowIso,
      correlationId,
      reason: request.reason,
    };

    const nextRecord = this.computeNextRecord(current, fullRequest, nextVersion, now, nowIso, transitionEntry);
    this.records.set(secretId, nextRecord);

    const durationMs = Math.max(0, Date.now() - startedAtMs);

    this.eventBus.recordLog({
      level: request.toState === 'failed' ? 'error' : 'info',
      message: `Secret rotation transitioned (${current.state} -> ${request.toState})`,
      secretId: nextRecord.secretId,
      provider: nextRecord.provider,
      fromState: current.state,
      toState: nextRecord.state,
      trigger: request.trigger,
      actor: request.actor,
      version: nextRecord.version,
      correlationId,
      timestamp: nowIso,
    });

    this.eventBus.recordMetric({
      name: 'secret_rotation.transition.count',
      value: 1,
      tags: {
        provider: nextRecord.provider,
        fromState: current.state,
        toState: nextRecord.state,
        trigger: request.trigger,
      },
      timestamp: nowIso,
    });

    this.eventBus.recordMetric({
      name: 'secret_rotation.transition.duration_ms',
      value: durationMs,
      tags: {
        provider: nextRecord.provider,
        toState: nextRecord.state,
      },
      timestamp: nowIso,
    });

    this.eventBus.recordTrace({
      name: 'secret_rotation.transition',
      secretId: nextRecord.secretId,
      correlationId,
      startedAt: nowIso,
      endedAt: nowIso,
      durationMs,
      status: nextRecord.state === 'failed' ? 'error' : 'ok',
      attributes: {
        provider: nextRecord.provider,
        fromState: current.state,
        toState: nextRecord.state,
        trigger: request.trigger,
        version: nextRecord.version,
      },
    });

    const eventPayload = {
      secretId: nextRecord.secretId,
      provider: nextRecord.provider,
      fromState: current.state,
      toState: nextRecord.state,
      trigger: request.trigger,
      actor: request.actor,
      version: nextRecord.version,
      activeKeyId: nextRecord.activeKey.keyId,
      stagedKeyId: nextRecord.stagedKey?.keyId,
      previousKeyId: nextRecord.previousKey?.keyId,
      overlapExpiresAt: nextRecord.overlapExpiresAt,
      reason: request.reason,
    };

    await this.eventBus.emit('secret_rotation.transitioned', eventPayload, {
      correlationId,
      occurredAt: nowIso,
    });

    if (nextRecord.state === 'completed') {
      await this.eventBus.emit('secret_rotation.completed', eventPayload, {
        correlationId,
        occurredAt: nowIso,
      });
    } else if (nextRecord.state === 'rolled_back') {
      await this.eventBus.emit('secret_rotation.rolled_back', eventPayload, {
        correlationId,
        occurredAt: nowIso,
      });
    }

    return cloneRecord(nextRecord);
  }

  private computeNextRecord(
    current: SecretRotationRecord,
    request: TransitionRequest,
    nextVersion: number,
    now: Date,
    nowIso: string,
    transitionEntry: SecretTransitionEntry,
  ): SecretRotationRecord {
    const base: SecretRotationRecord = {
      ...current,
      state: request.toState,
      version: nextVersion,
      correlationId: request.correlationId ?? current.correlationId,
      updatedAt: nowIso,
      history: [...current.history, transitionEntry],
    };

    switch (request.toState) {
      case 'scheduled':
        return {
          ...base,
          lastError: undefined,
        };
      case 'staging':
        return {
          ...base,
          stagedKey: request.stagedKey ?? current.stagedKey,
          verifiedAt: undefined,
          overlapMs: undefined,
          overlapExpiresAt: undefined,
          lastError: undefined,
        };
      case 'dual_active': {
        const overlapMs = request.overlapMs ?? current.overlapMs ?? DEFAULT_OVERLAP_MS;
        return {
          ...base,
          overlapMs,
          overlapExpiresAt: new Date(now.getTime() + overlapMs).toISOString(),
        };
      }
      case 'verifying':
        return {
          ...base,
          verifiedAt: nowIso,
        };
      case 'committing':
        return base;
      case 'completed': {
        const promotedKey = current.stagedKey ?? current.activeKey;
        return {
          ...base,
          previousKey: current.activeKey,
          activeKey: promotedKey,
          stagedKey: undefined,
          overlapMs: undefined,
          overlapExpiresAt: undefined,
          verifiedAt: undefined,
          lastCompletedAt: nowIso,
          lastError: undefined,
        };
      }
      case 'rolling_back':
        return {
          ...base,
          lastError: request.reason,
        };
      case 'rolled_back': {
        // Restore previous key if commit had already swapped; otherwise retain activeKey and drop stagedKey.
        const restoredKey =
          current.state === 'committing' && current.previousKey
            ? current.previousKey
            : current.activeKey;
        return {
          ...base,
          activeKey: restoredKey,
          stagedKey: undefined,
          overlapMs: undefined,
          overlapExpiresAt: undefined,
          verifiedAt: undefined,
        };
      }
      case 'failed':
        return {
          ...base,
          lastError: request.reason ?? 'Secret rotation failed.',
        };
      case 'idle':
        return {
          ...base,
          stagedKey: undefined,
          overlapMs: undefined,
          overlapExpiresAt: undefined,
          verifiedAt: undefined,
          lastError: undefined,
        };
    }
  }
}

let singletonService: SecretRotationService | undefined;

export function getSecretRotationService(
  options?: SecretRotationServiceOptions,
): SecretRotationService {
  if (!singletonService) {
    singletonService = new SecretRotationService(options);
  }
  return singletonService;
}

export function resetSecretRotationService(): void {
  singletonService = undefined;
}
