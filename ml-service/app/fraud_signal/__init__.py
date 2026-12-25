"""Fraud signal evaluation engine with graceful degradation (Issue #1712).

Python ML-service counterpart to ``contracts/batch_payout/fraud_signal.ts``.
Evaluates batch-payout fraud signals across pluggable providers with per-provider
circuit breakers, deterministic heuristic fallback, high-value fail-safe review,
and structured observability hooks.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

FRAUD_SIGNAL_FORMAT = "agenticpay.batch-payout.fraud-signal/v1"


class DegradationMode(str, Enum):
    FULL = "full"
    PARTIAL = "partial"
    HEURISTIC_FALLBACK = "heuristic_fallback"
    FAIL_SAFE_REVIEW = "fail_safe_review"


class ProviderStatus(str, Enum):
    OK = "ok"
    TIMEOUT = "timeout"
    ERROR = "error"
    CIRCUIT_OPEN = "circuit_open"
    INVALID_SCORE = "invalid_score"


class FraudDecision(str, Enum):
    APPROVE = "approve"
    REVIEW = "review"
    BLOCK = "block"


@dataclass(frozen=True)
class FraudSignalRequest:
    payout_id: str
    batch_id: str
    tenant_id: str
    recipient_id: str
    amount_usd: float
    currency: str = "USD"
    velocity_1h: int = 0
    account_age_days: int = 365
    new_beneficiary: bool = False
    country_risk_score: float = 0.0
    correlation_id: Optional[str] = None
    trace_id: Optional[str] = None


@dataclass(frozen=True)
class SignalProviderSpec:
    provider_id: str
    scorer: Callable[[FraudSignalRequest], float]
    weight: float = 1.0
    required: bool = False


@dataclass(frozen=True)
class ProviderReading:
    provider_id: str
    status: ProviderStatus
    weight: float
    required: bool
    score: Optional[float] = None
    latency_ms: float = 0.0
    error: Optional[str] = None


@dataclass(frozen=True)
class DegradationPolicy:
    review_threshold: float = 0.45
    block_threshold: float = 0.80
    min_coverage_ratio: float = 0.50
    partial_uncertainty_uplift: float = 0.08
    high_value_review_threshold_usd: float = 10_000.0
    allow_heuristic_fallback: bool = True
    circuit_failure_threshold: int = 3
    circuit_cooldown_seconds: float = 30.0


@dataclass(frozen=True)
class FraudSignalTelemetryEvent:
    event: str
    batch_id: str
    payout_id: Optional[str]
    tenant_id: str
    mode: str
    decision: Optional[str]
    degraded_providers: Tuple[str, ...] = ()
    provider_id: Optional[str] = None
    reason: Optional[str] = None
    latency_ms: float = 0.0
    correlation_id: Optional[str] = None
    trace_id: Optional[str] = None


TelemetryCallback = Callable[[FraudSignalTelemetryEvent], None]


@dataclass(frozen=True)
class FraudSignalAssessment:
    format: str
    batch_id: str
    payout_id: str
    tenant_id: str
    recipient_id: str
    amount_usd: float
    risk_score: float
    confidence: float
    decision: FraudDecision
    mode: DegradationMode
    readings: Tuple[ProviderReading, ...]
    warnings: Tuple[str, ...] = ()
    correlation_id: Optional[str] = None
    trace_id: Optional[str] = None

    def to_contract_payload(self) -> Dict[str, Any]:
        """Serialize into the wire schema consumed by contracts/batch_payout/fraud_signal.ts."""
        return {
            "format": self.format,
            "batchId": self.batch_id,
            "itemId": self.payout_id,
            "tenantId": self.tenant_id,
            "recipientId": self.recipient_id,
            "amountUsd": self.amount_usd,
            "riskScore": self.risk_score,
            "confidence": self.confidence,
            "decision": self.decision.value,
            "mode": self.mode.value,
            "warnings": list(self.warnings),
            "correlationId": self.correlation_id,
            "traceId": self.trace_id,
            "readings": [
                {
                    "providerId": r.provider_id,
                    "status": r.status.value,
                    "weight": r.weight,
                    "required": r.required,
                    "score": r.score,
                    "latencyMs": r.latency_ms,
                    "error": r.error,
                }
                for r in self.readings
            ],
        }


def compute_heuristic_score(request: FraudSignalRequest) -> float:
    """Deterministic local rule-based fallback score in [0.0, 1.0]."""
    score = 0.10
    if request.amount_usd >= 25_000.0:
        score += 0.30
    elif request.amount_usd >= 10_000.0:
        score += 0.20
    elif request.amount_usd >= 2_500.0:
        score += 0.10

    if request.velocity_1h >= 10:
        score += 0.25
    elif request.velocity_1h >= 4:
        score += 0.12

    if request.account_age_days < 7:
        score += 0.20
    elif request.account_age_days < 30:
        score += 0.10

    if request.new_beneficiary:
        score += 0.12

    score += max(0.0, min(1.0, request.country_risk_score)) * 0.20
    return round(max(0.0, min(1.0, score)), 4)


class ProviderCircuitBreaker:
    """Per-provider circuit breaker with injectable clock for deterministic tests."""

    def __init__(
        self,
        failure_threshold: int = 3,
        cooldown_seconds: float = 30.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if failure_threshold < 1:
            raise ValueError("failure_threshold must be >= 1")
        if cooldown_seconds < 0:
            raise ValueError("cooldown_seconds must be >= 0")
        self._failure_threshold = failure_threshold
        self._cooldown_seconds = cooldown_seconds
        self._clock = clock
        self._consecutive_failures = 0
        self._opened_at: Optional[float] = None

    @property
    def is_open(self) -> bool:
        if self._opened_at is None:
            return False
        if (self._clock() - self._opened_at) >= self._cooldown_seconds:
            return False
        return True

    def allow_request(self) -> bool:
        return not self.is_open

    def record_success(self) -> bool:
        """Record a successful probe/call. Returns True if circuit transitioned from open/half-open to closed."""
        was_opened = self._opened_at is not None
        self._consecutive_failures = 0
        self._opened_at = None
        return was_opened

    def record_failure(self) -> bool:
        """Record a failure. Returns True if this failure tripped the circuit open."""
        self._consecutive_failures += 1
        if self._consecutive_failures >= self._failure_threshold and self._opened_at is None:
            self._opened_at = self._clock()
            return True
        if self._opened_at is not None and not self.is_open:
            # Half-open probe failed: re-open circuit for another cooldown window.
            self._opened_at = self._clock()
            return True
        return False


def _validate_request(request: FraudSignalRequest) -> None:
    if not request.payout_id or not request.payout_id.strip():
        raise ValueError("payout_id must be non-empty")
    if not request.batch_id or not request.batch_id.strip():
        raise ValueError("batch_id must be non-empty")
    if not request.tenant_id or not request.tenant_id.strip():
        raise ValueError("tenant_id must be non-empty")
    if not request.recipient_id or not request.recipient_id.strip():
        raise ValueError("recipient_id must be non-empty")
    if not math.isfinite(request.amount_usd) or request.amount_usd < 0:
        raise ValueError("amount_usd must be a finite non-negative number")
    if request.velocity_1h < 0:
        raise ValueError("velocity_1h must be non-negative")
    if request.account_age_days < 0:
        raise ValueError("account_age_days must be non-negative")
    if not math.isfinite(request.country_risk_score) or not (0.0 <= request.country_risk_score <= 1.0):
        raise ValueError("country_risk_score must be in [0.0, 1.0]")


class FraudSignalEvaluator:
    """Evaluates fraud signals with graceful degradation and observability."""

    def __init__(
        self,
        providers: Sequence[SignalProviderSpec],
        policy: Optional[DegradationPolicy] = None,
        on_event: Optional[TelemetryCallback] = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._policy = policy or DegradationPolicy()
        self._on_event = on_event
        self._clock = clock
        self._providers: List[SignalProviderSpec] = []
        self._breakers: Dict[str, ProviderCircuitBreaker] = {}
        seen_ids = set()

        for spec in providers:
            pid = spec.provider_id.strip()
            if not pid or pid in seen_ids:
                raise ValueError(f"invalid or duplicate provider_id: {spec.provider_id!r}")
            if not math.isfinite(spec.weight) or spec.weight <= 0:
                raise ValueError(f"provider {pid} weight must be positive and finite")
            seen_ids.add(pid)
            self._providers.append(spec)
            self._breakers[pid] = ProviderCircuitBreaker(
                failure_threshold=self._policy.circuit_failure_threshold,
                cooldown_seconds=self._policy.circuit_cooldown_seconds,
                clock=self._clock,
            )

        self._metrics: Dict[str, int] = {
            "total_evaluated": 0,
            "full_count": 0,
            "partial_count": 0,
            "heuristic_fallback_count": 0,
            "fail_safe_review_count": 0,
            "provider_errors": 0,
            "circuit_opens": 0,
            "decisions_approve": 0,
            "decisions_review": 0,
            "decisions_block": 0,
        }

    def evaluate(self, request: FraudSignalRequest) -> FraudSignalAssessment:
        _validate_request(request)
        started = self._clock()
        readings: List[ProviderReading] = []
        warnings: List[str] = []
        degraded_providers: List[str] = []
        required_failed = False

        for spec in self._providers:
            breaker = self._breakers[spec.provider_id]
            if not breaker.allow_request():
                degraded_providers.append(spec.provider_id)
                if spec.required:
                    required_failed = True
                warnings.append(f"provider:{spec.provider_id}:circuit_open")
                readings.append(
                    ProviderReading(
                        provider_id=spec.provider_id,
                        status=ProviderStatus.CIRCUIT_OPEN,
                        weight=spec.weight,
                        required=spec.required,
                        error="circuit breaker open",
                    )
                )
                continue

            p_start = self._clock()
            try:
                raw_score = spec.scorer(request)
                p_latency = max(0.0, (self._clock() - p_start) * 1000.0)
                if (
                    isinstance(raw_score, bool)
                    or not isinstance(raw_score, (int, float))
                    or not math.isfinite(raw_score)
                    or not (0.0 <= float(raw_score) <= 1.0)
                ):
                    self._handle_provider_failure(
                        spec, breaker, request, ProviderStatus.INVALID_SCORE, "non-finite or out-of-range score", p_latency, readings, warnings, degraded_providers
                    )
                    if spec.required:
                        required_failed = True
                    continue

                closed_circuit = breaker.record_success()
                if closed_circuit:
                    self._emit(
                        FraudSignalTelemetryEvent(
                            event="fraud_signal.circuit_closed",
                            batch_id=request.batch_id,
                            payout_id=request.payout_id,
                            tenant_id=request.tenant_id,
                            mode=DegradationMode.FULL.value,
                            decision=None,
                            provider_id=spec.provider_id,
                            reason="probe_succeeded",
                            latency_ms=round(p_latency, 3),
                            correlation_id=request.correlation_id,
                            trace_id=request.trace_id,
                        )
                    )
                readings.append(
                    ProviderReading(
                        provider_id=spec.provider_id,
                        status=ProviderStatus.OK,
                        weight=spec.weight,
                        required=spec.required,
                        score=round(float(raw_score), 4),
                        latency_ms=round(p_latency, 3),
                    )
                )
            except TimeoutError as exc:
                p_latency = max(0.0, (self._clock() - p_start) * 1000.0)
                self._handle_provider_failure(
                    spec, breaker, request, ProviderStatus.TIMEOUT, str(exc) or "timeout", p_latency, readings, warnings, degraded_providers
                )
                if spec.required:
                    required_failed = True
            except Exception as exc:  # noqa: BLE001 - intentional isolation of untrusted scorer plugins
                p_latency = max(0.0, (self._clock() - p_start) * 1000.0)
                self._handle_provider_failure(
                    spec, breaker, request, ProviderStatus.ERROR, str(exc) or type(exc).__name__, p_latency, readings, warnings, degraded_providers
                )
                if spec.required:
                    required_failed = True

        total_weight = sum(s.weight for s in self._providers)
        healthy = [r for r in readings if r.status == ProviderStatus.OK and r.score is not None]
        healthy_weight = sum(r.weight for r in healthy)
        coverage_ratio = (healthy_weight / total_weight) if total_weight > 0 else 0.0

        if required_failed:
            mode = DegradationMode.FAIL_SAFE_REVIEW
            heuristic = compute_heuristic_score(request)
            healthy_score = (
                sum(r.score * r.weight for r in healthy if r.score is not None) / healthy_weight
                if healthy_weight > 0
                else 0.0
            )
            risk_score = round(max(heuristic, healthy_score, self._policy.review_threshold), 4)
            confidence = round(min(0.40, coverage_ratio * 0.40), 4)
            decision = FraudDecision.BLOCK if risk_score >= self._policy.block_threshold else FraudDecision.REVIEW
            warnings.append("required_provider_unavailable:fail_safe_review")
        elif self._providers and len(healthy) == len(self._providers):
            mode = DegradationMode.FULL
            risk_score = round(sum(r.score * r.weight for r in healthy if r.score is not None) / healthy_weight, 4)
            confidence = 1.0
            decision = self._classify_decision(risk_score)
        elif healthy and coverage_ratio >= self._policy.min_coverage_ratio:
            mode = DegradationMode.PARTIAL
            base_score = sum(r.score * r.weight for r in healthy if r.score is not None) / healthy_weight
            uplift = self._policy.partial_uncertainty_uplift * (1.0 - coverage_ratio)
            risk_score = round(min(1.0, base_score + uplift), 4)
            confidence = round(coverage_ratio, 4)
            decision = self._classify_decision(risk_score)
            if decision == FraudDecision.APPROVE and request.amount_usd >= self._policy.high_value_review_threshold_usd:
                decision = FraudDecision.REVIEW
                warnings.append("degraded_high_value_payout:escalated_to_review")
        elif self._policy.allow_heuristic_fallback:
            mode = DegradationMode.HEURISTIC_FALLBACK
            risk_score = compute_heuristic_score(request)
            confidence = 0.45
            decision = self._classify_decision(risk_score)
            if decision == FraudDecision.APPROVE and request.amount_usd >= self._policy.high_value_review_threshold_usd:
                decision = FraudDecision.REVIEW
                warnings.append("degraded_high_value_payout:escalated_to_review")
            warnings.append("heuristic_fallback_active")
            self._emit(
                FraudSignalTelemetryEvent(
                    event="fraud_signal.fallback_activated",
                    batch_id=request.batch_id,
                    payout_id=request.payout_id,
                    tenant_id=request.tenant_id,
                    mode=mode.value,
                    decision=decision.value,
                    degraded_providers=tuple(degraded_providers),
                    reason="insufficient_provider_coverage",
                    correlation_id=request.correlation_id,
                    trace_id=request.trace_id,
                )
            )
        else:
            mode = DegradationMode.FAIL_SAFE_REVIEW
            risk_score = round(max(compute_heuristic_score(request), self._policy.review_threshold), 4)
            confidence = 0.0
            decision = FraudDecision.BLOCK if risk_score >= self._policy.block_threshold else FraudDecision.REVIEW
            warnings.append("heuristic_fallback_disabled:fail_safe_review")

        total_latency = max(0.0, (self._clock() - started) * 1000.0)
        self._record_metrics(mode, decision)
        self._emit(
            FraudSignalTelemetryEvent(
                event="fraud_signal.evaluated",
                batch_id=request.batch_id,
                payout_id=request.payout_id,
                tenant_id=request.tenant_id,
                mode=mode.value,
                decision=decision.value,
                degraded_providers=tuple(degraded_providers),
                latency_ms=round(total_latency, 3),
                correlation_id=request.correlation_id,
                trace_id=request.trace_id,
            )
        )

        return FraudSignalAssessment(
            format=FRAUD_SIGNAL_FORMAT,
            batch_id=request.batch_id.strip(),
            payout_id=request.payout_id.strip(),
            tenant_id=request.tenant_id.strip(),
            recipient_id=request.recipient_id.strip(),
            amount_usd=float(request.amount_usd),
            risk_score=risk_score,
            confidence=confidence,
            decision=decision,
            mode=mode,
            readings=tuple(readings),
            warnings=tuple(warnings),
            correlation_id=request.correlation_id,
            trace_id=request.trace_id,
        )

    def get_metrics(self) -> Dict[str, int]:
        return dict(self._metrics)

    def _classify_decision(self, risk_score: float) -> FraudDecision:
        if risk_score >= self._policy.block_threshold:
            return FraudDecision.BLOCK
        if risk_score >= self._policy.review_threshold:
            return FraudDecision.REVIEW
        return FraudDecision.APPROVE

    def _handle_provider_failure(
        self,
        spec: SignalProviderSpec,
        breaker: ProviderCircuitBreaker,
        request: FraudSignalRequest,
        status: ProviderStatus,
        error: str,
        latency_ms: float,
        readings: List[ProviderReading],
        warnings: List[str],
        degraded_providers: List[str],
    ) -> None:
        self._metrics["provider_errors"] += 1
        degraded_providers.append(spec.provider_id)
        warnings.append(f"provider:{spec.provider_id}:{status.value}")
        readings.append(
            ProviderReading(
                provider_id=spec.provider_id,
                status=status,
                weight=spec.weight,
                required=spec.required,
                latency_ms=round(latency_ms, 3),
                error=error,
            )
        )
        self._emit(
            FraudSignalTelemetryEvent(
                event="fraud_signal.provider_degraded",
                batch_id=request.batch_id,
                payout_id=request.payout_id,
                tenant_id=request.tenant_id,
                mode=DegradationMode.PARTIAL.value,
                decision=None,
                provider_id=spec.provider_id,
                reason=f"{status.value}:{error}",
                latency_ms=round(latency_ms, 3),
                correlation_id=request.correlation_id,
                trace_id=request.trace_id,
            )
        )
        if breaker.record_failure():
            self._metrics["circuit_opens"] += 1
            self._emit(
                FraudSignalTelemetryEvent(
                    event="fraud_signal.circuit_opened",
                    batch_id=request.batch_id,
                    payout_id=request.payout_id,
                    tenant_id=request.tenant_id,
                    mode=DegradationMode.PARTIAL.value,
                    decision=None,
                    provider_id=spec.provider_id,
                    reason="consecutive_failures_exceeded",
                    correlation_id=request.correlation_id,
                    trace_id=request.trace_id,
                )
            )

    def _record_metrics(self, mode: DegradationMode, decision: FraudDecision) -> None:
        self._metrics["total_evaluated"] += 1
        if mode == DegradationMode.FULL:
            self._metrics["full_count"] += 1
        elif mode == DegradationMode.PARTIAL:
            self._metrics["partial_count"] += 1
        elif mode == DegradationMode.HEURISTIC_FALLBACK:
            self._metrics["heuristic_fallback_count"] += 1
        else:
            self._metrics["fail_safe_review_count"] += 1

        if decision == FraudDecision.APPROVE:
            self._metrics["decisions_approve"] += 1
        elif decision == FraudDecision.REVIEW:
            self._metrics["decisions_review"] += 1
        else:
            self._metrics["decisions_block"] += 1

    def _emit(self, event: FraudSignalTelemetryEvent) -> None:
        if self._on_event is not None:
            self._on_event(event)


__all__ = [
    "FRAUD_SIGNAL_FORMAT",
    "DegradationMode",
    "DegradationPolicy",
    "FraudDecision",
    "FraudSignalAssessment",
    "FraudSignalEvaluator",
    "FraudSignalRequest",
    "FraudSignalTelemetryEvent",
    "ProviderCircuitBreaker",
    "ProviderReading",
    "ProviderStatus",
    "SignalProviderSpec",
    "compute_heuristic_score",
]
