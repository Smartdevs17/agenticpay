import {
  DEFAULT_TRANSITION_GUARD_POLICY,
  type GuardEvaluationResult,
  type SecretRotationRecord,
  type SecretRotationState,
  type TransitionGuardPolicy,
  type TransitionGuardViolation,
  type TransitionRequest,
} from './types.js';

/**
 * Explicit directed state-transition graph for secret rotation.
 * Every transition must match an edge in this table and pass all active guards.
 */
export const ALLOWED_TRANSITIONS: Readonly<
  Record<SecretRotationState, readonly SecretRotationState[]>
> = {
  idle: ['scheduled', 'staging'],
  scheduled: ['staging', 'idle', 'failed'],
  staging: ['dual_active', 'rolling_back', 'failed'],
  dual_active: ['verifying', 'rolling_back', 'failed'],
  verifying: ['committing', 'rolling_back', 'failed'],
  committing: ['completed', 'rolling_back', 'failed'],
  completed: ['idle', 'scheduled', 'staging'],
  rolling_back: ['rolled_back', 'failed'],
  rolled_back: ['idle', 'scheduled'],
  failed: ['idle', 'rolling_back'],
};

export interface TransitionGuardContext {
  record: SecretRotationRecord;
  request: TransitionRequest;
  policy: TransitionGuardPolicy;
  now: Date;
}

export type TransitionGuard = {
  name: string;
  evaluate: (ctx: TransitionGuardContext) => TransitionGuardViolation | null;
};

export const guardValidStateEdge: TransitionGuard = {
  name: 'valid_state_edge',
  evaluate({ record, request }) {
    const allowed = ALLOWED_TRANSITIONS[record.state] ?? [];
    if (!allowed.includes(request.toState)) {
      return {
        guard: 'valid_state_edge',
        code: 'INVALID_STATE_TRANSITION',
        message: `Transition from '${record.state}' to '${request.toState}' is not permitted.`,
      };
    }
    return null;
  },
};

export const guardVersionMatch: TransitionGuard = {
  name: 'optimistic_version_match',
  evaluate({ record, request }) {
    if (
      request.expectedVersion !== undefined &&
      request.expectedVersion !== record.version
    ) {
      return {
        guard: 'optimistic_version_match',
        code: 'VERSION_CONFLICT',
        message: `Expected rotation version ${request.expectedVersion}, but current version is ${record.version}.`,
      };
    }
    return null;
  },
};

export const guardActorAuthorized: TransitionGuard = {
  name: 'actor_required',
  evaluate({ request }) {
    if (typeof request.actor !== 'string' || request.actor.trim().length === 0) {
      return {
        guard: 'actor_required',
        code: 'ACTOR_REQUIRED',
        message: 'A non-empty actor identifier is required for every rotation transition.',
      };
    }
    return null;
  },
};

export const guardStagedKeyPresent: TransitionGuard = {
  name: 'staged_key_present',
  evaluate({ record, request }) {
    const requiresStaged =
      request.toState === 'staging' ||
      request.toState === 'dual_active' ||
      request.toState === 'verifying' ||
      request.toState === 'committing';

    if (!requiresStaged) {
      return null;
    }

    const candidate = request.stagedKey ?? record.stagedKey;
    if (!candidate || !candidate.keyId.trim() || !candidate.fingerprint.trim()) {
      return {
        guard: 'staged_key_present',
        code: 'STAGED_KEY_MISSING',
        message: `Transition to '${request.toState}' requires a staged key descriptor.`,
      };
    }

    if (
      candidate.keyId === record.activeKey.keyId ||
      candidate.fingerprint === record.activeKey.fingerprint
    ) {
      return {
        guard: 'staged_key_present',
        code: 'STAGED_KEY_DUPLICATE',
        message: 'Staged key must differ from the currently active key.',
      };
    }

    return null;
  },
};

export const guardOverlapWindowValid: TransitionGuard = {
  name: 'overlap_window_valid',
  evaluate({ record, request, policy, now }) {
    if (request.toState === 'dual_active') {
      const overlapMs = request.overlapMs ?? record.overlapMs;
      if (
        typeof overlapMs !== 'number' ||
        !Number.isFinite(overlapMs) ||
        overlapMs < policy.minOverlapMs ||
        overlapMs > policy.maxOverlapMs
      ) {
        return {
          guard: 'overlap_window_valid',
          code: 'INVALID_OVERLAP_WINDOW',
          message: `Overlap window must be between ${policy.minOverlapMs}ms and ${policy.maxOverlapMs}ms.`,
        };
      }
    }

    if (
      (request.toState === 'verifying' || request.toState === 'committing') &&
      record.overlapExpiresAt
    ) {
      const expiresAtMs = Date.parse(record.overlapExpiresAt);
      if (Number.isFinite(expiresAtMs) && now.getTime() > expiresAtMs) {
        return {
          guard: 'overlap_window_valid',
          code: 'OVERLAP_WINDOW_EXPIRED',
          message: `Dual-active overlap window expired at ${record.overlapExpiresAt}.`,
        };
      }
    }

    return null;
  },
};

