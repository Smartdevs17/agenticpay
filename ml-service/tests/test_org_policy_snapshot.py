import copy
import unittest
from dataclasses import replace

from app.org_policy_snapshot import (
    InMemoryOrgPolicySnapshotStore,
    MAX_ORG_POLICY_RULES,
    OrgPolicySnapshotError,
    OrgPolicySnapshotPersistenceError,
    OrgPolicySnapshotStore,
    OrgPolicySnapshotTracker,
    canonical_json,
    compute_org_policy_snapshot_digest,
    create_org_policy_snapshot_events,
    validate_org_policy_document,
    verify_org_policy_snapshot,
)

POLICY_1 = {"version": 2, "rules": [{"id": "limit", "kind": "max_amount", "value": 1000}]}
POLICY_2 = {
    "version": 1,
    "rules": [
        {"id": "geo", "kind": "allowed_countries", "countries": ["DE", "FR"]},
        {"id": "cap", "kind": "daily_limit", "value": 50},
    ],
}
START = {
    "snapshot_id": "snap_1",
    "organization_id": "org_1",
    "required_subjects": ["agent_1", "agent_2"],
}


def error_code(action):
    try:
        action()
    except OrgPolicySnapshotError as error:
        return error.code, error.details
    raise AssertionError("expected OrgPolicySnapshotError")


class SnapshotFixture:
    def __init__(self, *, resume_window_seconds=60, max_conflict_retries=3):
        self.now_ms = 1_000_000
        self.lines = []
        self.events = create_org_policy_snapshot_events(self.lines.append)
        self.store = InMemoryOrgPolicySnapshotStore()
        self.tracker = OrgPolicySnapshotTracker(
            self.store,
            now=lambda: self.now_ms,
            events=self.events,
            resume_window_seconds=resume_window_seconds,
            max_conflict_retries=max_conflict_retries,
        )

    def set_now(self, seconds):
        self.now_ms = seconds * 1000


class CanonicalAndValidationTests(unittest.TestCase):
    def test_cross_language_digest_vector_matches_typescript(self):
        self.assertEqual(canonical_json({"b": 1, "a": [True, None, "x"]}), '{"a":[true,null,"x"],"b":1}')
        policy, version, digest = validate_org_policy_document(POLICY_1)
        self.assertEqual(version, 2)
        self.assertEqual(policy, POLICY_1)
        self.assertEqual(digest, "3d36d2673af998ebfa5c555f0c4f050cec9c2a89574c998204063d814f638df2")
        # Keep this vector identical to backend/src/lib/__tests__/org_policy_snapshot.test.ts.
        snapshot_digest = compute_org_policy_snapshot_digest(
            "snap_cross_lang",
            "org_demo",
            [
                {
                    "subject_id": "agent_1",
                    "policy_version": version,
                    "policy_digest": digest,
                    "policy": policy,
                }
            ],
        )
        self.assertEqual(snapshot_digest, "94f439700a8dab9b622cb4f65f0ecbe59e57e165acf087a4d841dd54d10977ef")

    def test_canonical_json_and_policy_validation_reject_bad_input(self):
        for value in (
            {"amount": 1.5},
            {"amount": 2**53},
            {"value": object()},
            {"value": {1: "non-string-key"}},
        ):
            with self.assertRaises(OrgPolicySnapshotError):
                canonical_json(value)
        with self.assertRaises(OrgPolicySnapshotError):
            canonical_json(None, "$", 17)

        invalid = [
            None,
            [],
            {"rules": []},
            {"version": 0, "rules": []},
            {"version": 1.5, "rules": []},
            {"version": True, "rules": []},
            {"version": 1, "rules": "nope"},
            {"version": 1, "rules": [{"id": f"r{i}", "kind": "cap"} for i in range(MAX_ORG_POLICY_RULES + 1)]},
            {"version": 1, "rules": [None]},
            {"version": 1, "rules": [{"id": "bad id", "kind": "cap"}]},
            {"version": 1, "rules": [{"id": "dup", "kind": "cap"}, {"id": "dup", "kind": "cap"}]},
            {"version": 1, "rules": [{"id": "r1", "kind": "   "}]},
            {"version": 1, "rules": [{"id": "r1", "kind": "k" * 65}]},
            {"version": 1, "rules": [{"id": "r1", "kind": "cap", "value": 2.5}]},
            {"version": 1, "rules": [{"id": "r1", "kind": "cap", "note": "x" * 70_000}]},
        ]
        for policy in invalid:
            with self.subTest(policy=policy if not isinstance(policy, dict) else "invalid"):
                with self.assertRaises(OrgPolicySnapshotError):
                    validate_org_policy_document(policy)


