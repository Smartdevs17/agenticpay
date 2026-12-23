# AML Screening Result Per-Region Routing (`#1723`)

Routes `AmlScreeningResultEvent` records to region-specific compliance queues (`US`, `EU`, `UK`, `SG`, `APAC`, `LATAM`, and `GLOBAL` fallback).

## Key Guarantees
- **Regional policy enforcement:** Applies region-specific risk thresholds, PEP manual-signoff escalation, and immediate sanctions blocking without ever downgrading provider severity.
- **Deterministic deduplication:** Suppresses duplicate `eventId` deliveries within a bounded TTL window.
- **Fail-closed validation & dead-lettering:** Rejects malformed payloads before dispatch, supports regional fallback transports, and records unroutable events in a dead-letter buffer with telemetry hooks.
