# Public API Refund Workflow (`#1716`)

Implements the refund workflow repository and state machine (`backend/prisma/refund_workflow`) paired with refund webhook lifecycle event publishing (`backend/src/webhooks/refund_workflow.ts`).

## Key Capabilities
- Tenant-scoped idempotent refund creation with cumulative partial-refund cap enforcement.
- Strict transition graph (`requested -> processing -> succeeded | failed`, `requested -> canceled`) that automatically releases balance when a refund fails or is canceled.
- Public API webhook emitter publishing `refund.requested`, `refund.succeeded`, `refund.failed`, and `refund.canceled` events.
