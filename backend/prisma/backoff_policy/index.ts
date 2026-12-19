/**
 * Adaptive backoff policy shrunk via pub-sub health/recovery event stream (#1794).
 */

export interface BackoffPolicyState {
  currentDelayMs: number;
  minDelayMs: number;
  maxDelayMs: number;
  consecutiveHealthy: number;
}

export type BackoffEvent =
  | { type: "success" }
  | { type: "failure" }
  | { type: "reset" };

export class PubSubBackoffPolicy {
  private state: BackoffPolicyState;
  private listeners = new Set<(state: BackoffPolicyState) => void>();

  constructor(minDelayMs = 100, maxDelayMs = 30_000) {
    this.state = {
      currentDelayMs: minDelayMs,
      minDelayMs,
      maxDelayMs,
      consecutiveHealthy: 0,
    };
  }

  subscribe(listener: (state: BackoffPolicyState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(event: BackoffEvent): BackoffPolicyState {
    if (event.type === "reset") {
      this.state = { ...this.state, currentDelayMs: this.state.minDelayMs, consecutiveHealthy: 0 };
    } else if (event.type === "failure") {
      this.state = {
        ...this.state,
        currentDelayMs: Math.min(this.state.maxDelayMs, this.state.currentDelayMs * 2),
        consecutiveHealthy: 0,
      };
    } else {
      const nextHealthy = this.state.consecutiveHealthy + 1;
      const shrunk = Math.max(this.state.minDelayMs, Math.floor(this.state.currentDelayMs / 2));
      this.state = {
        ...this.state,
        currentDelayMs: shrunk,
        consecutiveHealthy: nextHealthy,
      };
    }
    const snapshot = { ...this.state };
    for (const listener of this.listeners) listener(snapshot);
    return snapshot;
  }

  getState(): BackoffPolicyState {
    return { ...this.state };
  }
}
