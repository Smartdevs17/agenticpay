import { PubSubBackoffPolicy, type BackoffEvent, type BackoffPolicyState } from "../../backend/prisma/backoff_policy";

export function createPortalBackoffStream(minDelayMs = 100, maxDelayMs = 30_000) {
  const policy = new PubSubBackoffPolicy(minDelayMs, maxDelayMs);
  return {
    push: (event: BackoffEvent): BackoffPolicyState => policy.publish(event),
    subscribe: (cb: (state: BackoffPolicyState) => void) => policy.subscribe(cb),
    current: (): BackoffPolicyState => policy.getState(),
  };
}
