"""Resumable org policy snapshots (#1756).

Python mirror of ``backend/src/lib/org_policy_snapshot.ts`` for the ML service
feature pipeline. A snapshot freezes the policy documents for an organization's
subjects (agents, merchants, workflows) at one point in time and records
progress one subject at a time behind an optimistic store, so an interrupted
capture resumes from ``next_sequence`` instead of starting over.

    tracker = OrgPolicySnapshotTracker()
    checkpoint = tracker.start({
        "snapshot_id": "snap_1",
        "organization_id": "org_1",
        "required_subjects": ["agent_1", "agent_2"],
    })
    tracker.record_policy("snap_1", {
        "sequence": 1,
        "subject_id": "agent_1",
        "recorded_by": "ops_1",
        "policy": {"version": 2, "rules": [{"id": "limit", "kind": "max_amount"}]},
    })
    completion = tracker.complete("snap_1")
    completion.snapshot.digest

Snapshots carry a deterministic SHA-256 digest over canonical JSON: object
keys are sorted and numbers must be safe integers, matching the TypeScript
canonicalizer. Replayed entries return ``duplicate=True``; skipped or
out-of-order entries, conflicting replays and incomplete completion are
refused with typed ``OrgPolicySnapshotError`` codes and the sequence to resume
from. Every outcome emits one ``org_policy_snapshot.*`` event; policy contents
are never logged.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

__all__ = [
    "ORG_POLICY_SNAPSHOT_SCHEMA_VERSION",
    "MAX_ORG_POLICY_SNAPSHOT_SUBJECTS",
    "MAX_ORG_POLICY_RULES",
    "MAX_ORG_POLICY_DOCUMENT_BYTES",
    "DEFAULT_ORG_POLICY_SNAPSHOT_RESUME_WINDOW_SECONDS",
    "DEFAULT_ORG_POLICY_SNAPSHOT_CONFLICT_RETRIES",
    "OrgPolicySnapshotError",
    "OrgPolicySnapshotPersistenceError",
    "OrgPolicySnapshotEntry",
    "OrgPolicySnapshotProgress",
    "OrgPolicySnapshotCheckpoint",
    "OrgPolicySnapshot",
    "OrgPolicySnapshotEntryResult",
    "OrgPolicySnapshotCompletion",
    "OrgPolicySnapshotVerification",
    "OrgPolicySnapshotStore",
    "InMemoryOrgPolicySnapshotStore",
    "OrgPolicySnapshotEvents",
    "create_org_policy_snapshot_events",
    "canonical_json",
    "validate_org_policy_document",
    "compute_org_policy_snapshot_digest",
    "verify_org_policy_snapshot",
    "OrgPolicySnapshotTracker",
]

ORG_POLICY_SNAPSHOT_SCHEMA_VERSION = 1
MAX_ORG_POLICY_SNAPSHOT_SUBJECTS = 500
MAX_ORG_POLICY_RULES = 64
MAX_ORG_POLICY_DOCUMENT_BYTES = 64 * 1024
DEFAULT_ORG_POLICY_SNAPSHOT_RESUME_WINDOW_SECONDS = 7 * 24 * 60 * 60
DEFAULT_ORG_POLICY_SNAPSHOT_CONFLICT_RETRIES = 3

ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
RULE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
MAX_SAFE_INTEGER = 2**53 - 1


class OrgPolicySnapshotError(Exception):
    """Typed domain error with a stable ``code`` and structured ``details``."""

    def __init__(self, code: str, message: str, details: Optional[Mapping[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.details: Dict[str, Any] = dict(details or {})


class OrgPolicySnapshotPersistenceError(Exception):
    """Optimistic persistence conflict or malformed stored record."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass
class OrgPolicySnapshotEntry:
    sequence: int
    subject_id: str
    policy_version: int
    policy_digest: str
    policy: Dict[str, Any]
    recorded_at: int
    recorded_by: str


