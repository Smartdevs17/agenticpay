/** Shared event sink for KYC packet modules. */
export type KycEventName =
  | 'kyc_packet.received'
  | 'kyc_packet.transitioned'
  | 'kyc_packet.transition_rejected'
  | 'kyc_packet.persistence_conflict'
  | 'kyc_packet.webhook_applied'
  | 'kyc_packet.webhook_duplicate'
  | 'kyc_packet.webhook_refused'
  | 'kyc_packet.signature_rejected'
  | 'kyc_packet.progress_started'
  | 'kyc_packet.progress_resumed'
  | 'kyc_packet.progress_step_recorded'
  | 'kyc_packet.progress_step_duplicate'
  | 'kyc_packet.progress_step_rejected'
  | 'kyc_packet.progress_conflict_retried'
  | 'kyc_packet.progress_completed'
  | 'kyc_packet.progress_abandoned';

export interface KycEventSink {
  emit(event: { name: KycEventName; [key: string]: unknown }): void;
}

export interface KycPacketEvents extends KycEventSink {
  snapshot(): Readonly<Record<string, number>>;
}

/** Structured JSON-line logger plus counters keyed by event name and reason. */
export function createKycPacketEvents(
  write: (line: string) => void = (line) => console.info(line),
): KycPacketEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${String(event.reason)}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'kyc-packet', event: name, ...fields }));
      } catch {
        // Observability must never break packet processing.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}
