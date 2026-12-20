"""Resumable organization policy snapshot builder (#1756).

Builds deterministic, content-hashed organization policy snapshots in bounded
batches so large rule catalogs can pause, recover from worker restarts, and
resume from the exact last committed cursor without recomputing prior batches.
All timestamps flow through an injected clock so tests are 100% deterministic.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, List, Optional, Protocol, Sequence, Tuple

__all__ = [
    "Clock",
    "SystemClock",
    "PolicySnapshotError",
    "PolicyRule",
    "SnapshotCheckpoint",
    "OrgPolicySnapshot",
    "SnapshotEventSink",
    "OrgPolicySnapshotRunner",
    "canonical_rule_digest",
]

VALID_EFFECTS = frozenset({"allow", "deny", "review"})
VALID_STATUSES = frozenset({"in_progress", "paused", "completed", "failed"})


class Clock(Protocol):
    def now(self) -> float:
        """Current unix time in seconds."""


class SystemClock:
    def now(self) -> float:
        return time.time()


class PolicySnapshotError(ValueError):
    """Raised when snapshot inputs, checkpoints, or transitions are invalid."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class PolicyRule:
    rule_id: str
    category: str
    effect: str  # allow | deny | review
    version: int = 1
    limit_minor: Optional[int] = None
    currency: Optional[str] = None
    jurisdictions: Tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if not self.rule_id or len(self.rule_id) > 128:
            raise PolicySnapshotError("INVALID_RULE", "rule_id must be 1..128 characters")
        if not self.category or len(self.category) > 64:
            raise PolicySnapshotError("INVALID_RULE", "category must be 1..64 characters")
        if self.effect not in VALID_EFFECTS:
            raise PolicySnapshotError(
                "INVALID_RULE",
                f"effect must be one of {sorted(VALID_EFFECTS)}",
            )
        if not isinstance(self.version, int) or isinstance(self.version, bool) or self.version < 1:
            raise PolicySnapshotError("INVALID_RULE", "version must be a positive integer")
        if self.limit_minor is not None and (
            not isinstance(self.limit_minor, int)
            or isinstance(self.limit_minor, bool)
            or self.limit_minor < 0
        ):
            raise PolicySnapshotError("INVALID_RULE", "limit_minor must be a non-negative integer")
        if self.currency is not None and (len(self.currency) != 3 or not self.currency.isalpha()):
            raise PolicySnapshotError("INVALID_RULE", "currency must be a 3-letter ISO code")

    def to_canonical_dict(self) -> Dict[str, Any]:
        return {
            "category": self.category,
            "currency": self.currency.upper() if self.currency else None,
            "effect": self.effect,
            "jurisdictions": sorted(j.upper() for j in self.jurisdictions),
            "limit_minor": self.limit_minor,
            "rule_id": self.rule_id,
            "version": self.version,
        }