@dataclass
class OrgPolicySnapshotProgress:
    snapshot_id: str
    organization_id: str
    required_subjects: List[str]
    entries: List[OrgPolicySnapshotEntry]
    status: str
    started_at: int
    updated_at: int
    resumable_until: int
    version: int
    completed_at: Optional[int] = None
    snapshot_digest: Optional[str] = None


@dataclass(frozen=True)
class OrgPolicySnapshotCheckpoint:
    snapshot_id: str
    organization_id: str
    status: str
    next_sequence: int
    total: int
    collected: Tuple[str, ...]
    missing: Tuple[str, ...]
    ready: bool
    resumable_until: int
    version: int
    snapshot_digest: Optional[str]


@dataclass(frozen=True)
class OrgPolicySnapshot:
    schema_version: int
    snapshot_id: str
    organization_id: str
    completed_at: int
    entries: Tuple[OrgPolicySnapshotEntry, ...]
    digest: str


@dataclass(frozen=True)
class OrgPolicySnapshotEntryResult:
    checkpoint: OrgPolicySnapshotCheckpoint
    duplicate: bool


@dataclass(frozen=True)
class OrgPolicySnapshotCompletion:
    checkpoint: OrgPolicySnapshotCheckpoint
    snapshot: OrgPolicySnapshot
    already_completed: bool


@dataclass(frozen=True)
class OrgPolicySnapshotVerification:
    valid: bool
    reasons: Tuple[str, ...]
    entries: int


@dataclass(frozen=True)
class _RecordedEntry:
    sequence: int
    subject_id: str
    policy_version: int
    policy_digest: str
    policy: Dict[str, Any]
    recorded_by: str


def _fail(code: str, message: str, details: Optional[Mapping[str, Any]] = None) -> OrgPolicySnapshotError:
    return OrgPolicySnapshotError(code, message, details)


def canonical_json(value: Any, path: str = "$", depth: int = 0) -> str:
    """Deterministic JSON matching the TypeScript mirror: sorted keys, integers only."""
    if depth > 16:
        raise _fail("INVALID_ENTRY", f"{path} exceeds the maximum nesting depth")
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if value > MAX_SAFE_INTEGER or value < -MAX_SAFE_INTEGER:
            raise _fail("INVALID_ENTRY", f"{path} must be a safe integer for canonical JSON")
        return str(value)
    if isinstance(value, float):
        raise _fail("INVALID_ENTRY", f"{path} must be an integer for canonical JSON")
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item, f"{path}[{index}]", depth + 1) for index, item in enumerate(value)) + "]"
    if isinstance(value, Mapping):
        for key in value:
            if not isinstance(key, str):
                raise _fail("INVALID_ENTRY", f"{path} has a non-string key")
        parts = []
        for key in sorted(value):
            parts.append(f"{json.dumps(key, ensure_ascii=False)}:{canonical_json(value[key], f'{path}.{key}', depth + 1)}")
        return "{" + ",".join(parts) + "}"
    raise _fail("INVALID_ENTRY", f"{path} has an unsupported value")


def validate_org_policy_document(policy: Any) -> Tuple[Dict[str, Any], int, str]:
    """Validate a policy document; return ``(canonical_policy, version, sha256)``."""
    if not isinstance(policy, Mapping):
        raise _fail("INVALID_ENTRY", "policy must be an object")
    version = policy.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1 or version > MAX_SAFE_INTEGER:
        raise _fail("INVALID_ENTRY", "policy.version must be a positive integer")
    rules = policy.get("rules")
    if not isinstance(rules, list) or len(rules) > MAX_ORG_POLICY_RULES:
        raise _fail("INVALID_ENTRY", f"policy.rules must be an array of at most {MAX_ORG_POLICY_RULES} entries")
    seen: set[str] = set()
    for index, rule in enumerate(rules):
        if not isinstance(rule, Mapping):
            raise _fail("INVALID_ENTRY", f"policy.rules[{index}] must be an object")
        rule_id = rule.get("id")
        if not isinstance(rule_id, str) or not RULE_ID.fullmatch(rule_id):
            raise _fail("INVALID_ENTRY", f"policy.rules[{index}].id is invalid")
        if rule_id in seen:
            raise _fail("INVALID_ENTRY", f"rule id {rule_id} is duplicated")
        seen.add(rule_id)
        kind = rule.get("kind")
        if not isinstance(kind, str) or len(kind.strip()) == 0 or len(kind) > 64:
            raise _fail("INVALID_ENTRY", f"policy.rules[{index}].kind is invalid")
    canonical = canonical_json(policy, "policy")
    if len(canonical.encode("utf-8")) > MAX_ORG_POLICY_DOCUMENT_BYTES:
        raise _fail("INVALID_ENTRY", f"policy exceeds {MAX_ORG_POLICY_DOCUMENT_BYTES} bytes")
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    normalized = json.loads(canonical)
    return normalized, version, digest


