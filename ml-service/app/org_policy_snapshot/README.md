# Org policy snapshot

Resumable snapshots of an organization's policy documents (Issue #1756).

An org policy snapshot freezes the policy documents for a set of subjects
(agents, merchants, workflows) at one point in time. Large organizations are
captured over several calls, so the tracker records one subject at a time in a
fixed order and persists progress behind an optimistic-version store. After a
crash, lost response or version conflict the capture resumes from
`next_sequence` instead of restarting.

The ML service lives in `ml-service/app/org_policy_snapshot/__init__.py`; the
backend mirror lives in `backend/src/lib/org_policy_snapshot.ts`. Both share
the same canonical JSON rules, error codes, event names and digest format, so
a snapshot built in one service verifies in the other.

## Lifecycle

1. `start({snapshot_id, organization_id, required_subjects})` opens progress
   (`collecting`, `next_sequence: 1`). Calling `start` again with the same
   identity resumes and logs `org_policy_snapshot.resumed`; a different
   organization or subject list for an existing id raises `SNAPSHOT_EXISTS`.
2. `record_policy(snapshot_id, {sequence, subject_id, policy, recorded_by})`
   records the next numbered subject. A replay with the same subject, policy
   digest and actor returns `duplicate=True` without bumping the version, even
   after the snapshot completed. Skipped sequences raise `OUT_OF_ORDER`,
   wrong ordering raises `SUBJECT_MISMATCH`, different content at an occupied
   sequence raises `ENTRY_CONFLICT`.
3. `checkpoint(snapshot_id)` / `resume(snapshot_id)` return collected and
   missing subjects plus `next_sequence`. `checkpoint` returns `None` for an
   unknown snapshot; `resume` raises `SNAPSHOT_NOT_FOUND`.
4. `complete(snapshot_id)` seals the snapshot once every subject is present
   and returns `{checkpoint, snapshot, already_completed}`. Incomplete work
   raises `INCOMPLETE` with the missing subjects and `next_sequence`; repeating
   `complete` on a sealed snapshot returns `already_completed=True`.
5. If `now` passes `resumable_until` while still `collecting`, the next
   checkpoint/resume/record/complete marks it `abandoned` once and logs
   `org_policy_snapshot.abandoned`. Further entries or completion raise
   `SNAPSHOT_EXPIRED`.

`OrgPolicySnapshotTracker` defaults to a 7-day resume window and 3 retries on
optimistic save conflicts. A custom `OrgPolicySnapshotStore` implements
`load(snapshot_id)` and `save(progress, expected_version)`; stale versions
must raise `OrgPolicySnapshotPersistenceError("CONFLICT", ...)` (TS:
`OrgPolicySnapshotPersistenceError` with code `CONFLICT`). Non-conflict store
errors propagate unchanged.

## Policy documents and digests

A policy document is `{"version": <positive integer>, "rules": [...]}` with at
most 64 rules. Each rule needs a unique `id` matching
`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$` and a non-empty `kind` up to 64
characters; extra fields are allowed. Canonical JSON is limited to 64 KiB,
nests at most 16 levels, sorts object keys, and allows only booleans, null,
strings, arrays, objects and safe integers (floats and big integers are
rejected so TypeScript and Python produce byte-identical input).

`validate_org_policy_document` returns the canonical policy, version and
SHA-256 of the canonical policy. `compute_org_policy_snapshot_digest` hashes
the canonical `{schemaVersion, snapshotId, organizationId, entries}` where each
entry contributes `subjectId`, `policyVersion`, `policyDigest` and `policy`;
timestamps and actors are excluded. `verify_org_policy_snapshot` checks shape,
ordered sequences, unique subjects, per-policy digests and the snapshot digest,
returning `{valid, reasons, entries}`.

Cross-language vector (asserted by both test suites):

```
policy  {"version":2,"rules":[{"id":"limit","kind":"max_amount","value":1000}]}
policy digest    3d36d2673af998ebfa5c555f0c4f050cec9c2a89574c998204063d814f638df2
snapshot digest  94f439700a8dab9b622cb4f65f0ecbe59e57e165acf087a4d841dd54d10977ef
```

## Errors

`OrgPolicySnapshotError` carries a stable `.code` and `.details`:

| Code | When |
| --- | --- |
| `INVALID_SNAPSHOT` | Invalid start input, snapshot id or tracker options |
| `INVALID_ENTRY` | Invalid sequence, subject, actor or policy document |
| `SNAPSHOT_EXISTS` | Same snapshot id with a different organization or subject list |
| `SNAPSHOT_NOT_FOUND` | Unknown snapshot id |
| `SNAPSHOT_CLOSED` | New entry after completion |
| `SNAPSHOT_EXPIRED` | Record or complete after the resume window |
| `OUT_OF_ORDER` | Entry sequence is not `next_sequence` |
| `SUBJECT_MISMATCH` | Entry subject differs from the required order |
| `ENTRY_CONFLICT` | Replay at an occupied sequence with different content |
| `INCOMPLETE` | Complete called while subjects are missing |
| `CONFLICT` | Optimistic store kept conflicting past the retry budget |

## Observability

`create_org_policy_snapshot_events(write)` returns a sink with counters and
JSON lines (`service: "org-policy-snapshot"`). Events: `started`, `resumed`,
`entry_recorded`, `entry_duplicate`, `conflict_retried`, `rejected` (with
`reason` set to the lowercased error code), `completed` and `abandoned`.
Events never include policy contents. Failures in the event sink or log write
callback are swallowed so observability cannot break progress.

## Tests

From `ml-service`:

```sh
python3 -m unittest tests/test_org_policy_snapshot.py
```

From `backend`:

```sh
npx vitest run src/lib/__tests__/org_policy_snapshot.test.ts
```

Both cover the shared digest vector, validation limits, lifecycle/replays,
restart/resume, rejection failures, expiry/abandonment, conflict retries,
sink/write failure isolation, tamper detection and event contents.
