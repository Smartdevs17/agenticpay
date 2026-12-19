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

Tests: `backend/src/lib/KYC_packet.test.ts` and
`backend/src/webhooks/KYC_packet/index.test.ts`.