def _entry_value(entry: Any, snake: str, camel: str) -> Any:
    if isinstance(entry, Mapping):
        if snake in entry:
            return entry[snake]
        return entry[camel]
    return getattr(entry, snake)


def compute_org_policy_snapshot_digest(
    snapshot_id: str,
    organization_id: str,
    entries: Sequence[Any],
) -> str:
    """SHA-256 over the canonical snapshot content; timestamps and actors are excluded."""
    body = {
        "schemaVersion": ORG_POLICY_SNAPSHOT_SCHEMA_VERSION,
        "snapshotId": snapshot_id,
        "organizationId": organization_id,
        "entries": [
            {
                "subjectId": _entry_value(entry, "subject_id", "subjectId"),
                "policyVersion": _entry_value(entry, "policy_version", "policyVersion"),
                "policyDigest": _entry_value(entry, "policy_digest", "policyDigest"),
                "policy": _entry_value(entry, "policy", "policy"),
            }
            for entry in entries
        ],
    }
    return hashlib.sha256(canonical_json(body, "snapshot").encode("utf-8")).hexdigest()


class OrgPolicySnapshotStore:
    """Persistence boundary. Implementations enforce optimistic versions."""

    def load(self, snapshot_id: str) -> Optional[OrgPolicySnapshotProgress]:
        raise NotImplementedError

    def save(self, progress: OrgPolicySnapshotProgress, expected_version: Optional[int]) -> None:
        raise NotImplementedError


class InMemoryOrgPolicySnapshotStore(OrgPolicySnapshotStore):
    """In-memory store for tests and single-process deployments."""

    def __init__(self) -> None:
        self._records: Dict[str, OrgPolicySnapshotProgress] = {}

    def load(self, snapshot_id: str) -> Optional[OrgPolicySnapshotProgress]:
        record = self._records.get(snapshot_id)
        return copy.deepcopy(record) if record is not None else None

    def save(self, progress: OrgPolicySnapshotProgress, expected_version: Optional[int]) -> None:
        current = self._records.get(progress.snapshot_id)
        if (current.version if current is not None else None) != expected_version:
            raise OrgPolicySnapshotPersistenceError(
                "CONFLICT",
                f"snapshot {progress.snapshot_id} changed since version {expected_version}",
            )
        self._records[progress.snapshot_id] = copy.deepcopy(progress)


class OrgPolicySnapshotEvents:
    def emit(self, event: Mapping[str, Any]) -> None:
        raise NotImplementedError

    def snapshot(self) -> Dict[str, int]:
        raise NotImplementedError


def create_org_policy_snapshot_events(
    write: Optional[Callable[[str], None]] = None,
) -> OrgPolicySnapshotEvents:
    counters: Dict[str, int] = {}

    class _Events(OrgPolicySnapshotEvents):
        def emit(self, event: Mapping[str, Any]) -> None:
            reason = event.get("reason")
            name = str(event["name"])
            key = f"{name}.{reason}" if reason else name
            counters[key] = counters.get(key, 0) + 1
            if write is None:
                return
            try:
                fields = {k: v for k, v in event.items() if k != "name"}
                write(json.dumps({"service": "org-policy-snapshot", "event": name, **fields}, separators=(",", ":"), ensure_ascii=False))
            except Exception:
                # Observability must never break snapshot progress.
                pass

        def snapshot(self) -> Dict[str, int]:
            return dict(counters)

    return _Events()


