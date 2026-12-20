# Org Policy Snapshot with Resumable Progress

Implements deterministic, resumable organization policy snapshot generation across the Python ML service and TypeScript backend (#1756).

## Architecture

- **Python snapshot runner (`ml-service/app/org_policy_snapshot/__init__.py`)**:
  - Sorts rules deterministically by `rule_id`, computes canonical SHA-256 digests in bounded batches, and emits tamper-evident `SnapshotCheckpoint` records (`etag`, `cursor`, `running_digest`, `status`).
  - Supports `pause()`, crash recovery via `resume_from(checkpoint)`, and idempotent `finalize()` producing a canonical `OrgPolicySnapshot`.
  - Rejects tampered checkpoints (`CHECKPOINT_TAMPERED`), mismatched `policy_version` (`VERSION_MISMATCH`), and catalog drift (`CATALOG_CHANGED`).
- **TypeScript coordinator & checkpoint store (`backend/src/lib/org_policy_snapshot.ts`)**:
  - `OrgPolicySnapshotCoordinator` manages resumable snapshot jobs with optimistic cursor concurrency (`expectedCursor`), HMAC-SHA256 signed checkpoint serialization (`serializeCheckpoint` / `deserializeCheckpoint`), pause/resume/fail recovery, and canonical SHA-256 snapshot digest verification.
  - Emits structured JSON telemetry events and counter snapshots without external dependencies (`node:crypto` only).

## Running Tests

```bash
cd ml-service && PYTHONPATH=. python3 -m pytest tests/test_org_policy_snapshot.py
npx vitest run backend/src/lib/__tests__/org_policy_snapshot.test.ts
```
