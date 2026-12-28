# Refund Workflow under the Public API (#1716)

Introduces a production-ready refund workflow persistence layer and signed
webhook receiver under the public API:

- `backend/prisma/refund_workflow/schema.prisma`: Prisma schema slice defining
  `RefundWorkflowRecord` and `RefundWorkflowAuditEvent`.
- `backend/prisma/refund_workflow/index.ts`: Finite-state machine
  (`requested -> approved -> processing -> succeeded | failed | cancelled`),
  idempotent refund creation, lossless BigInt over-refund protection, audit
  trail persistence, and observability event hooks.
- `backend/src/webhooks/refund_workflow.ts`: HMAC-SHA256 signed webhook
  receiver (`x-refund-workflow-signature`) supporting secret rotation, replay
  protection, event deduplication, structured JSON logging, and metrics.