def _field(data: Mapping[str, Any], snake: str, camel: str) -> Any:
    return data[snake] if snake in data else data.get(camel)


def _validate_id(value: Any, code: str, field_name: str) -> str:
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise _fail(code, f"{field_name} is invalid")
    return value


def _validate_start_input(raw: Any) -> Tuple[str, str, List[str]]:
    if not isinstance(raw, Mapping):
        raise _fail("INVALID_SNAPSHOT", "snapshot input must be an object")
    snapshot_id = _validate_id(_field(raw, "snapshot_id", "snapshotId"), "INVALID_SNAPSHOT", "snapshotId")
    organization_id = _validate_id(_field(raw, "organization_id", "organizationId"), "INVALID_SNAPSHOT", "organizationId")
    required = _field(raw, "required_subjects", "requiredSubjects")
    if not isinstance(required, list) or len(required) == 0 or len(required) > MAX_ORG_POLICY_SNAPSHOT_SUBJECTS:
        raise _fail(
            "INVALID_SNAPSHOT",
            f"requiredSubjects must contain 1-{MAX_ORG_POLICY_SNAPSHOT_SUBJECTS} subject ids",
        )
    subjects: List[str] = []
    for subject in required:
        if not isinstance(subject, str) or not ID.fullmatch(subject):
            raise _fail("INVALID_SNAPSHOT", "requiredSubjects contains an invalid subject id")
        if subject in subjects:
            raise _fail("INVALID_SNAPSHOT", f"subject {subject} is listed twice")
        subjects.append(subject)
    return snapshot_id, organization_id, subjects


def _validate_record_input(raw: Any) -> _RecordedEntry:
    if not isinstance(raw, Mapping):
        raise _fail("INVALID_ENTRY", "entry input must be an object")
    sequence = _field(raw, "sequence", "sequence")
    if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence < 1 or sequence > MAX_ORG_POLICY_SNAPSHOT_SUBJECTS:
        raise _fail(
            "INVALID_ENTRY",
            f"sequence must be an integer between 1 and {MAX_ORG_POLICY_SNAPSHOT_SUBJECTS}",
        )
    subject_id = _validate_id(_field(raw, "subject_id", "subjectId"), "INVALID_ENTRY", "subjectId")
    recorded_by = _validate_id(_field(raw, "recorded_by", "recordedBy"), "INVALID_ENTRY", "recordedBy")
    policy, version, digest = validate_org_policy_document(raw.get("policy"))
    return _RecordedEntry(
        sequence=sequence,
        subject_id=subject_id,
        policy_version=version,
        policy_digest=digest,
        policy=policy,
        recorded_by=recorded_by,
    )


def _same_identity(progress: OrgPolicySnapshotProgress, organization_id: str, required_subjects: Sequence[str]) -> bool:
    return progress.organization_id == organization_id and progress.required_subjects == list(required_subjects)


def _checkpoint_for(progress: OrgPolicySnapshotProgress) -> OrgPolicySnapshotCheckpoint:
    collected = tuple(entry.subject_id for entry in progress.entries)
    missing = tuple(subject for subject in progress.required_subjects if subject not in collected)
    return OrgPolicySnapshotCheckpoint(
        snapshot_id=progress.snapshot_id,
        organization_id=progress.organization_id,
        status=progress.status,
        next_sequence=len(progress.entries) + 1,
        total=len(progress.required_subjects),
        collected=collected,
        missing=missing,
        ready=len(missing) == 0,
        resumable_until=progress.resumable_until,
        version=progress.version,
        snapshot_digest=progress.snapshot_digest,
    )


def _snapshot_for(progress: OrgPolicySnapshotProgress) -> OrgPolicySnapshot:
    entries = tuple(copy.deepcopy(entry) for entry in progress.entries)
    digest = progress.snapshot_digest or compute_org_policy_snapshot_digest(
        progress.snapshot_id, progress.organization_id, entries
    )
    return OrgPolicySnapshot(
        schema_version=ORG_POLICY_SNAPSHOT_SCHEMA_VERSION,
        snapshot_id=progress.snapshot_id,
        organization_id=progress.organization_id,
        completed_at=progress.completed_at if progress.completed_at is not None else progress.updated_at,
        entries=entries,
        digest=digest,
    )


