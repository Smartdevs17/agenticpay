# Escrow customer notifications

The catalogue of escrow lifecycle events a customer is notified about (#1788). It is pure TypeScript with no I/O. The backend's typed server actions in `backend/src/services/customer_notification.ts` are the only senders.

## Events

| Type | Payload | Priority |
| --- | --- | --- |
| `escrow.funded` | `escrowId`, `amount`, `asset` | normal |
| `milestone.released` | `escrowId`, `milestoneId`, `amount`, `asset` | normal |
| `escrow.disputed` | `escrowId`, `disputeId` | high |
| `dispute.resolved` | `escrowId`, `disputeId`, `outcome` (`released`, `refunded`, `split`) | high |
| `escrow.refunded` | `escrowId`, `amount`, `asset` | normal |
| `escrow.expiring` | `escrowId`, `expiresAt` (ISO-8601, normalised to UTC) | urgent |

Field rules:

- Ids are 1 to 128 characters from letters, digits and `.`, `_`, `:`, `-`.
- `amount` is a positive decimal string with at most 7 fractional digits.
- `asset` is 1 to 12 upper-case letters or digits.
- Unknown fields are rejected, so a producer's typo shows up as an error instead of a missing value.

## API

- `parseEscrowNotification(type, payload)` returns `{ ok: true, notification }` or `{ ok: false, issues }`, listing every bad field.
- `describeEscrowNotification(notification)` returns the title, body, priority and structured `data` for channels.
- `escrowNotificationKey(notification)` identifies one occurrence of an event. Examples: `escrow.funded:<escrowId>`, and per milestone, dispute or expiry time where relevant.

## Server actions

`createCustomerNotificationActions({ dispatch, ... })` returns:

- one typed action per event: `escrowFunded`, `milestoneReleased`, `escrowDisputed`, `disputeResolved`, `escrowRefunded`, `escrowExpiring`;
- `notify(customerId, type, payload)` for sources that carry the type as data.

Each action resolves to exactly one of:

- `sent`, with the channels that delivered;
- `duplicate`, when the same event for the same customer was already sent within the dedupe window (24 hours by default). Concurrent deliveries of one event also collapse into one send.
- `rejected`, with the issues found; nothing was dispatched.
- `failed`, when no channel delivered or the dispatcher threw. Failures are not remembered, so a retry goes out.

`customerNotificationActions` is wired to the notification dispatcher. It logs every outcome as `{ type, status }`, with no customer data, and logs dispatcher errors.

## Tests

```bash
npx vitest run contracts/escrow/customer_notification
cd backend && npx vitest run src/services/__tests__/customer_notification.test.ts
```
