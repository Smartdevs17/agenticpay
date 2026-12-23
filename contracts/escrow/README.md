# Escrow State Machine with Explicit Transition Guards

This module defines the canonical escrow lifecycle state machine and explicit transition guards for AgenticPay (Issue #1627).

Both implementations share the exact same state graph, terminal states, quorum rule, and rejection semantics:

- **Rust (`#![no_std]`)**: [`src/lib.rs`](./src/lib.rs) — zero-dependency crate (`agenticpay-escrow-fsm`) usable in WASM/Soroban contracts and native tests.
- **Backend TypeScript**: [`../../backend/src/services/escrow.ts`](../../backend/src/services/escrow.ts) — `EscrowService`, transition guards, `EscrowTransitionError`, defensive cloning, audit logging, and observability hooks.

## Lifecycle State Graph

```mermaid
stateDiagram-v2
    [*] --> pending: create
    pending --> funded: fund (non-empty txHash)
    pending --> expired: expire (now >= deadline)
    funded --> released: direct_release (client only)
    funded --> disputed: raise_dispute (client or freelancer)
    funded --> expired: expire (now >= deadline)
    disputed --> disputed: appeal_dispute (single-use, now <= appealDeadline)
    disputed --> released: resolve_dispute (release/split + quorum)
    disputed --> refunded: resolve_dispute (refund + quorum)
    disputed --> released: timeout_release (now >= deadline)
    released --> [*]
    refunded --> [*]
    expired --> [*]
```

Terminal states (`released`, `refunded`, `expired`) have no outgoing transitions.

## Transition & Guard Matrix

| Action | Allowed From | Target State | Key Guard Conditions |
| --- | --- | --- | --- |
| `create` | — | `pending` | Non-blank fields, `client != freelancer`, positive amount, `deadline > now`, non-empty unique arbitrators disjoint from parties |
| `fund` | `pending` | `funded` | Non-blank `txHash` |
| `direct_release` | `funded` | `released` | Actor must be `client` |
| `raise_dispute` | `funded` | `disputed` | Actor must be `client` or `freelancer`; sets `appealDeadline` |
| `resolve_dispute` | `disputed` | `released` / `refunded` | Unique, authorized arbitrators meeting `ceil(2 * N / 3)` quorum (fail closed when `N == 0`); `split` must sum to `100` |
| `appeal_dispute` | `disputed` | `disputed` | Not already appealed, non-blank target distinct from parties, `now <= appealDeadline` |
| `timeout_release` | `disputed` | `released` | `now >= deadline` |
| `expire` | `pending`, `funded` | `expired` | `now >= deadline` |

## Security Invariants Fixed

1. **Duplicate approver inflation**: `resolve_dispute` rejects duplicate entries in `approvedBy` so one arbitrator cannot satisfy quorum alone.
2. **Unauthorized approvers**: Every approver must exist in the active `arbitratorAddresses` set.
3. **Empty arbitrator quorum bypass**: `required_quorum(0)` / `calculateRequiredQuorum(0)` fails closed instead of returning `0`.
4. **Invalid split percentages**: `split` resolutions require finite `freelancerPercent` and `clientPercent` in `[0, 100]` summing to exactly `100`.
5. **Unauthorized dispute creation**: `raise_dispute` restricts callers to the escrow's `client` or `freelancer`.
6. **Unbounded appeals**: Appeals are single-use, cannot target either escrow party, and cannot execute after `appealDeadline`.
7. **Unreachable `expired` state**: Added explicit `expire` transition for `pending` and `funded` escrows once `now >= deadline`.
8. **External mutation safety**: `EscrowService` returns defensive clones so callers cannot mutate `status` or `arbitratorAddresses` directly.

## Observability

- Every `EscrowRecord` carries an append-only `transitions` array capturing `{ from, to, action, actor, at, details }`.
- `EscrowService` accepts optional `onTransition` and `onGuardRejected` callbacks and `now` clock injection.
- Accepted transitions emit `auditService.logAction` with `outcome: 'success'`, `beforeState`, and `afterState`.
- Rejected transitions emit `escrow.transition_rejected` with `outcome: 'failure'` and the typed `EscrowGuardErrorCode`.

## Verification

```bash
# Rust no_std crate
cargo test --manifest-path contracts/escrow/Cargo.toml
cargo check --manifest-path contracts/escrow/Cargo.toml

# Backend service tests, lint, and typecheck
cd backend && npx vitest run src/services/__tests__/escrow.test.ts
cd backend && npx eslint src/services/escrow.ts src/services/__tests__/escrow.test.ts
cd backend && npx tsc --noEmit
```