def verify_org_policy_snapshot(snapshot: Any) -> OrgPolicySnapshotVerification:
    """Verify snapshot shape, sequence, per-policy digests and the snapshot digest."""
    reasons: List[str] = []
    if not (isinstance(snapshot, Mapping) or isinstance(snapshot, OrgPolicySnapshot)):
        return OrgPolicySnapshotVerification(False, ("shape",), 0)
    getter = (
        (lambda snake, camel: snapshot.get(snake, snapshot.get(camel)))
        if isinstance(snapshot, Mapping)
        else (lambda snake, camel: getattr(snapshot, snake, None))
    )
    if getter("schema_version", "schemaVersion") != ORG_POLICY_SNAPSHOT_SCHEMA_VERSION:
        reasons.append("schema_version")
    snapshot_id = getter("snapshot_id", "snapshotId")
    if not isinstance(snapshot_id, str) or not ID.fullmatch(snapshot_id):
        reasons.append("snapshot_id")
    organization_id = getter("organization_id", "organizationId")
    if not isinstance(organization_id, str) or not ID.fullmatch(organization_id):
        reasons.append("organization_id")
    entries = getter("entries", "entries")
    if not isinstance(entries, (list, tuple)):
        reasons.append("entries_shape")
        return OrgPolicySnapshotVerification(False, tuple(reasons), 0)
    digest = getter("digest", "digest")
    if not isinstance(digest, str) or not HEX64.fullmatch(digest):
        reasons.append("digest_format")
    subjects: set[str] = set()
    for index, entry in enumerate(entries):
        if not (isinstance(entry, Mapping) or isinstance(entry, OrgPolicySnapshotEntry)):
            reasons.append(f"entry_shape:{index + 1}")
            continue
        entry_get = (
            (lambda snake, camel, e=entry: e.get(snake, e.get(camel)))
            if isinstance(entry, Mapping)
            else (lambda snake, camel, e=entry: getattr(e, snake, None))
        )
        sequence = entry_get("sequence", "sequence")
        if sequence != index + 1:
            reasons.append(f"sequence:{sequence}")
        subject_id = entry_get("subject_id", "subjectId")
        if not isinstance(subject_id, str) or not ID.fullmatch(subject_id):
            reasons.append(f"subject:{index + 1}")
        elif subject_id in subjects:
            reasons.append(f"subject_duplicate:{subject_id}")
        else:
            subjects.add(subject_id)
        try:
            policy, version, policy_digest = validate_org_policy_document(entry_get("policy", "policy"))
            if entry_get("policy_version", "policyVersion") != version:
                reasons.append(f"policy_version:{index + 1}")
            if entry_get("policy_digest", "policyDigest") != policy_digest:
                reasons.append(f"policy_digest:{index + 1}")
            del policy
        except OrgPolicySnapshotError:
            reasons.append(f"policy:{index + 1}")
    if not reasons:
        try:
            expected = compute_org_policy_snapshot_digest(snapshot_id, organization_id, entries)
            if expected != digest:
                reasons.append("snapshot_digest")
        except OrgPolicySnapshotError:
            reasons.append("snapshot_digest")
    return OrgPolicySnapshotVerification(len(reasons) == 0, tuple(reasons), len(entries))