export const guardVerificationCompleted: TransitionGuard = {
  name: 'verification_completed',
  evaluate({ record, request }) {
    if (request.toState !== 'committing') {
      return null;
    }

    const isVerified = Boolean(request.verified || record.verifiedAt);
    if (!isVerified) {
      return {
        guard: 'verification_completed',
        code: 'VERIFICATION_REQUIRED',
        message: 'Staged secret must be verified before committing the rotation.',
      };
    }
    return null;
  },
};

export const guardRollbackTargetAvailable: TransitionGuard = {
  name: 'rollback_target_available',
  evaluate({ record, request }) {
    if (request.toState !== 'rolling_back') {
      return null;
    }

    const target = record.previousKey ?? record.activeKey;
    if (!target || !target.keyId.trim()) {
      return {
        guard: 'rollback_target_available',
        code: 'ROLLBACK_TARGET_MISSING',
        message: 'Cannot roll back without an active or previous key target.',
      };
    }

    if (typeof request.reason !== 'string' || request.reason.trim().length === 0) {
      return {
        guard: 'rollback_target_available',
        code: 'REASON_REQUIRED',
        message: 'A non-empty reason is required when initiating a rollback.',
      };
    }

    return null;
  },
};

export const guardCooldownElapsed: TransitionGuard = {
  name: 'cooldown_elapsed',
  evaluate({ record, request, policy, now }) {
    const isStartingNewRotation =
      (record.state === 'completed' || record.state === 'idle') &&
      (request.toState === 'scheduled' || request.toState === 'staging');

    if (!isStartingNewRotation || !record.lastCompletedAt) {
      return null;
    }

    const lastCompletedMs = Date.parse(record.lastCompletedAt);
    if (!Number.isFinite(lastCompletedMs)) {
      return null;
    }

    const elapsedMs = now.getTime() - lastCompletedMs;
    if (elapsedMs < policy.cooldownMs) {
      if (request.force) {
        if (typeof request.reason !== 'string' || request.reason.trim().length === 0) {
          return {
            guard: 'cooldown_elapsed',
            code: 'REASON_REQUIRED',
            message: 'Overriding rotation cooldown with force=true requires a non-empty reason.',
          };
        }
        return null;
      }

      const remainingMs = policy.cooldownMs - elapsedMs;
      return {
        guard: 'cooldown_elapsed',
        code: 'COOLDOWN_ACTIVE',
        message: `Rotation cooldown active (${remainingMs}ms remaining). Pass force=true with a reason to override.`,
      };
    }

    return null;
  },
};

export const DEFAULT_TRANSITION_GUARDS: readonly TransitionGuard[] = [
  guardValidStateEdge,
  guardVersionMatch,
  guardActorAuthorized,
  guardStagedKeyPresent,
  guardOverlapWindowValid,
  guardVerificationCompleted,
  guardRollbackTargetAvailable,
  guardCooldownElapsed,
];

export function canTransitionState(
  fromState: SecretRotationState,
  toState: SecretRotationState,
): boolean {
  return (ALLOWED_TRANSITIONS[fromState] ?? []).includes(toState);
}

export function evaluateTransitionGuards(
  record: SecretRotationRecord,
  request: TransitionRequest,
  options?: {
    policy?: Partial<TransitionGuardPolicy>;
    guards?: readonly TransitionGuard[];
  },
): GuardEvaluationResult {
  const policy: TransitionGuardPolicy = {
    ...DEFAULT_TRANSITION_GUARD_POLICY,
    ...options?.policy,
  };
  const guards = options?.guards ?? DEFAULT_TRANSITION_GUARDS;
  const now = request.now ?? new Date();

  const ctx: TransitionGuardContext = {
    record,
    request,
    policy,
    now,
  };

  const checkedGuards: string[] = [];
  const violations: TransitionGuardViolation[] = [];

  for (const guard of guards) {
    checkedGuards.push(guard.name);
    const violation = guard.evaluate(ctx);
    if (violation) {
      violations.push(violation);
    }
  }

  return {
    allowed: violations.length === 0,
    checkedGuards,
    violations,
  };
}
