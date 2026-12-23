# agenticpay-payout-queue

When a payout may enter the batch payout queue, and in what order queued payouts run (#1790). It is `no_std` with no dependencies, so Soroban contracts can link it. It builds for `wasm32v1-none`.

It is a standalone crate, not a member of the contracts crate, so it leaves the contracts build and lockfile unchanged.

## Rules

`check(&payout, now)` returns every reason a payout is refused, as a bit set:

| Code | Refused when |
| --- | --- |
| `invalid_id`, `invalid_batch_id`, `invalid_recipient` | the value is blank or longer than 128 bytes |
| `invalid_amount` | `amount <= 0` |
| `created_in_future` | `created_at > now + 300` (it would otherwise dodge the age limit) |
| `too_old` | `now - created_at > 86 400` (24 hours) |
| `scheduled_in_past` | `scheduled_for + 300 < now` |
| `scheduled_too_far` | `scheduled_for > now + 604 800` (7 days) |

Each limit is inclusive at its edge, and all arithmetic saturates.

- `is_due(&payout, now)`: the payout is admitted and `scheduled_for <= now`.
- `queue_order(a, b)`: earliest `scheduled_for`, then earliest `created_at`, then id bytes, so every replica drains the queue in the same order.

## Shared with the backend

TypeScript cannot link this crate. `backend/src/webhooks/payout_queue.ts` implements the same rules, taking its time limits from the backend's `payoutStalnessChecker`. `vectors.txt` lists the cases both must agree on, and both test suites run every line. A rule that changes on one side only fails a test, so edit `vectors.txt` together with both implementations.

The webhook adds two codes this crate cannot produce:

- `invalid_time`, for a JSON time that is not a non-negative safe integer;
- `duplicate_id`, for the same id twice in one batch.

## Webhook

`POST /api/v1/payout-queue/events` requires an edge service token with scope `edge:payout-queue`.

- `{ "event": "payout.queued", "payout": {...} }`
- `{ "event": "payout.batch", "payouts": [...] }`, with up to 500 payouts

Responses:

| Status | Meaning |
| --- | --- |
| `202` | `accepted` or `partial`. Admitted ids come back in queue order with a `due` flag, refused ones with their index and codes. |
| `422` | Nothing was admitted. |
| `400` | Malformed envelope. |
| `503` | The hand-off to the queue failed; retry. |

Counters for accepted payouts, refusals by code and malformed requests are available from `metrics()`. Refusals are logged with their codes.

## Tests

```bash
cargo test                      # in this directory
cd backend && npx vitest run src/webhooks/__tests__/payout_queue.test.ts
# `payout-queue` (`#![no_std]`)

Shared, zero-dependency `#![no_std]` crate for AgenticPay batch payout queue validation, lifecycle state transitions, staleness enforcement, and deterministic batch folding.

## Design Goals

- **Single source of truth:** Canonical timing bounds (`MAX_PAYOUT_AGE_SECONDS = 86_400`, `MAX_FUTURE_SCHEDULE_SECONDS = 604_800`, `CLOCK_SKEW_TOLERANCE_SECONDS = 300`) and status transitions mirrored by `backend/src/webhooks/payout_queue.ts`.
- **Zero heap allocation:** Stack-allocated `PayoutQueue<'a, const N: usize>` compatible with Soroban/WASM targets (`#![no_std]`, `#![forbid(unsafe_code)]`).
- **Explicit state machine:**
  - `Queued -> Processing | Expired | Cancelled`
  - `Processing -> Settled | Failed`
  - Terminal states (`Settled`, `Failed`, `Expired`, `Cancelled`) reject any further transition.
- **Overflow-safe folding:** `fold_payout_slice` and `PayoutQueue::fold_summary` compute totals with checked `u128` arithmetic.

## Verification

```bash
cd contracts/batch_payout/payout_queue
cargo test
```