class OrgPolicySnapshotTracker:
    def __init__(
        self,
        store: Optional[OrgPolicySnapshotStore] = None,
        *,
        now: Optional[Callable[[], float]] = None,
        events: Optional[OrgPolicySnapshotEvents] = None,
        resume_window_seconds: int = DEFAULT_ORG_POLICY_SNAPSHOT_RESUME_WINDOW_SECONDS,
        max_conflict_retries: int = DEFAULT_ORG_POLICY_SNAPSHOT_CONFLICT_RETRIES,
    ) -> None:
        self._store = store if store is not None else InMemoryOrgPolicySnapshotStore()
        self._now = now if now is not None else (lambda: int(time.time() * 1000))
        self._events = events if events is not None else create_org_policy_snapshot_events()
        if isinstance(resume_window_seconds, bool) or not isinstance(resume_window_seconds, int) or resume_window_seconds <= 0:
            raise _fail("INVALID_SNAPSHOT", "resumeWindowSeconds must be a positive integer")
        if isinstance(max_conflict_retries, bool) or not isinstance(max_conflict_retries, int) or max_conflict_retries < 0:
            raise _fail("INVALID_SNAPSHOT", "maxConflictRetries must be a non-negative integer")
        self._resume_window_seconds = resume_window_seconds
        self._max_conflict_retries = max_conflict_retries

    def _now_seconds(self) -> int:
        return int(self._now()) // 1000

    def _emit(self, event: Mapping[str, Any]) -> None:
        try:
            self._events.emit(dict(event))
        except Exception:
            # Observability must never break snapshot progress.
            pass

    def _emit_rejected(self, snapshot_id: Any, code: str) -> None:
        self._emit(
            {
                "name": "org_policy_snapshot.rejected",
                "snapshot_id": snapshot_id if isinstance(snapshot_id, str) and ID.fullmatch(snapshot_id) else None,
                "reason": code.lower(),
            }
        )

    def _reject(
        self,
        snapshot_id: Any,
        code: str,
        message: str,
        details: Optional[Mapping[str, Any]] = None,
    ) -> OrgPolicySnapshotError:
        self._emit_rejected(snapshot_id, code)
        return OrgPolicySnapshotError(code, message, details)

    def start(self, raw: Any) -> OrgPolicySnapshotCheckpoint:
        try:
            snapshot_id, organization_id, required_subjects = _validate_start_input(raw)
        except OrgPolicySnapshotError as error:
            candidate = _field(raw, "snapshot_id", "snapshotId") if isinstance(raw, Mapping) else None
            self._emit_rejected(candidate, error.code)
            raise
        now_seconds = self._now_seconds()
        existing = self._store.load(snapshot_id)
        if existing is not None:
            if not _same_identity(existing, organization_id, required_subjects):
                raise self._reject(
                    snapshot_id,
                    "SNAPSHOT_EXISTS",
                    f"snapshot {snapshot_id} exists with different details",
                )
            self._emit(
                {
                    "name": "org_policy_snapshot.resumed",
                    "snapshot_id": existing.snapshot_id,
                    "organization_id": existing.organization_id,
                    "via": "start",
                }
            )
            return _checkpoint_for(self._expire_if_due(existing, now_seconds))
        progress = OrgPolicySnapshotProgress(
            snapshot_id=snapshot_id,
            organization_id=organization_id,
            required_subjects=list(required_subjects),
            entries=[],
            status="collecting",
            started_at=now_seconds,
            updated_at=now_seconds,
            resumable_until=now_seconds + self._resume_window_seconds,
            version=1,
        )
        try:
            self._store.save(progress, None)
        except OrgPolicySnapshotPersistenceError as error:
            if error.code == "CONFLICT":
                # A concurrent start won the race; treat it like a second start call.
                return self.start(raw)
            raise
        self._emit(
            {
                "name": "org_policy_snapshot.started",
                "snapshot_id": progress.snapshot_id,
                "organization_id": progress.organization_id,
                "total": len(progress.required_subjects),
            }
        )
        return _checkpoint_for(progress)

    def checkpoint(self, snapshot_id: str) -> Optional[OrgPolicySnapshotCheckpoint]:
        if not isinstance(snapshot_id, str) or not ID.fullmatch(snapshot_id):
            raise self._reject(snapshot_id, "INVALID_SNAPSHOT", "snapshotId is invalid")
        progress = self._store.load(snapshot_id)
        if progress is None:
            return None
        return _checkpoint_for(self._expire_if_due(progress, self._now_seconds()))

    def resume(self, snapshot_id: str) -> OrgPolicySnapshotCheckpoint:
        checkpoint = self.checkpoint(snapshot_id)
        if checkpoint is None:
            raise self._reject(
                snapshot_id,
                "SNAPSHOT_NOT_FOUND",
                f"snapshot {snapshot_id} was not found",
            )
        self._emit(
            {
                "name": "org_policy_snapshot.resumed",
                "snapshot_id": snapshot_id,
                "organization_id": checkpoint.organization_id,
                "via": "resume",
                "sequence": checkpoint.next_sequence,
            }
        )
        return checkpoint

    def record_policy(self, snapshot_id: str, raw: Any) -> OrgPolicySnapshotEntryResult:
        if not isinstance(snapshot_id, str) or not ID.fullmatch(snapshot_id):
            raise self._reject(snapshot_id, "INVALID_SNAPSHOT", "snapshotId is invalid")
        try:
            entry = _validate_record_input(raw)
        except OrgPolicySnapshotError as error:
            self._emit_rejected(snapshot_id, error.code)
            raise

        def operation() -> OrgPolicySnapshotEntryResult:
            now_seconds = self._now_seconds()
            loaded = self._store.load(snapshot_id)
            if loaded is None:
                raise self._reject(
                    snapshot_id,
                    "SNAPSHOT_NOT_FOUND",
                    f"snapshot {snapshot_id} was not found",
                )
            # Replays are answered even after the snapshot closed, so a retried entry never fails.
            if entry.sequence <= len(loaded.entries):
                stored = loaded.entries[entry.sequence - 1]
                if (
                    stored.subject_id == entry.subject_id
                    and stored.policy_digest == entry.policy_digest
                    and stored.recorded_by == entry.recorded_by
                ):
                    self._emit(
                        {
                            "name": "org_policy_snapshot.entry_duplicate",
                            "snapshot_id": snapshot_id,
                            "sequence": entry.sequence,
                            "subject_id": entry.subject_id,
                        }
                    )
                    return OrgPolicySnapshotEntryResult(_checkpoint_for(loaded), True)
                raise self._reject(
                    snapshot_id,
                    "ENTRY_CONFLICT",
                    f"entry {entry.sequence} was already recorded with different content",
                    {
                        "sequence": entry.sequence,
                        "next_sequence": len(loaded.entries) + 1,
                    },
                )
            progress = self._expire_if_due(loaded, now_seconds)
            if progress.status == "abandoned":
                raise self._reject(
                    snapshot_id,
                    "SNAPSHOT_EXPIRED",
                    f"snapshot {snapshot_id} can no longer be resumed",
                )
            if progress.status != "collecting":
                raise self._reject(
                    snapshot_id,
                    "SNAPSHOT_CLOSED",
                    f"snapshot {snapshot_id} is {progress.status}",
                )
            next_sequence = len(progress.entries) + 1
            if entry.sequence != next_sequence:
                raise self._reject(
                    snapshot_id,
                    "OUT_OF_ORDER",
                    f"expected entry {next_sequence}, got {entry.sequence}",
                    {"next_sequence": next_sequence},
                )
            expected_subject = progress.required_subjects[entry.sequence - 1]
            if entry.subject_id != expected_subject:
                raise self._reject(
                    snapshot_id,
                    "SUBJECT_MISMATCH",
                    f"entry {entry.sequence} must be for subject {expected_subject}",
                    {"expected_subject": expected_subject, "next_sequence": next_sequence},
                )
            progress.entries.append(
                OrgPolicySnapshotEntry(
                    sequence=entry.sequence,
                    subject_id=entry.subject_id,
                    policy_version=entry.policy_version,
                    policy_digest=entry.policy_digest,
                    policy=copy.deepcopy(entry.policy),
                    recorded_at=now_seconds,
                    recorded_by=entry.recorded_by,
                )
            )
            progress.updated_at = now_seconds
            progress.version += 1
            version_before = progress.version - 1
            self._store.save(progress, version_before)
            checkpoint = _checkpoint_for(progress)
            self._emit(
                {
                    "name": "org_policy_snapshot.entry_recorded",
                    "snapshot_id": snapshot_id,
                    "sequence": entry.sequence,
                    "subject_id": entry.subject_id,
                    "missing": len(checkpoint.missing),
                }
            )
            return OrgPolicySnapshotEntryResult(checkpoint, False)

        return self._with_retry(snapshot_id, operation)

    def complete(self, snapshot_id: str) -> OrgPolicySnapshotCompletion:
        if not isinstance(snapshot_id, str) or not ID.fullmatch(snapshot_id):
            raise self._reject(snapshot_id, "INVALID_SNAPSHOT", "snapshotId is invalid")

        def operation() -> OrgPolicySnapshotCompletion:
            now_seconds = self._now_seconds()
            loaded = self._store.load(snapshot_id)
            if loaded is None:
                raise self._reject(
                    snapshot_id,
                    "SNAPSHOT_NOT_FOUND",
                    f"snapshot {snapshot_id} was not found",
                )
            if loaded.status == "complete":
                return OrgPolicySnapshotCompletion(_checkpoint_for(loaded), _snapshot_for(loaded), True)
            progress = self._expire_if_due(loaded, now_seconds)
            if progress.status == "abandoned":
                raise self._reject(
                    snapshot_id,
                    "SNAPSHOT_EXPIRED",
                    f"snapshot {snapshot_id} can no longer be resumed",
                )
            checkpoint = _checkpoint_for(progress)
            if not checkpoint.ready:
                raise self._reject(
                    snapshot_id,
                    "INCOMPLETE",
                    f"missing {', '.join(checkpoint.missing)}",
                    {
                        "missing": list(checkpoint.missing),
                        "next_sequence": checkpoint.next_sequence,
                    },
                )
            digest = compute_org_policy_snapshot_digest(
                progress.snapshot_id, progress.organization_id, progress.entries
            )
            version_before = progress.version
            progress.status = "complete"
            progress.updated_at = now_seconds
            progress.completed_at = now_seconds
            progress.snapshot_digest = digest
            progress.version += 1
            self._store.save(progress, version_before)
            snapshot = _snapshot_for(progress)
            self._emit(
                {
                    "name": "org_policy_snapshot.completed",
                    "snapshot_id": snapshot_id,
                    "organization_id": progress.organization_id,
                    "entries": len(progress.entries),
                    "total": len(progress.required_subjects),
                }
            )
            return OrgPolicySnapshotCompletion(_checkpoint_for(progress), snapshot, False)

        return self._with_retry(snapshot_id, operation)

    def _expire_if_due(
        self, progress: OrgPolicySnapshotProgress, now_seconds: int
    ) -> OrgPolicySnapshotProgress:
        if progress.status != "collecting" or now_seconds <= progress.resumable_until:
            return progress
        version_before = progress.version
        progress.status = "abandoned"
        progress.updated_at = now_seconds
        progress.version += 1
        try:
            self._store.save(progress, version_before)
        except OrgPolicySnapshotPersistenceError as error:
            if error.code == "CONFLICT":
                latest = self._store.load(progress.snapshot_id)
                return latest if latest is not None else progress
            raise
        self._emit(
            {
                "name": "org_policy_snapshot.abandoned",
                "snapshot_id": progress.snapshot_id,
                "entries": len(progress.entries),
                "total": len(progress.required_subjects),
            }
        )
        return progress

    def _with_retry(self, snapshot_id: str, operation: Callable[[], Any]) -> Any:
        attempt = 0
        while True:
            try:
                return operation()
            except OrgPolicySnapshotPersistenceError as error:
                if error.code != "CONFLICT":
                    raise
                if attempt >= self._max_conflict_retries:
                    raise self._reject(
                        snapshot_id,
                        "CONFLICT",
                        f"snapshot {snapshot_id} kept changing; retry later",
                    )
                self._emit(
                    {
                        "name": "org_policy_snapshot.conflict_retried",
                        "snapshot_id": snapshot_id,
                        "attempt": attempt + 1,
                    }
                )
                attempt += 1