class SnapshotLifecycleTests(unittest.TestCase):
    def test_lifecycle_replay_incomplete_complete_and_verify(self):
        fx = SnapshotFixture()
        started = fx.tracker.start(START)
        self.assertEqual(started.next_sequence, 1)
        self.assertEqual(started.total, 2)
        self.assertEqual(started.collected, ())
        self.assertEqual(started.missing, ("agent_1", "agent_2"))
        self.assertEqual(started.version, 1)
        self.assertFalse(started.ready)
        self.assertIsNone(started.snapshot_digest)

        first = fx.tracker.record_policy(
            "snap_1",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        self.assertFalse(first.duplicate)
        self.assertEqual(first.checkpoint.next_sequence, 2)
        self.assertEqual(first.checkpoint.collected, ("agent_1",))
        self.assertEqual(first.checkpoint.missing, ("agent_2",))
        self.assertEqual(first.checkpoint.version, 2)

        replay = fx.tracker.record_policy(
            "snap_1",
            {
                "sequence": 1,
                "subjectId": "agent_1",
                "policy": {"rules": [{"value": 1000, "kind": "max_amount", "id": "limit"}], "version": 2},
                "recordedBy": "ops_1",
            },
        )
        self.assertTrue(replay.duplicate)
        self.assertEqual(replay.checkpoint.version, 2)

        code, details = error_code(lambda: fx.tracker.complete("snap_1"))
        self.assertEqual(code, "INCOMPLETE")
        self.assertEqual(details, {"missing": ["agent_2"], "next_sequence": 2})

        second = fx.tracker.record_policy(
            "snap_1",
            {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
        )
        self.assertTrue(second.checkpoint.ready)
        self.assertEqual(second.checkpoint.missing, ())
        self.assertEqual(second.checkpoint.collected, ("agent_1", "agent_2"))

        completed = fx.tracker.complete("snap_1")
        self.assertFalse(completed.already_completed)
        self.assertEqual(completed.checkpoint.status, "complete")
        self.assertEqual(completed.checkpoint.version, 4)
        self.assertEqual(completed.snapshot.schema_version, 1)
        self.assertEqual(completed.snapshot.snapshot_id, "snap_1")
        self.assertEqual([entry.subject_id for entry in completed.snapshot.entries], ["agent_1", "agent_2"])
        self.assertEqual(
            verify_org_policy_snapshot(completed.snapshot),
            verify_org_policy_snapshot(completed.snapshot),
        )
        verification = verify_org_policy_snapshot(completed.snapshot)
        self.assertTrue(verification.valid)
        self.assertEqual(verification.reasons, ())
        self.assertEqual(verification.entries, 2)

        retried = fx.tracker.complete("snap_1")
        self.assertTrue(retried.already_completed)
        self.assertEqual(retried.snapshot, completed.snapshot)

        late_replay = fx.tracker.record_policy(
            "snap_1",
            {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
        )
        self.assertTrue(late_replay.duplicate)
        self.assertEqual(late_replay.checkpoint.status, "complete")

        counts = fx.events.snapshot()
        self.assertEqual(counts["org_policy_snapshot.started"], 1)
        self.assertEqual(counts["org_policy_snapshot.entry_recorded"], 2)
        self.assertEqual(counts["org_policy_snapshot.entry_duplicate"], 2)
        self.assertEqual(counts["org_policy_snapshot.rejected.incomplete"], 1)
        self.assertEqual(counts["org_policy_snapshot.completed"], 1)
        self.assertEqual(len(fx.lines), 7)
        self.assertTrue(all('"service":"org-policy-snapshot"' in line for line in fx.lines))
        self.assertFalse(any("allowed_countries" in line or "max_amount" in line for line in fx.lines))

    def test_resume_from_persisted_progress(self):
        fx = SnapshotFixture()
        fx.tracker.start(START)
        fx.tracker.record_policy(
            "snap_1",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        lines = []
        restarted = OrgPolicySnapshotTracker(
            fx.store,
            now=lambda: 1_010_000,
            events=create_org_policy_snapshot_events(lines.append),
            resume_window_seconds=60,
        )
        continued = restarted.start(START)
        self.assertEqual(continued.next_sequence, 2)
        self.assertEqual(continued.collected, ("agent_1",))
        self.assertEqual(continued.missing, ("agent_2",))
        self.assertEqual(continued.version, 2)
        resumed = restarted.resume("snap_1")
        self.assertEqual(resumed.next_sequence, 2)

        code, _ = error_code(
            lambda: restarted.start({**START, "required_subjects": ["agent_2", "agent_1"]})
        )
        self.assertEqual(code, "SNAPSHOT_EXISTS")
        code, _ = error_code(lambda: restarted.start({**START, "organization_id": "org_2"}))
        self.assertEqual(code, "SNAPSHOT_EXISTS")
        self.assertIsNone(restarted.checkpoint("missing_snapshot"))
        code, _ = error_code(lambda: restarted.resume("missing_snapshot"))
        self.assertEqual(code, "SNAPSHOT_NOT_FOUND")

        restarted.record_policy(
            "snap_1",
            {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
        )
        completed = restarted.complete("snap_1")
        self.assertTrue(verify_org_policy_snapshot(completed.snapshot).valid)
        self.assertEqual(sum(1 for line in lines if '"event":"org_policy_snapshot.resumed"' in line), 2)

    def test_out_of_order_mismatch_conflict_and_invalid_entries(self):
        fx = SnapshotFixture()
        code, _ = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
            )
        )
        self.assertEqual(code, "SNAPSHOT_NOT_FOUND")
        fx.tracker.start(START)

        code, _ = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
            )
        )
        self.assertEqual(code, "OUT_OF_ORDER")
        code, details = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 1, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
            )
        )
        self.assertEqual(code, "SUBJECT_MISMATCH")
        self.assertEqual(details, {"expected_subject": "agent_1", "next_sequence": 1})

        fx.tracker.record_policy(
            "snap_1",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        code, details = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_2, "recorded_by": "ops_1"},
            )
        )
        self.assertEqual(code, "ENTRY_CONFLICT")
        self.assertEqual(details, {"sequence": 1, "next_sequence": 2})
        code, _ = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_2"},
            )
        )
        self.assertEqual(code, "ENTRY_CONFLICT")

        invalid_entries = [
            None,
            {"sequence": 0, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
            {"sequence": 1.5, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
            {"sequence": True, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
            {"sequence": 2, "subject_id": "bad id", "policy": POLICY_1, "recorded_by": "ops_1"},
            {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_1, "recorded_by": ""},
            {"sequence": 2, "subject_id": "agent_2", "policy": {"version": 1, "rules": [{"id": "r", "kind": ""}]}, "recorded_by": "ops_1"},
        ]
        for entry in invalid_entries:
            code, _ = error_code(lambda entry=entry: fx.tracker.record_policy("snap_1", entry))
            self.assertEqual(code, "INVALID_ENTRY")
        checkpoint = fx.tracker.checkpoint("snap_1")
        self.assertEqual(checkpoint.next_sequence, 2)
        self.assertEqual(checkpoint.version, 2)
        self.assertFalse(checkpoint.ready)
        counts = fx.events.snapshot()
        self.assertEqual(counts["org_policy_snapshot.rejected.out_of_order"], 1)
        self.assertEqual(counts["org_policy_snapshot.rejected.subject_mismatch"], 1)
        self.assertEqual(counts["org_policy_snapshot.rejected.entry_conflict"], 2)
        self.assertEqual(counts["org_policy_snapshot.rejected.invalid_entry"], len(invalid_entries))

        fx.tracker.record_policy(
            "snap_1",
            {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
        )
        fx.tracker.complete("snap_1")
        code, _ = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 3, "subject_id": "agent_3", "policy": POLICY_1, "recorded_by": "ops_1"},
            )
        )
        self.assertEqual(code, "SNAPSHOT_CLOSED")

    def test_validates_start_inputs_and_closed_snapshots(self):
        fx = SnapshotFixture()
        invalid_starts = [
            None,
            {"snapshot_id": "", "organization_id": "org_1", "required_subjects": ["a"]},
            {"snapshot_id": "snap_1", "organization_id": "bad org", "required_subjects": ["a"]},
            {"snapshot_id": "snap_1", "organization_id": "org_1", "required_subjects": []},
            {"snapshot_id": "snap_1", "organization_id": "org_1", "required_subjects": ["a", "a"]},
            {"snapshot_id": "snap_1", "organization_id": "org_1", "required_subjects": ["bad id"]},
            {"snapshot_id": "snap_1", "organization_id": "org_1", "required_subjects": [f"s{i}" for i in range(501)]},
        ]
        for raw in invalid_starts:
            code, _ = error_code(lambda raw=raw: fx.tracker.start(raw))
            self.assertEqual(code, "INVALID_SNAPSHOT")
        for action in (
            lambda: fx.tracker.checkpoint("bad id"),
            lambda: fx.tracker.resume("bad id"),
            lambda: fx.tracker.complete("bad id"),
        ):
            code, _ = error_code(action)
            self.assertEqual(code, "INVALID_SNAPSHOT")
        code, _ = error_code(lambda: fx.tracker.complete("unknown"))
        self.assertEqual(code, "SNAPSHOT_NOT_FOUND")

        fx.tracker.start({"snapshotId": "snap_2", "organizationId": "org_1", "requiredSubjects": ["agent_1"]})
        fx.tracker.record_policy(
            "snap_2",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        fx.tracker.complete("snap_2")
        code, _ = error_code(
            lambda: fx.tracker.record_policy(
                "snap_2",
                {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
            )
        )
        self.assertEqual(code, "SNAPSHOT_CLOSED")
        self.assertEqual(fx.events.snapshot()["org_policy_snapshot.rejected.snapshot_closed"], 1)

    def test_expiry_abandons_progress_once(self):
        fx = SnapshotFixture(resume_window_seconds=30)
        fx.set_now(100)
        started = fx.tracker.start(START)
        self.assertEqual(started.resumable_until, 130)
        fx.set_now(130)
        self.assertEqual(fx.tracker.resume("snap_1").status, "collecting")
        fx.set_now(131)
        expired = fx.tracker.checkpoint("snap_1")
        self.assertEqual(expired.status, "abandoned")
        self.assertFalse(expired.ready)
        self.assertEqual(fx.events.snapshot()["org_policy_snapshot.abandoned"], 1)
        self.assertEqual(fx.tracker.resume("snap_1").status, "abandoned")
        code, _ = error_code(
            lambda: fx.tracker.record_policy(
                "snap_1",
                {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
            )
        )
        self.assertEqual(code, "SNAPSHOT_EXPIRED")
        code, _ = error_code(lambda: fx.tracker.complete("snap_1"))
        self.assertEqual(code, "SNAPSHOT_EXPIRED")
        self.assertEqual(fx.events.snapshot()["org_policy_snapshot.abandoned"], 1)
        self.assertEqual(fx.tracker.start(START).status, "abandoned")


class SnapshotPersistenceAndVerificationTests(unittest.TestCase):
    def test_retries_conflicts_and_exhausted_budget(self):
        base = InMemoryOrgPolicySnapshotStore()
        state = {"failures": 1}

        class FlakyStore(OrgPolicySnapshotStore):
            def load(self, snapshot_id):
                return base.load(snapshot_id)

            def save(self, progress, expected_version):
                if len(progress.entries) == 1 and state["failures"] > 0:
                    state["failures"] -= 1
                    raise OrgPolicySnapshotPersistenceError("CONFLICT", "raced")
                base.save(progress, expected_version)

        events = create_org_policy_snapshot_events()
        tracker = OrgPolicySnapshotTracker(
            FlakyStore(),
            now=lambda: 1_000_000,
            events=events,
            resume_window_seconds=60,
            max_conflict_retries=2,
        )
        tracker.start(START)
        recorded = tracker.record_policy(
            "snap_1",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        self.assertEqual(recorded.checkpoint.version, 2)
        self.assertEqual(events.snapshot()["org_policy_snapshot.conflict_retried"], 1)

        class AlwaysConflict(OrgPolicySnapshotStore):
            def load(self, snapshot_id):
                return base.load(snapshot_id)

            def save(self, progress, expected_version):
                raise OrgPolicySnapshotPersistenceError("CONFLICT", "still racing")

        exhausted = OrgPolicySnapshotTracker(AlwaysConflict(), max_conflict_retries=1)
        code, _ = error_code(
            lambda: exhausted.record_policy(
                "snap_1",
                {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
            )
        )
        self.assertEqual(code, "CONFLICT")
        zero = OrgPolicySnapshotTracker(AlwaysConflict(), max_conflict_retries=0)
        code, _ = error_code(
            lambda: zero.record_policy(
                "snap_1",
                {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
            )
        )
        self.assertEqual(code, "CONFLICT")

        class BrokenStore(OrgPolicySnapshotStore):
            def load(self, snapshot_id):
                return None

            def save(self, progress, expected_version):
                raise OrgPolicySnapshotPersistenceError("INVALID_SNAPSHOT", "store corrupt")

        with self.assertRaises(OrgPolicySnapshotPersistenceError) as context:
            OrgPolicySnapshotTracker(BrokenStore()).start(START)
        self.assertEqual(context.exception.code, "INVALID_SNAPSHOT")

    def test_isolates_failures_and_validates_options(self):
        fx = SnapshotFixture()
        fx.tracker.start(START)
        fx.tracker.record_policy(
            "snap_1",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        loaded = fx.store.load("snap_1")
        self.assertEqual(len(loaded.entries), 1)
        loaded.entries[0].policy["rules"][0]["kind"] = "mutated"
        self.assertEqual(fx.store.load("snap_1").entries[0].policy["rules"][0]["kind"], "max_amount")
        self.assertEqual(loaded.snapshot_id, "snap_1")
        self.assertIsNot(loaded, fx.store.load("snap_1"))
        copy.deepcopy(loaded)

        class ThrowingEvents:
            def emit(self, event):
                raise RuntimeError("sink down")

            def snapshot(self):
                return {}

        resilient = OrgPolicySnapshotTracker(
            events=ThrowingEvents(), now=lambda: 1_000_000
        )
        resilient.start(START)
        resilient.record_policy(
            "snap_1",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        resilient.record_policy(
            "snap_1",
            {"sequence": 2, "subject_id": "agent_2", "policy": POLICY_2, "recorded_by": "ops_2"},
        )
        self.assertFalse(resilient.complete("snap_1").already_completed)

        def broken_write(_line):
            raise RuntimeError("stdout closed")

        failing_write = OrgPolicySnapshotTracker(
            events=create_org_policy_snapshot_events(broken_write)
        )
        self.assertEqual(failing_write.start(START).snapshot_id, "snap_1")

        with self.assertRaises(OrgPolicySnapshotError):
            OrgPolicySnapshotTracker(resume_window_seconds=0)
        with self.assertRaises(OrgPolicySnapshotError):
            OrgPolicySnapshotTracker(max_conflict_retries=-1)

    def test_detects_tampered_snapshots(self):
        fx = SnapshotFixture()
        fx.tracker.start({"snapshot_id": "snap_t", "organization_id": "org_t", "required_subjects": ["agent_1"]})
        fx.tracker.record_policy(
            "snap_t",
            {"sequence": 1, "subject_id": "agent_1", "policy": POLICY_1, "recorded_by": "ops_1"},
        )
        snapshot = fx.tracker.complete("snap_t").snapshot
        self.assertTrue(verify_org_policy_snapshot(snapshot).valid)
        self.assertIn("digest_format", verify_org_policy_snapshot(replace(snapshot, digest="nope")).reasons)
        self.assertIn("schema_version", verify_org_policy_snapshot(replace(snapshot, schema_version=2)).reasons)
        self.assertIn("snapshot_id", verify_org_policy_snapshot(replace(snapshot, snapshot_id="bad id")).reasons)
        self.assertIn("organization_id", verify_org_policy_snapshot(replace(snapshot, organization_id="")).reasons)

        tampered_entry = replace(
            snapshot.entries[0],
            policy={"version": 2, "rules": [{"id": "limit", "kind": "max_amount", "value": 9999}]},
        )
        tampered = verify_org_policy_snapshot(replace(snapshot, entries=(tampered_entry,)))
        self.assertFalse(tampered.valid)
        self.assertIn("policy_digest:1", tampered.reasons)
        self.assertIn("snapshot_digest", verify_org_policy_snapshot(replace(snapshot, digest="0" * 64)).reasons)
        bad_sequence = verify_org_policy_snapshot(replace(snapshot, entries=(replace(snapshot.entries[0], sequence=2),)))
        self.assertIn("sequence:2", bad_sequence.reasons)
        duplicate = verify_org_policy_snapshot(
            replace(
                snapshot,
                entries=(snapshot.entries[0], replace(snapshot.entries[0], sequence=2)),
            )
        )
        self.assertIn("subject_duplicate:agent_1", duplicate.reasons)
        self.assertEqual(verify_org_policy_snapshot(replace(snapshot, entries="nope")).reasons, ("entries_shape",))
        self.assertEqual(verify_org_policy_snapshot(None).reasons, ("shape",))
        self.assertIn("entry_shape:1", verify_org_policy_snapshot(replace(snapshot, entries=(None,))).reasons)

        # Acceptance covers camelCase dictionaries from JSON persistence too.
        as_dict = {
            "schemaVersion": snapshot.schema_version,
            "snapshotId": snapshot.snapshot_id,
            "organizationId": snapshot.organization_id,
            "completedAt": snapshot.completed_at,
            "entries": [
                {
                    "sequence": entry.sequence,
                    "subjectId": entry.subject_id,
                    "policyVersion": entry.policy_version,
                    "policyDigest": entry.policy_digest,
                    "policy": entry.policy,
                    "recordedAt": entry.recorded_at,
                    "recordedBy": entry.recorded_by,
                }
                for entry in snapshot.entries
            ],
            "digest": snapshot.digest,
        }
        self.assertTrue(verify_org_policy_snapshot(as_dict).valid)
        self.assertEqual(
            compute_org_policy_snapshot_digest(snapshot.snapshot_id, snapshot.organization_id, as_dict["entries"]),
            snapshot.digest,
        )


if __name__ == "__main__":
    unittest.main()