def canonical_rule_digest(rule: PolicyRule) -> str:
    payload = json.dumps(rule.to_canonical_dict(), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _advance_running_digest(previous_digest: str, batch_rule_digests: Sequence[str]) -> str:
    hasher = hashlib.sha256()
    hasher.update(previous_digest.encode("utf-8"))
    for digest in batch_rule_digests:
        hasher.update(b":")
        hasher.update(digest.encode("utf-8"))
    return hasher.hexdigest()


def _checkpoint_etag(
    job_id: str,
    org_id: str,
    policy_version: int,
    cursor: int,
    total_count: int,
    running_digest: str,
    status: str,
) -> str:
    raw = f"{job_id}|{org_id}|{policy_version}|{cursor}|{total_count}|{running_digest}|{status}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


@dataclass(frozen=True)
class SnapshotCheckpoint:
    job_id: str
    org_id: str
    policy_version: int
    cursor: int
    total_count: int
    running_digest: str
    status: str  # in_progress | paused | completed | failed
    updated_at: float
    etag: str
    last_error: Optional[str] = None

    @property
    def progress_percent(self) -> float:
        if self.total_count == 0:
            return 100.0
        return round((self.cursor / self.total_count) * 100.0, 2)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "job_id": self.job_id,
            "org_id": self.org_id,
            "policy_version": self.policy_version,
            "cursor": self.cursor,
            "total_count": self.total_count,
            "running_digest": self.running_digest,
            "status": self.status,
            "updated_at": self.updated_at,
            "etag": self.etag,
            "last_error": self.last_error,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "SnapshotCheckpoint":
        try:
            cp = cls(
                job_id=str(data["job_id"]),
                org_id=str(data["org_id"]),
                policy_version=int(data["policy_version"]),
                cursor=int(data["cursor"]),
                total_count=int(data["total_count"]),
                running_digest=str(data["running_digest"]),
                status=str(data["status"]),
                updated_at=float(data["updated_at"]),
                etag=str(data["etag"]),
                last_error=data.get("last_error"),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise PolicySnapshotError("INVALID_CHECKPOINT", f"malformed checkpoint: {exc}") from exc
        cp.verify_integrity()
        return cp

    def verify_integrity(self) -> None:
        if self.status not in VALID_STATUSES:
            raise PolicySnapshotError("INVALID_CHECKPOINT", f"invalid checkpoint status: {self.status}")
        if self.cursor < 0 or self.total_count < 0 or self.cursor > self.total_count:
            raise PolicySnapshotError("INVALID_CHECKPOINT", "checkpoint cursor out of bounds")
        expected = _checkpoint_etag(
            self.job_id,
            self.org_id,
            self.policy_version,
            self.cursor,
            self.total_count,
            self.running_digest,
            self.status,
        )
        if self.etag != expected:
            raise PolicySnapshotError(
                "CHECKPOINT_TAMPERED",
                "checkpoint etag mismatch; checkpoint may have been modified",
            )


@dataclass(frozen=True)
class OrgPolicySnapshot:
    snapshot_id: str
    job_id: str
    org_id: str
    policy_version: int
    rule_count: int
    digest: str
    created_at: float
    rules: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)


class SnapshotEventSink:
    """Collects structured observability events and counters."""

    def __init__(self, writer: Optional[Callable[[str], None]] = None) -> None:
        self._writer = writer
        self._counters: Dict[str, int] = {}

    def emit(self, name: str, **fields: Any) -> None:
        self._counters[name] = self._counters.get(name, 0) + 1
        if self._writer is not None:
            try:
                self._writer(
                    json.dumps(
                        {"service": "org-policy-snapshot", "event": name, **fields},
                        sort_keys=True,
                    )
                )
            except Exception:
                pass

    def snapshot(self) -> Dict[str, int]:
        return dict(self._counters)


class OrgPolicySnapshotRunner:
    """Builds org policy snapshots incrementally with durable checkpoints."""

    def __init__(
        self,
        *,
        job_id: str,
        org_id: str,
        policy_version: int,
        rules: Iterable[PolicyRule],
        batch_size: int = 50,
        clock: Optional[Clock] = None,
        events: Optional[SnapshotEventSink] = None,
    ) -> None:
        if not job_id or len(job_id) > 128:
            raise PolicySnapshotError("INVALID_JOB", "job_id must be 1..128 characters")
        if not org_id or len(org_id) > 128:
            raise PolicySnapshotError("INVALID_ORG", "org_id must be 1..128 characters")
        if not isinstance(policy_version, int) or isinstance(policy_version, bool) or policy_version < 1:
            raise PolicySnapshotError("INVALID_VERSION", "policy_version must be a positive integer")
        if not isinstance(batch_size, int) or isinstance(batch_size, bool) or batch_size < 1:
            raise PolicySnapshotError("INVALID_BATCH_SIZE", "batch_size must be a positive integer")

        rule_list = sorted(list(rules), key=lambda r: r.rule_id)
        seen_ids = set()
        for rule in rule_list:
            if rule.rule_id in seen_ids:
                raise PolicySnapshotError("DUPLICATE_RULE", f"duplicate rule_id: {rule.rule_id}")
            seen_ids.add(rule.rule_id)

        self._job_id = job_id
        self._org_id = org_id
        self._policy_version = policy_version
        self._rules: Tuple[PolicyRule, ...] = tuple(rule_list)
        self._batch_size = batch_size
        self._clock: Clock = clock or SystemClock()
        self._events = events or SnapshotEventSink()
        self._checkpoint = self._make_checkpoint(
            cursor=0,
            running_digest=hashlib.sha256(f"{org_id}:{policy_version}".encode("utf-8")).hexdigest(),
            status="completed" if len(self._rules) == 0 else "in_progress",
        )
        self._events.emit(
            "org_policy_snapshot.started",
            job_id=job_id,
            org_id=org_id,
            policy_version=policy_version,
            total_count=len(self._rules),
        )

    @property
    def checkpoint(self) -> SnapshotCheckpoint:
        return self._checkpoint

    def _make_checkpoint(
        self,
        *,
        cursor: int,
        running_digest: str,
        status: str,
        last_error: Optional[str] = None,
    ) -> SnapshotCheckpoint:
        total = len(self._rules)
        etag = _checkpoint_etag(
            self._job_id,
            self._org_id,
            self._policy_version,
            cursor,
            total,
            running_digest,
            status,
        )
        return SnapshotCheckpoint(
            job_id=self._job_id,
            org_id=self._org_id,
            policy_version=self._policy_version,
            cursor=cursor,
            total_count=total,
            running_digest=running_digest,
            status=status,
            updated_at=self._clock.now(),
            etag=etag,
            last_error=last_error,
        )

    def resume_from(self, checkpoint: SnapshotCheckpoint) -> SnapshotCheckpoint:
        checkpoint.verify_integrity()
        if checkpoint.job_id != self._job_id or checkpoint.org_id != self._org_id:
            raise PolicySnapshotError(
                "CHECKPOINT_MISMATCH",
                "checkpoint job_id/org_id does not match this runner",
            )
        if checkpoint.policy_version != self._policy_version:
            raise PolicySnapshotError(
                "VERSION_MISMATCH",
                f"checkpoint policy_version {checkpoint.policy_version} != runner {self._policy_version}",
            )
        if checkpoint.total_count != len(self._rules):
            raise PolicySnapshotError(
                "CATALOG_CHANGED",
                f"checkpoint total_count {checkpoint.total_count} != current rule count {len(self._rules)}",
            )

        status = "completed" if checkpoint.cursor == len(self._rules) else "in_progress"
        self._checkpoint = self._make_checkpoint(
            cursor=checkpoint.cursor,
            running_digest=checkpoint.running_digest,
            status=status,
            last_error=None,
        )
        self._events.emit(
            "org_policy_snapshot.resumed",
            job_id=self._job_id,
            org_id=self._org_id,
            cursor=self._checkpoint.cursor,
            total_count=self._checkpoint.total_count,
        )
        return self._checkpoint

    def pause(self) -> SnapshotCheckpoint:
        if self._checkpoint.status == "completed":
            return self._checkpoint
        self._checkpoint = self._make_checkpoint(
            cursor=self._checkpoint.cursor,
            running_digest=self._checkpoint.running_digest,
            status="paused",
            last_error=self._checkpoint.last_error,
        )
        self._events.emit(
            "org_policy_snapshot.paused",
            job_id=self._job_id,
            org_id=self._org_id,
            cursor=self._checkpoint.cursor,
        )
        return self._checkpoint

    def step(
        self,
        on_batch: Optional[Callable[[Sequence[PolicyRule], int], None]] = None,
    ) -> SnapshotCheckpoint:
        """Processes the next batch and advances the durable checkpoint."""
        if self._checkpoint.status == "completed":
            return self._checkpoint
        if self._checkpoint.status == "paused":
            raise PolicySnapshotError("JOB_PAUSED", "cannot step a paused snapshot; call resume_from first")

        start = self._checkpoint.cursor
        end = min(start + self._batch_size, len(self._rules))
        batch = self._rules[start:end]

        try:
            if on_batch is not None:
                on_batch(batch, start)
            digests = [canonical_rule_digest(rule) for rule in batch]
            next_digest = _advance_running_digest(self._checkpoint.running_digest, digests)
        except Exception as exc:
            self._checkpoint = self._make_checkpoint(
                cursor=start,
                running_digest=self._checkpoint.running_digest,
                status="failed",
                last_error=str(exc)[:200],
            )
            self._events.emit(
                "org_policy_snapshot.failed",
                job_id=self._job_id,
                org_id=self._org_id,
                cursor=start,
                error=str(exc)[:200],
            )
            raise

        next_status = "completed" if end >= len(self._rules) else "in_progress"
        self._checkpoint = self._make_checkpoint(
            cursor=end,
            running_digest=next_digest,
            status=next_status,
            last_error=None,
        )
        self._events.emit(
            "org_policy_snapshot.batch_processed",
            job_id=self._job_id,
            org_id=self._org_id,
            cursor=end,
            total_count=len(self._rules),
            batch_size=len(batch),
        )
        if next_status == "completed":
            self._events.emit(
                "org_policy_snapshot.completed",
                job_id=self._job_id,
                org_id=self._org_id,
                rule_count=len(self._rules),
                digest=next_digest,
            )
        return self._checkpoint

    def run_to_completion(
        self,
        on_batch: Optional[Callable[[Sequence[PolicyRule], int], None]] = None,
    ) -> OrgPolicySnapshot:
        while self._checkpoint.status != "completed":
            self.step(on_batch=on_batch)
        return self.finalize()

    def finalize(self) -> OrgPolicySnapshot:
        if self._checkpoint.status != "completed":
            raise PolicySnapshotError(
                "SNAPSHOT_INCOMPLETE",
                f"snapshot is {self._checkpoint.status} ({self._checkpoint.cursor}/{self._checkpoint.total_count})",
            )
        snapshot_id = f"snap_{self._org_id}_v{self._policy_version}_{self._checkpoint.running_digest[:12]}"
        return OrgPolicySnapshot(
            snapshot_id=snapshot_id,
            job_id=self._job_id,
            org_id=self._org_id,
            policy_version=self._policy_version,
            rule_count=len(self._rules),
            digest=self._checkpoint.running_digest,
            created_at=self._clock.now(),
            rules=tuple(rule.to_canonical_dict() for rule in self._rules),
        )
