export {
  DEFAULT_TRANSITION_GUARD_POLICY,
  type GuardEvaluationResult,
  type SecretKeyDescriptor,
  type SecretRotationEvent,
  type SecretRotationEventHandler,
  type SecretRotationEventPayload,
  type SecretRotationEventType,
  type SecretRotationLogEntry,
  type SecretRotationMetric,
  type SecretRotationObservabilityHooks,
  type SecretRotationRecord,
  type SecretRotationState,
  type SecretRotationTraceSpan,
  type SecretRotationTrigger,
  type SecretTransitionEntry,
  type TransitionGuardErrorCode,
  type TransitionGuardPolicy,
  type TransitionGuardViolation,
  type TransitionRequest,
} from './types.js';

export {
  ALLOWED_TRANSITIONS,
  DEFAULT_TRANSITION_GUARDS,
  canTransitionState,
  evaluateTransitionGuards,
  guardActorAuthorized,
  guardCooldownElapsed,
  guardOverlapWindowValid,
  guardRollbackTargetAvailable,
  guardStagedKeyPresent,
  guardValidStateEdge,
  guardVerificationCompleted,
  guardVersionMatch,
  type TransitionGuard,
  type TransitionGuardContext,
} from './guards.js';

export {
  SecretRotationEventBus,
  redactSecretMetadata,
  type FailedEventDelivery,
} from './events.js';
