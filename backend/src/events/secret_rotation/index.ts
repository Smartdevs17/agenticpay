/**
 * Events for secret rotation (#1791). The state machine that emits them is
 * `services/secret_rotation.ts`. Events never carry secret material.
 */

export type SecretRotationEventName =
  | 'secret_rotation.registered'
  | 'secret_rotation.staged'
  | 'secret_rotation.promoted'
  | 'secret_rotation.completed'
  | 'secret_rotation.aborted'
  | 'secret_rotation.rolled_back'
  | 'secret_rotation.revoked'
  | 'secret_rotation.denied';

export interface SecretRotationEvent {
  name: SecretRotationEventName;
  secretName: string;
  actorId?: string;
  from?: string;
  to?: string;
  reason?: string;
}

export interface SecretRotationEvents {
  emit(event: SecretRotationEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createSecretRotationEvents(
  write: (line: string) => void = (line) => console.info(line),
): SecretRotationEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      counters.set(event.name, (counters.get(event.name) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'secret-rotation', event: name, ...fields }));
      } catch {
        // Observability must never break rotation.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}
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
