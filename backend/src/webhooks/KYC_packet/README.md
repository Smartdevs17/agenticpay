# KYC packet webhook and persistence boundary

A KYC packet stores metadata and document hashes only. Raw identity values and
document bytes never enter this module.

## Model and boundary (`backend/src/lib/KYC_packet.ts`)

- `KycPacket`: `packetId`, `customerId`, `provider`, `jurisdiction`,
  `documents` (type + SHA-256 hex), `status`, `version` and timestamps.
- `KycPacketRepository`: `load(packetId)` and `save(packet, expectedVersion)`.
  `expectedVersion` is the version the caller read (`null` when the packet must
  not exist yet). A stale write fails with
  `KycPacketPersistenceError('CONFLICT')`.
- `KycPacketService` owns the state machine:

  | Action | From | To |
  | --- | --- | --- |
  | `start_review` | `received` | `under_review` |
  | `verify` | `received`, `under_review` | `verified` |
  | `reject` (needs reason) | `received`, `under_review` | `rejected` |
  | `expire` | `received`, `under_review`, `verified` | `expired` |

  Expired packets cannot be verified or put under review.

## Webhook (`backend/src/webhooks/KYC_packet/index.ts`)

`KycPacketWebhook.handle(rawBody, signature)` verifies
`x-kyc-packet-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`
with secrets from `KYC_PACKET_WEBHOOK_SECRETS` (at least 32 characters per
secret, 300 s tolerance) and dispatches by event type:

- `kyc.packet.submitted`: creates the packet (`received`)
- `kyc.packet.decided`: `{ packetId, decision: "verified" | "rejected", reviewerId, reason? }`

Additional rules:

- Raw fields such as `ssn`, `passport_number`, `document_number`, `file`,
  `content` or `documentImage` at any depth get `422 SENSITIVE_FIELD_REJECTED`.
- Event ids are processed once; retries return the original body with
  `duplicate: true`.
- Response codes: `200` applied, `400` invalid JSON or unknown event, `401` bad
  signature, `404` missing packet, `409` conflict or illegal transition, `413`
  body too large, `422` invalid fields or sensitive field, `503` unconfigured.
- Events are logged as `kyc_packet.*` JSON lines and counted in
  `createKycPacketEvents()`.

## Resumable progress (`backend/src/events/KYC_packet.ts`)

Providers that collect documents over several sessions assemble the packet
step by step instead of sending one `kyc.packet.submitted` event.
`KycPacketProgressTracker` keeps a checkpoint behind `KycPacketProgressStore`
(optimistic versions, like the packet repository) so a provider, or the app
after a crash or a lost response, continues where it stopped.

| Event | Data | Effect |
| --- | --- | --- |
| `kyc.packet.started` | `{ packetId, customerId, provider, jurisdiction, requiredDocuments }` | Opens progress. Sending it again with the same details resumes. |
| `kyc.packet.document_recorded` | `{ packetId, provider, sequence, type, sha256 }` | Applies step `sequence`. Sending a type again replaces its hash. |
| `kyc.packet.completed` | `{ packetId, provider }` | Creates the packet through `KycPacketService` once nothing is missing. |

Every success returns the checkpoint:
`{ packetId, status, nextSequence, collected, missing, ready, resumableUntil, version }`.

Rules:

- Steps apply in order. A step that skips ahead gets `409 OUT_OF_ORDER` with
  `nextSequence`. A replayed step with the same type and hash returns `200`
  with `duplicateStep: true`. A replay with different content gets
  `409 STEP_CONFLICT`.
- `OUT_OF_ORDER` and `CONFLICT` refusals are not cached under the event id, so
  the provider can redeliver the same event after sending the missing step.
- Only the provider that started the packet can add steps or complete it
  (`422 PROVIDER_MISMATCH`), and only declared document types are accepted.
- `kyc.packet.completed` with documents missing gets `409 INCOMPLETE` with the
  `missing` list. Completion can be retried. If an earlier attempt created the
  packet but failed before closing the progress record, the retry accepts the
  existing packet when its documents match.
- Progress can be resumed for 7 days (`resumeWindowSeconds`). After that it is
  `abandoned` and new steps get `409 PROGRESS_EXPIRED`.
- Concurrent writes are re-read and re-applied up to 3 times, then refused
  with `409 CONFLICT`.
- Events: `kyc_packet.progress_started`, `progress_resumed`,
  `progress_step_recorded`, `progress_step_duplicate`, `progress_step_rejected`
  (with the reason), `progress_conflict_retried`, `progress_completed` and
  `progress_abandoned`. They carry ids, sequence numbers and counts, never
  document hashes.

Tests: `backend/src/lib/KYC_packet.test.ts`,
`backend/src/events/KYC_packet.test.ts` and
`backend/src/webhooks/KYC_packet/index.test.ts`.
