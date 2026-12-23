# Webhook delivery with human review

`createWebhookReviewGate({ policy, transport, store, events, now })` holds
matching deliveries until a person decides. Signing, egress checks and backoff
stay in the `transport` you pass in. Shared wire types are in
`packages/payment-types/webhook_delivery.ts`.

## Policy

A delivery is held when its `eventType` is in `reviewEventTypes`, its
`amountMinor` is at or above `reviewAmountMinor`, or the caller sets
`requireReview`. Anything else is sent immediately.

## Lifecycle

```
submit -> pending_review -> approved -> delivered | failed
                         -> rejected
                         -> expired            (reviewTtlMs, default 24 h)
failed -> retry() -> approved
```

- Reviews are tenant-scoped and the submitter cannot review their own delivery.
- State changes are compare-and-set, so two reviewers cannot send twice.
- Resubmitting an identical delivery returns the existing record; reusing the id
  for different content is `DELIVERY_CONFLICT`.
- `WEBHOOK_DELIVERY_HTTP_STATUS` maps error codes to HTTP statuses.

## Observability

One JSON line and a counter per event: `webhook_delivery.held`, `.approved`,
`.rejected`, `.expired`, `.delivered`, `.failed`, `.denied`.

## Limits

The default store is in memory. A production store must implement `insert` and
`replace` atomically. A process that dies while sending leaves the delivery in
`approved`; it is not resent automatically.
