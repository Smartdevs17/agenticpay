import { PubSubBackoffPolicy, type BackoffEvent, type BackoffPolicyState } from "../../backend/prisma/backoff_policy";
import {
  DeterministicBackoffEngine,
  type BackoffMetricsSnapshot,
  type BackoffPolicyConfig,
  type BackoffTelemetryEvent,
  type ReplayOutcomeInput,
  type ReplayTraceResult,
  type ScheduledAttempt,
} from "../../packages/payment-types/backoff_policy";

export function createPortalBackoffStream(minDelayMs = 100, maxDelayMs = 30_000) {
  const policy = new PubSubBackoffPolicy(minDelayMs, maxDelayMs);
  return {
    push: (event: BackoffEvent): BackoffPolicyState => policy.publish(event),
    subscribe: (cb: (state: BackoffPolicyState) => void) => policy.subscribe(cb),
    current: (): BackoffPolicyState => policy.getState(),
  };
}

export interface PortalReplayReport {
  policy: BackoffPolicyConfig;
  schedule: ScheduledAttempt[];
  trace: ReplayTraceResult;
  metrics: BackoffMetricsSnapshot;
  events: BackoffTelemetryEvent[];
}

export function createDeterministicBackoffReplayController(
  config: BackoffPolicyConfig,
  clock?: () => number
) {
  const events: BackoffTelemetryEvent[] = [];
  const engine = new DeterministicBackoffEngine(config, {
    onEvent: (event) => events.push(event),
    clock,
  });

  return {
    previewSchedule(replayKey: string, startAtMs: number): ScheduledAttempt[] {
      return engine.planSchedule(replayKey, startAtMs);
    },
    verifyReplay(
      replayKey: string,
      startAtMs: number,
      outcomes: readonly ReplayOutcomeInput[]
    ): PortalReplayReport {
      const schedule = engine.planSchedule(replayKey, startAtMs);
      const trace = engine.replay(replayKey, startAtMs, outcomes);
      return {
        policy: engine.getPolicy(),
        schedule,
        trace,
        metrics: engine.getMetrics(),
        events: [...events],
      };
    },
    getMetrics(): BackoffMetricsSnapshot {
      return engine.getMetrics();
    },
  };
}
