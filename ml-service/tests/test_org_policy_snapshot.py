from __future__ import annotations

import pytest

from app.org_policy_snapshot import (
    OrgPolicySnapshotRunner,
    PolicyRule,
    PolicySnapshotError,
    SnapshotCheckpoint,
    SnapshotEventSink,
)


class ManualClock:
    def __init__(self, start: float = 1_800_000_000.0) -> None:
        self._now = start

    def now(self) -> float:
        return self._now

    def advance(self, seconds: float) -> None:
        self._now += seconds


def sample_rules(count: int = 5) -> list[PolicyRule]:
    return [
        PolicyRule(
            rule_id=f"rule_{i:02d}",
            category="limits",
            effect="allow" if i % 2 == 0 else "review",
            version=1,
            limit_minor=10_000 * (i + 1),
            currency="usd",
            jurisdictions=("us", "gb"),
        )
        for i in range(count)
    ]


def test_resumes_from_serialized_checkpoint_and_matches_uninterrupted_digest() -> None:
    clock = ManualClock()
    rules = sample_rules(5)

    full_runner = OrgPolicySnapshotRunner(
        job_id="job_1",
        org_id="org_acme",
        policy_version=3,
        rules=rules,
        batch_size=2,
        clock=clock,
    )
    expected_snapshot = full_runner.run_to_completion()

    lines: list[str] = []
    sink = SnapshotEventSink(writer=lines.append)
    first_worker = OrgPolicySnapshotRunner(
        job_id="job_1",
        org_id="org_acme",
        policy_version=3,
        rules=list(reversed(rules)),  # unsorted input must normalize deterministically
        batch_size=2,
        clock=clock,
        events=sink,
    )
    cp1 = first_worker.step()
    assert cp1.cursor == 2
    assert cp1.status == "in_progress"
    assert cp1.progress_percent == 40.0

    # Simulate worker crash & persistence round-trip.
    persisted = cp1.to_dict()
    clock.advance(15.0)

    second_worker = OrgPolicySnapshotRunner(
        job_id="job_1",
        org_id="org_acme",
        policy_version=3,
        rules=rules,
        batch_size=2,
        clock=clock,
        events=sink,
    )
    restored = SnapshotCheckpoint.from_dict(persisted)
    second_worker.resume_from(restored)

    seen_starts: list[int] = []
    resumed_snapshot = second_worker.run_to_completion(
        on_batch=lambda _batch, start: seen_starts.append(start)
    )
    # Earlier batch [0..2) was NOT re-processed after resume.
    assert seen_starts == [2, 4]
    assert resumed_snapshot.digest == expected_snapshot.digest
    assert resumed_snapshot.snapshot_id == expected_snapshot.snapshot_id
    assert sink.snapshot()["org_policy_snapshot.resumed"] == 1
    assert sink.snapshot()["org_policy_snapshot.completed"] == 1


def test_preserves_last_good_checkpoint_on_batch_failure_and_recovers() -> None:
    rules = sample_rules(4)
    runner = OrgPolicySnapshotRunner(
        job_id="job_fail",
        org_id="org_acme",
        policy_version=1,
        rules=rules,
        batch_size=2,
        clock=ManualClock(),
    )
    cp1 = runner.step()
    assert cp1.cursor == 2

    def boom(_batch, _start) -> None:
        raise RuntimeError("transient db error")

    with pytest.raises(RuntimeError, match="transient db error"):
        runner.step(on_batch=boom)

    assert runner.checkpoint.status == "failed"
    assert runner.checkpoint.cursor == 2
    assert runner.checkpoint.last_error == "transient db error"

    # Resume from the failed checkpoint and complete cleanly.
    runner.resume_from(runner.checkpoint)
    snap = runner.run_to_completion()
    assert snap.rule_count == 4


def test_rejects_tampered_mismatched_and_paused_checkpoints() -> None:
    rules = sample_rules(3)
    runner = OrgPolicySnapshotRunner(
        job_id="job_sec",
        org_id="org_acme",
        policy_version=2,
        rules=rules,
        batch_size=2,
        clock=ManualClock(),
    )
    cp = runner.step()

    tampered = cp.to_dict()
    tampered["cursor"] = 3
    with pytest.raises(PolicySnapshotError, match="etag mismatch"):
        SnapshotCheckpoint.from_dict(tampered)

    wrong_version = OrgPolicySnapshotRunner(
        job_id="job_sec",
        org_id="org_acme",
        policy_version=99,
        rules=rules,
        batch_size=2,
    )
    with pytest.raises(PolicySnapshotError, match="policy_version"):
        wrong_version.resume_from(cp)

    runner.pause()
    with pytest.raises(PolicySnapshotError, match="paused"):
        runner.step()

    with pytest.raises(PolicySnapshotError, match="2/3") as exc_info:
        runner.finalize()
    assert exc_info.value.code == "SNAPSHOT_INCOMPLETE"


def test_handles_empty_rule_catalog_and_duplicate_validation() -> None:
    empty_runner = OrgPolicySnapshotRunner(
        job_id="job_empty",
        org_id="org_empty",
        policy_version=1,
        rules=[],
        clock=ManualClock(),
    )
    assert empty_runner.checkpoint.status == "completed"
    assert empty_runner.checkpoint.progress_percent == 100.0
    snap = empty_runner.finalize()
    assert snap.rule_count == 0

    dup = PolicyRule(rule_id="r1", category="limits", effect="allow")
    with pytest.raises(PolicySnapshotError, match="duplicate rule_id"):
        OrgPolicySnapshotRunner(
            job_id="job_dup",
            org_id="org_a",
            policy_version=1,
            rules=[dup, dup],
        )
