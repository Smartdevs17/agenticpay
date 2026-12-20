/**
 * Escrow release events (#1734).
 *
 * Every decision `EscrowReleaseService` makes is emitted here exactly once, as
 * one structured `escrow_release.*` log line, a counter keyed by event name and
 * jurisdiction, and (for decisions that ran a payout rail) a trace span.
 * Payee account references never appear; amounts and jurisdictions do, because
 * operators route and reconcile on them.
 */

export type EscrowReleaseEventName =
  | 'escrow_release.released'
  | 'escrow_release.held'
  | 'escrow_release.review_required'
  | 'escrow_release.blocked'
  | 'escrow_release.failed'
  | 'escrow_release.rail_failover'
  | 'escrow_release.rejected';

export interface EscrowReleaseEvent {
  name: EscrowReleaseEventName;
  escrowId?: string;
  releaseId?: string;
  /** Jurisdiction of the payee as requested, e.g. `US-CA`. */
  jurisdiction?: string;
  /** The routing rule that matched: the subdivision, its country, or `*`. */
  matchedRule?: string;
  rail?: string;
  amountMinor?: string;
  withheldMinor?: string;
  reason?: string;
  retryable?: boolean;
  correlationId?: string;
}

export interface EscrowReleaseSpan {
  name: 'escrow_release.execute';
  releaseId: string;
  escrowId: string;
  jurisdiction: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
}

export interface EscrowReleaseEvents {
  emit(event: EscrowReleaseEvent): void;
  trace(span: EscrowReleaseSpan): void;
  /** Counters keyed `<event>` and `<event>.<jurisdiction>`. */
  snapshot(): Readonly<Record<string, number>>;
}

export function createEscrowReleaseEvents(
  options: {
    write?: (line: string) => void;
    onTrace?: (span: EscrowReleaseSpan) => void;
  } = {},
): EscrowReleaseEvents {
  const write = options.write ?? ((line: string) => console.info(line));
  const counters = new Map<string, number>();
  const bump = (key: string) => counters.set(key, (counters.get(key) ?? 0) + 1);
  return {
    emit(event) {
      bump(event.name);
      if (event.jurisdiction) bump(`${event.name}.${event.jurisdiction}`);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'escrow-release', event: name, ...fields }));
      } catch {
        // Observability must never block a release.
      }
    },
    trace(span) {
      try {
        options.onTrace?.(span);
      } catch {
        // Observability must never block a release.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}
