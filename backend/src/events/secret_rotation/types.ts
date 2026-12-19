export type SecretRotationState =
  | 'idle'
  | 'scheduled'
  | 'staging'
  | 'dual_active'
  | 'verifying'
  | 'committing'
  | 'completed'
  | 'rolling_back'
  | 'rolled_back'
  | 'failed';

export type SecretRotationTrigger =
  | 'schedule'
  | 'stage'
  | 'activate_overlap'
  | 'verify'
  | 'commit'
  | 'complete'
  | 'rollback'
  | 'complete_rollback'
  | 'fail'
  | 'reset';

export type TransitionGuardErrorCode =
  | 'INVALID_STATE_TRANSITION'
  | 'VERSION_CONFLICT'
  | 'ACTOR_REQUIRED'
  | 'STAGED_KEY_MISSING'
  | 'STAGED_KEY_DUPLICATE'
  | 'INVALID_OVERLAP_WINDOW'
  | 'OVERLAP_WINDOW_EXPIRED'
  | 'VERIFICATION_REQUIRED'
  | 'ROLLBACK_TARGET_MISSING'
  | 'COOLDOWN_ACTIVE'
  | 'REASON_REQUIRED';

export interface TransitionGuardViolation {
  guard: string;
  code: TransitionGuardErrorCode;
  message: string;
}

export interface GuardEvaluationResult {
  allowed: boolean;
  checkedGuards: string[];
  violations: TransitionGuardViolation[];
}

export interface SecretKeyDescriptor {
  keyId: string;
  fingerprint: string;
  createdAt: string;
}

export interface SecretTransitionEntry {
  fromState: SecretRotationState;
  toState: SecretRotationState;
  trigger: SecretRotationTrigger;
  actor: string;
  version: number;
  occurredAt: string;
  correlationId?: string;
  reason?: string;
}

export interface SecretRotationRecord {
  secretId: string;
  provider: string;
  state: SecretRotationState;
  version: number;
  activeKey: SecretKeyDescriptor;
  stagedKey?: SecretKeyDescriptor;
  previousKey?: SecretKeyDescriptor;
  overlapMs?: number;
  overlapExpiresAt?: string;
  verifiedAt?: string;
  lastCompletedAt?: string;
  lastError?: string;
  correlationId?: string;
  createdAt: string;
  updatedAt: string;
  history: readonly SecretTransitionEntry[];
}

export interface TransitionRequest {
  toState: SecretRotationState;
  trigger: SecretRotationTrigger;
  actor: string;
  expectedVersion?: number;
  stagedKey?: SecretKeyDescriptor;
  overlapMs?: number;
  verified?: boolean;
  force?: boolean;
  reason?: string;
  correlationId?: string;
  now?: Date;
}

export interface TransitionGuardPolicy {
  minOverlapMs: number;
  maxOverlapMs: number;
  cooldownMs: number;
}

export const DEFAULT_TRANSITION_GUARD_POLICY: Readonly<TransitionGuardPolicy> = {
  minOverlapMs: 1_000,
  maxOverlapMs: 30 * 24 * 60 * 60 * 1_000, // 30 days
  cooldownMs: 5 * 60 * 1_000, // 5 minutes
};

export type SecretRotationEventType =
  | 'secret_rotation.transitioned'
  | 'secret_rotation.transition_rejected'
  | 'secret_rotation.overlap_expired'
  | 'secret_rotation.rolled_back'
  | 'secret_rotation.completed';

export interface SecretRotationEventPayload {
  secretId: string;
  provider: string;
  fromState: SecretRotationState;
  toState: SecretRotationState;
  trigger: SecretRotationTrigger;
  actor: string;
  version: number;
  activeKeyId: string;
  stagedKeyId?: string;
  previousKeyId?: string;
  overlapExpiresAt?: string;
  reason?: string;
  violations?: readonly TransitionGuardViolation[];
}

export interface SecretRotationEvent {
  id: string;
  type: SecretRotationEventType;
  occurredAt: string;
  correlationId?: string;
  payload: SecretRotationEventPayload;
}

export type SecretRotationEventHandler = (
  event: SecretRotationEvent,
) => void | Promise<void>;

export interface SecretRotationLogEntry {
  level: 'info' | 'warn' | 'error';
  message: string;
  secretId: string;
  provider: string;
  fromState: SecretRotationState;
  toState: SecretRotationState;
  trigger: SecretRotationTrigger;
  actor: string;
  version: number;
  correlationId?: string;
  violations?: readonly TransitionGuardViolation[];
  timestamp: string;
}

export interface SecretRotationMetric {
  name:
    | 'secret_rotation.transition.count'
    | 'secret_rotation.transition.rejected'
    | 'secret_rotation.transition.duration_ms'
    | 'secret_rotation.overlap.expired';
  value: number;
  tags: Record<string, string>;
  timestamp: string;
}

export interface SecretRotationTraceSpan {
  name: string;
  secretId: string;
  correlationId?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
}

export interface SecretRotationObservabilityHooks {
  onLog?: (entry: SecretRotationLogEntry) => void;
  onMetric?: (metric: SecretRotationMetric) => void;
  onTrace?: (span: SecretRotationTraceSpan) => void;
}
