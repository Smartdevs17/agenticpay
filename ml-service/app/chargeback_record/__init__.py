"""Chargeback record risk scorer and staged rollout evaluator (Issue #1730).

Python ML-service counterpart to ``backend/src/services/chargeback_record.ts``.
Uses identical FNV-1a 32-bit deterministic tenant bucketing so both services
agree on canary/ramp/GA rollout exposure decisions.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Callable, Dict, FrozenSet, List, Optional, Tuple


class RolloutStage(str, Enum):
    OFF = "off"
    CANARY = "canary"
    RAMP = "ramp"
    GA = "ga"


STAGE_DEFAULT_PERCENT: Dict[RolloutStage, int] = {
    RolloutStage.OFF: 0,
    RolloutStage.CANARY: 5,
    RolloutStage.RAMP: 25,
    RolloutStage.GA: 100,
}


def compute_rollout_bucket(tenant_id: str, salt: str = "chargeback-record-v1") -> int:
    """Deterministic 0..99 bucket matching TypeScript ``computeRolloutBucket``."""
    raw = f"{salt}:{tenant_id.strip()}".encode("utf-8")
    h = 0x811C9DC5
    for b in raw:
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h % 100


@dataclass(frozen=True)
class RolloutPolicy:
    stage: RolloutStage = RolloutStage.CANARY
    percentage: Optional[int] = None
    allowlist: FrozenSet[str] = field(default_factory=frozenset)
    denylist: FrozenSet[str] = field(default_factory=frozenset)
    kill_switch: bool = False
    salt: str = "chargeback-record-v1"
    max_error_rate: float = 0.05
    min_samples_for_rollback: int = 10

    def effective_percentage(self) -> int:
        if self.kill_switch or self.stage == RolloutStage.OFF:
            return 0
        if self.percentage is not None:
            return max(0, min(100, int(self.percentage)))
        return STAGE_DEFAULT_PERCENT[self.stage]


@dataclass(frozen=True)
class ChargebackFeatures:
    chargeback_id: str
    tenant_id: str
    amount_usd: float
    reason_code: str
    prior_disputes_90d: int = 0
    has_delivery_proof: bool = False
    has_avs_match: bool = True
    correlation_id: Optional[str] = None


@dataclass(frozen=True)
class ChargebackRiskAssessment:
    chargeback_id: str
    tenant_id: str
    exposed: bool
    reason: str
    stage: RolloutStage
    bucket: int
    risk_score: Optional[float] = None
    risk_band: Optional[str] = None
    recommended_action: Optional[str] = None


@dataclass(frozen=True)
class ChargebackTelemetryEvent:
    event: str
    tenant_id: str
    chargeback_id: Optional[str]
    stage: str
    exposed: bool
    reason: str
    correlation_id: Optional[str] = None


TelemetryCallback = Callable[[ChargebackTelemetryEvent], None]


class ChargebackRecordRolloutEngine:
    """Evaluates staged rollout eligibility and scores chargeback risk."""

    HIGH_RISK_REASONS = frozenset({"fraudulent", "unrecognized", "account_takeover"})

    def __init__(
        self,
        policy: Optional[RolloutPolicy] = None,
        on_event: Optional[TelemetryCallback] = None,
    ) -> None:
        self._policy = policy or RolloutPolicy()
        self._on_event = on_event
        self._kill_switch_tripped = self._policy.kill_switch
        self._evaluated = 0
        self._exposed = 0
        self._gated_out = 0
        self._samples = 0
        self._errors = 0
        self._auto_rollbacks = 0

    @property
    def policy(self) -> RolloutPolicy:
        return self._policy

    @property
    def kill_switch_active(self) -> bool:
        return self._kill_switch_tripped or self._policy.kill_switch

    def update_policy(self, policy: RolloutPolicy) -> None:
        self._policy = policy
        self._kill_switch_tripped = policy.kill_switch

    def record_outcome(self, *, ok: bool) -> bool:
        """Record downstream outcome; trips kill-switch if error budget is breached."""
        self._samples += 1
        if not ok:
            self._errors += 1

        if (
            not self._kill_switch_tripped
            and self._samples >= self._policy.min_samples_for_rollback
            and (self._errors / self._samples) > self._policy.max_error_rate
        ):
            self._kill_switch_tripped = True
            self._auto_rollbacks += 1
            self._emit(
                ChargebackTelemetryEvent(
                    event="chargeback_record.auto_rollback_tripped",
                    tenant_id="*",
                    chargeback_id=None,
                    stage=self._policy.stage.value,
                    exposed=False,
                    reason="error_rate_exceeded",
                )
            )
            return True
        return False

    def is_tenant_exposed(self, tenant_id: str) -> Tuple[bool, str, int]:
        tid = tenant_id.strip()
        bucket = compute_rollout_bucket(tid, self._policy.salt)

        if self.kill_switch_active:
            return False, "kill_switch_active", bucket
        if tid in self._policy.denylist:
            return False, "tenant_denylisted", bucket
        if tid in self._policy.allowlist:
            return True, "tenant_allowlisted", bucket

        pct = self._policy.effective_percentage()
        if pct <= 0:
            return False, "stage_off", bucket
        if bucket < pct:
            return True, f"stage_{self._policy.stage.value}_bucket", bucket
        return False, "outside_rollout_bucket", bucket

    def evaluate(self, features: ChargebackFeatures) -> ChargebackRiskAssessment:
        if not features.chargeback_id.strip() or not features.tenant_id.strip():
            raise ValueError("chargeback_id and tenant_id must be non-empty")
        if features.amount_usd < 0:
            raise ValueError("amount_usd must be non-negative")

        self._evaluated += 1
        exposed, reason, bucket = self.is_tenant_exposed(features.tenant_id)

        if not exposed:
            self._gated_out += 1
            self._emit(
                ChargebackTelemetryEvent(
                    event="chargeback_record.gated_out",
                    tenant_id=features.tenant_id.strip(),
                    chargeback_id=features.chargeback_id.strip(),
                    stage=self._policy.stage.value,
                    exposed=False,
                    reason=reason,
                    correlation_id=features.correlation_id,
                )
            )
            return ChargebackRiskAssessment(
                chargeback_id=features.chargeback_id.strip(),
                tenant_id=features.tenant_id.strip(),
                exposed=False,
                reason=reason,
                stage=self._policy.stage,
                bucket=bucket,
            )

        score = self._score_features(features)
        band, action = self._classify_score(score)
        self._exposed += 1
        self._emit(
            ChargebackTelemetryEvent(
                event="chargeback_record.exposed",
                tenant_id=features.tenant_id.strip(),
                chargeback_id=features.chargeback_id.strip(),
                stage=self._policy.stage.value,
                exposed=True,
                reason=reason,
                correlation_id=features.correlation_id,
            )
        )
        return ChargebackRiskAssessment(
            chargeback_id=features.chargeback_id.strip(),
            tenant_id=features.tenant_id.strip(),
            exposed=True,
            reason=reason,
            stage=self._policy.stage,
            bucket=bucket,
            risk_score=score,
            risk_band=band,
            recommended_action=action,
        )

    def _score_features(self, features: ChargebackFeatures) -> float:
        score = 0.15
        if features.amount_usd >= 1000.0:
            score += 0.25
        elif features.amount_usd >= 250.0:
            score += 0.12
        if features.reason_code.strip().lower() in self.HIGH_RISK_REASONS:
            score += 0.30
        score += min(0.25, features.prior_disputes_90d * 0.05)
        if not features.has_avs_match:
            score += 0.10
        if features.has_delivery_proof:
            score -= 0.15
        return round(max(0.0, min(1.0, score)), 4)

    @staticmethod
    def _classify_score(score: float) -> Tuple[str, str]:
        if score >= 0.75:
            return "critical", "escalate_representment"
        if score >= 0.50:
            return "high", "collect_evidence"
        if score >= 0.25:
            return "medium", "collect_evidence"
        return "low", "auto_accept"

    def _emit(self, event: ChargebackTelemetryEvent) -> None:
        if self._on_event is not None:
            self._on_event(event)

    def get_metrics(self) -> Dict[str, int]:
        return {
            "evaluated": self._evaluated,
            "exposed": self._exposed,
            "gated_out": self._gated_out,
            "samples": self._samples,
            "errors": self._errors,
            "auto_rollbacks": self._auto_rollbacks,
        }


__all__ = [
    "ChargebackFeatures",
    "ChargebackRecordRolloutEngine",
    "ChargebackRiskAssessment",
    "ChargebackTelemetryEvent",
    "RolloutPolicy",
    "RolloutStage",
    "compute_rollout_bucket",
]
