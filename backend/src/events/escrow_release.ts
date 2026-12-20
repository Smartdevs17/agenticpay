/**
 * Escrow release observability events and typed event bus (#1734).
 *
 * Every routing decision, release execution, compliance hold, jurisdictional
 * refusal, idempotent replay, and rail failure emits a structured
 * `escrow_release.*` event with non-sensitive metadata only.
 */

export type EscrowReleaseEventName =
  | 'escrow_release.routed'
  | 'escrow_release.released'
  | 'escrow_release.held'
  | 'escrow_release.blocked'
  | 'escrow_release.replayed'
  | 'escrow_release.failed';

export interface EscrowReleaseEvent {
  name: EscrowReleaseEventName;
  /** Unix epoch milliseconds when the event was produced. */
  timestamp: number;
  escrowId: string;
  tenantId: string;
  jurisdiction?: string;
  matchedRule?: string;
  rail?: string;
  currency?: string;
  amountMinor?: number;
  releaseId?: string;
  idempotencyKey?: string;
  correlationId?: string;
  reason?: string;
  complianceTags?: readonly string[];
}

export type EscrowReleaseEventInput = Omit<EscrowReleaseEvent, 'timestamp'> & {
  timestamp?: number;
};

export type EscrowReleaseEventListener = (event: EscrowReleaseEvent) => void;

export interface EscrowReleaseEventSink {
  emit(event: EscrowReleaseEventInput): EscrowReleaseEvent;
  snapshot(): Readonly<Record<string, number>>;
}

const REDACTED_PATTERN = /\b(sk|pk|sec|secret|token|key)_[A-Za-z0-9_-]{8,}\b/gi;

function sanitizeReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return reason.replace(REDACTED_PATTERN, '[REDACTED]').slice(0, 240);
}

/** Build a normalized, secret-free escrow release event payload. */
export function buildEscrowReleaseEvent(
  input: EscrowReleaseEventInput,
  now: () => number = Date.now,
): EscrowReleaseEvent {
  const event: EscrowReleaseEvent = {
    name: input.name,
    timestamp: input.timestamp ?? now(),
    escrowId: input.escrowId,
    tenantId: input.tenantId,
  };
  if (input.jurisdiction !== undefined) event.jurisdiction = input.jurisdiction;
  if (input.matchedRule !== undefined) event.matchedRule = input.matchedRule;
  if (input.rail !== undefined) event.rail = input.rail;
  if (input.currency !== undefined) event.currency = input.currency;
  if (input.amountMinor !== undefined) event.amountMinor = input.amountMinor;
  if (input.releaseId !== undefined) event.releaseId = input.releaseId;
  if (input.idempotencyKey !== undefined) event.idempotencyKey = input.idempotencyKey;
  if (input.correlationId !== undefined) event.correlationId = input.correlationId;
  const cleanReason = sanitizeReason(input.reason);
  if (cleanReason !== undefined) event.reason = cleanReason;
  if (input.complianceTags !== undefined && input.complianceTags.length > 0) {
    event.complianceTags = [...input.complianceTags];
  }
  return event;
}

/**
 * In-memory event bus for escrow release telemetry, fan-out subscriptions, and
 * counter snapshots. Observer errors are isolated so telemetry never disrupts
 * settlement release execution.
 */
export class EscrowReleaseEventBus implements EscrowReleaseEventSink {
  private readonly listeners = new Set<EscrowReleaseEventListener>();
  private readonly counters = new Map<string, number>();
  private readonly records: EscrowReleaseEvent[] = [];
  private readonly maxHistory: number;
  private readonly now: () => number;
  private readonly write?: (line: string) => void;

  constructor(options: {
    now?: () => number;
    maxHistory?: number;
    write?: (line: string) => void;
  } = {}) {
    this.now = options.now ?? Date.now;
    this.maxHistory = Math.max(0, options.maxHistory ?? 500);
    this.write = options.write;
  }

  subscribe(listener: EscrowReleaseEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(input: EscrowReleaseEventInput): EscrowReleaseEvent {
    const event = buildEscrowReleaseEvent(input, this.now);
    const metricKey = event.reason ? `${event.name}.${event.reason}` : event.name;
    this.counters.set(metricKey, (this.counters.get(metricKey) ?? 0) + 1);
    this.counters.set(event.name, (this.counters.get(event.name) ?? 0) + (event.reason ? 1 : 0));

    if (this.maxHistory > 0) {
      this.records.push(event);
      if (this.records.length > this.maxHistory) {
        this.records.shift();
      }
    }

    if (this.write) {
      try {
        const { name, ...fields } = event;
        this.write(JSON.stringify({ service: 'escrow-release', event: name, ...fields }));
      } catch {
        // Observability writes must never disrupt escrow release handling.
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors are isolated from settlement execution.
      }
    }

    return event;
  }

  history(): readonly EscrowReleaseEvent[] {
    return this.records.map((entry) => ({
      ...entry,
      ...(entry.complianceTags ? { complianceTags: [...entry.complianceTags] } : {}),
    }));
  }

  snapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }
}

/** Create a structured JSON line sink backed by `EscrowReleaseEventBus`. */
export function createEscrowReleaseEventSink(
  write: (line: string) => void = (line) => console.info(line),
  now: () => number = Date.now,
): EscrowReleaseEventBus {
  return new EscrowReleaseEventBus({ write, now });
}
