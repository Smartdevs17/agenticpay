# Secret rotation: partial failures and the receipt chain

A shared secret, such as a webhook signing secret, is used by several
consumers ("targets"). A rotation is safe to commit only after every required
target has the new key. Targets can fail independently, so a rotation can be
left half done. This runbook explains how the system handles that and what an
operator does in each case.

| Piece | Path |
| --- | --- |
| Per-secret state machine (stage, overlap, verify, commit, roll back) | `backend/src/services/secret_rotation.ts` |
| Rollout to targets: retries, commit, abort, resume | `backend/src/events/secret_rotation.ts` (`createSecretRotationFanout`) |
| Audit receipts and the rules they must follow | `contracts/receipt_chain/secret_rotation/index.ts` |

## How a rotation runs

1. `rotate({ secretId, rotationId })` stages a new key and opens the
   dual-active overlap (24 h by default). From then on, **both keys are
   accepted**.
2. The new key is installed on each target. A target that fails is retried up
   to 3 times. An error marked `retryable: false` is not retried.
3. Each run ends in one of these statuses:

| Status | Meaning | Old key | Action |
| --- | --- | --- | --- |
| `committed` | Every target has the new key | Retired | None |
| `committed_with_warnings` | Every required target has it, but an optional one does not | Retired | Fix the optional target. It cannot verify with the new key until it is updated. |
| `partial` | A required target is missing the key (`missingRequired`) | **Still trusted** | Fix the target, then `resume(rotationId)` before the overlap ends |
| `rolled_back` | The new key was removed from every target | Kept | None. Start a new rotation when ready. |
| `rollback_incomplete` | Some targets still hold the new key (`strandedTargets`) | Kept | See below |

`resume` installs the key only on targets that do not have it yet. If the
overlap window ends before every required target has the key, `resume` rolls
the rotation back instead of committing. A partial rotation therefore never
stays open indefinitely.

`abort(rotationId, reason)` gives up on a rotation. It removes the new key
from every target that has it and rolls the secret back to the old key.

The new key's plaintext is kept only in the orchestrator's memory, and only
while the rotation is open. It is not written to reports, logs, metrics, traces
or receipts. These carry the key id and its SHA-256 fingerprint instead. If the
process restarts during a `partial` rotation, the plaintext is lost. Wait for
the overlap to expire (the service rolls it back) or call `rollbackRotation`
on the service, and then start a new rotation.

## Receipts

Pass a `receipts` sink to `createSecretRotationFanout`. It receives every
step: `staged` (which lists the targets and whether each is required),
`installed`, `install_failed`, `committed`, `uninstalled`, `uninstall_failed`
and `rolled_back`. Append each one with `appendRotationReceipt`. Each receipt
commits to the digest of the receipt before it.

- `verifyRotationReceiptChain(receipts)` throws `CHAIN_BROKEN` with the index
  of the first receipt that is missing, reordered or edited.
- `summarizeRotation(receipts, rotationId)` replays a single rotation. It
  throws `ILLEGAL_TRANSITION` if the history breaks the rules, for example a
  `committed` receipt while a required target was not installed, an install
  during rollback, or any receipt after `committed`.

If the sink throws, the rotation continues: availability of the secret comes
first. The failure is logged as `secret_rotation.fanout.receipt_failed` and
counted in the `secret_rotation.fanout.receipt_failed` metric. **Alert on that
metric.** A gap in the receipts makes `summarizeRotation` reject the rotation
during audit.

## When a rollback is incomplete

`rollback_incomplete` means some targets in `strandedTargets` still accept the
new key, which the system has abandoned. Signatures made with that key still
verify there.

1. Check that the target is reachable again.
2. Call `resume(rotationId)`. On a rollback that did not finish, `resume`
   retries the uninstall. It does not reinstall anything. Repeat until the
   status is `rolled_back`.
3. If the target cannot be reached through its adapter, remove the key by hand
   with the target's own tooling. Then record an `uninstalled` receipt with the
   reason `manual cleanup`, followed by a `rolled_back` receipt.
   `summarizeRotation` then reports `rolled_back`.

## If the new key leaks during a rotation

Call `abort(rotationId, 'key exposure')` straight away. The old key stays in
use. Clear any `strandedTargets` as described above, then start a new rotation
with a new `rotationId`.

## Signals

| Signal | Meaning |
| --- | --- |
| `secret_rotation.fanout.target_install` `{target, outcome}` | One install attempt |
| `secret_rotation.fanout.target_uninstall` `{target, outcome}` | One uninstall attempt |
| `secret_rotation.fanout.settled` `{status}` | A rotate, resume or abort ended with this status |
| `secret_rotation.fanout.receipt_failed` `{action}` | A receipt was not recorded |
| Traces `secret_rotation.fanout.rotate`, `.resume`, `.abort` | One span per call, with `status` and the target count |

Page on `settled{status=rollback_incomplete}`. Warn on `settled{status=partial}`
that has not resumed within half of the overlap window.
