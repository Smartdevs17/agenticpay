# Secret Rotation State Machine & Transition Guards

`backend/src/events/secret_rotation` and `backend/src/services/secret_rotation.ts` implement a guarded finite state machine for rotating webhook and provider signing secrets without silent state drift or plaintext leakage.

## State Machine

```text
idle ──► scheduled ──► staging ──► dual_active ──► verifying ──► committing ──► completed
  ▲          │            │             │              │              │             │
  │          ▼            ▼             ▼              ▼              ▼             │
  └─────── failed ◄─── rolling_back ◄───┴──────────────┴──────────────┘             │
                          │                                                         │
                          ▼                                                         │
                     rolled_back ───────────────────────────────────────────────────┘
```

## Explicit Transition Guards

Every transition passes through `evaluateTransitionGuards` in deterministic order:

| Guard | Error Code | Protection |
| --- | --- | --- |
| `valid_state_edge` | `INVALID_STATE_TRANSITION` | Enforces `ALLOWED_TRANSITIONS` directed graph |
| `optimistic_version_match` | `VERSION_CONFLICT` | Prevents split-brain concurrent rotations via `expectedVersion` |
| `actor_required` | `ACTOR_REQUIRED` | Requires a non-empty actor identifier on every state change |
| `staged_key_present` | `STAGED_KEY_MISSING`, `STAGED_KEY_DUPLICATE` | Requires a staged key distinct from `activeKey` before staging/overlap/commit |
| `overlap_window_valid` | `INVALID_OVERLAP_WINDOW`, `OVERLAP_WINDOW_EXPIRED` | Bounds dual-active overlap (`1s`..`30d`) and blocks late commits after expiry |
| `verification_completed` | `VERIFICATION_REQUIRED` | Prevents committing an unverified staged secret |
| `rollback_target_available` | `ROLLBACK_TARGET_MISSING`, `REASON_REQUIRED` | Ensures rollback target exists and records a mandatory audit reason |
| `cooldown_elapsed` | `COOLDOWN_ACTIVE`, `REASON_REQUIRED` | Blocks rapid re-rotation thrashing unless `force: true` with an explicit reason |

## Security & Observability

- **Zero plaintext persistence:** Records, transition history, domain events, logs, metrics, and traces store only `keyId` and SHA-256 `fingerprint` values. `redactSecretMetadata` strips sensitive keys from metadata payloads.
- **Domain events (`SecretRotationEventBus`):** Emits `secret_rotation.transitioned`, `secret_rotation.transition_rejected`, `secret_rotation.overlap_expired`, `secret_rotation.rolled_back`, and `secret_rotation.completed` with isolated subscriber error capture.
- **Observability hooks (`SecretRotationObservabilityHooks`):** Wire `onLog`, `onMetric`, and `onTrace` to capture transition counts, rejection counts by guard code, overlap expirations, and transition latency spans.

## Running Tests

```bash
cd backend
npx vitest run src/events/secret_rotation/secret_rotation.events.test.ts src/services/__tests__/secret_rotation.test.ts
```
