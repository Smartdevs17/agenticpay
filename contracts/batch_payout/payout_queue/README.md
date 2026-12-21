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
