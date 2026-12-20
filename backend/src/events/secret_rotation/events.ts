import { randomUUID } from 'node:crypto';
import type {
  SecretRotationEvent,
  SecretRotationEventHandler,
  SecretRotationEventPayload,
  SecretRotationEventType,
  SecretRotationLogEntry,
  SecretRotationMetric,
  SecretRotationObservabilityHooks,
  SecretRotationTraceSpan,
} from './types.js';

const SENSITIVE_KEY_PATTERN = /(secret|token|password|plaintext|private[_-]?key)/i;

/**
 * Strips any accidental sensitive fields from untrusted metadata objects
 * before emitting logs, metrics, traces, or domain events.
 */
export function redactSecretMetadata<T extends Record<string, unknown>>(
  input: T,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key) && key !== 'secretId') {
      sanitized[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      sanitized[key] = redactSecretMetadata(value as Record<string, unknown>);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export interface FailedEventDelivery {
  eventId: string;
  eventType: SecretRotationEventType;
  handlerName: string;
  errorMessage: string;
  failedAt: string;
}

export class SecretRotationEventBus {
  private readonly listeners = new Map<
    SecretRotationEventType,
    Set<SecretRotationEventHandler>
  >();
  private readonly wildcardListeners = new Set<SecretRotationEventHandler>();
  private readonly failedDeliveries: FailedEventDelivery[] = [];
  private hooks: SecretRotationObservabilityHooks;

  constructor(hooks: SecretRotationObservabilityHooks = {}) {
    this.hooks = hooks;
  }

  setObservabilityHooks(hooks: SecretRotationObservabilityHooks): void {
    this.hooks = hooks;
  }

  subscribe(
    type: SecretRotationEventType,
    handler: SecretRotationEventHandler,
  ): () => void {
    const set = this.listeners.get(type) ?? new Set<SecretRotationEventHandler>();
    set.add(handler);
    this.listeners.set(type, set);
    return () => {
      set.delete(handler);
    };
  }

  subscribeAll(handler: SecretRotationEventHandler): () => void {
    this.wildcardListeners.add(handler);
    return () => {
      this.wildcardListeners.delete(handler);
    };
  }

  getFailedDeliveries(): readonly FailedEventDelivery[] {
    return [...this.failedDeliveries];
  }

  clear(): void {
    this.listeners.clear();
    this.wildcardListeners.clear();
    this.failedDeliveries.length = 0;
  }

  async emit(
    type: SecretRotationEventType,
    payload: SecretRotationEventPayload,
    options?: { correlationId?: string; occurredAt?: string },
  ): Promise<SecretRotationEvent> {
    const event: SecretRotationEvent = {
      id: `sre_${randomUUID()}`,
      type,
      occurredAt: options?.occurredAt ?? new Date().toISOString(),
      correlationId: options?.correlationId,
      payload: {
        ...payload,
        violations: payload.violations ? [...payload.violations] : undefined,
      },
    };

    const typed = this.listeners.get(type);
    const targets: SecretRotationEventHandler[] = [
      ...(typed ? Array.from(typed) : []),
      ...Array.from(this.wildcardListeners),
    ];

    await Promise.all(targets.map((handler) => this.invokeIsolated(handler, event)));
    return event;
  }

  recordLog(entry: SecretRotationLogEntry): void {
    try {
      this.hooks.onLog?.(entry);
    } catch {
      // Observability hooks must never break rotation state progression.
    }
  }

  recordMetric(metric: SecretRotationMetric): void {
    try {
      this.hooks.onMetric?.(metric);
    } catch {
      // Observability hooks must never break rotation state progression.
    }
  }

  recordTrace(span: SecretRotationTraceSpan): void {
    try {
      this.hooks.onTrace?.(span);
    } catch {
      // Observability hooks must never break rotation state progression.
    }
  }

  private async invokeIsolated(
    handler: SecretRotationEventHandler,
    event: SecretRotationEvent,
  ): Promise<void> {
    try {
      await handler(event);
    } catch (err) {
      this.failedDeliveries.push({
        eventId: event.id,
        eventType: event.type,
        handlerName: handler.name || 'anonymous',
        errorMessage: err instanceof Error ? err.message : String(err),
        failedAt: new Date().toISOString(),
      });
    }
  }
}
