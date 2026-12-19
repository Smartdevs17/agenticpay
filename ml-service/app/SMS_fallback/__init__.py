"""SMS OTP fallback behind one clock abstraction (#1773).

All timing decisions go through the injected ``Clock`` protocol. Production
passes ``SystemClock``; tests pass a manual clock, so nothing waits or sleeps.
The orchestrator tries SMS first, then each fallback channel in order, spaced
by ``retry_after_seconds`` and bounded by ``max_attempts`` and
``expiry_seconds``. Time is unix seconds as ``float``.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Protocol, Tuple

__all__ = [
    "Clock",
    "SystemClock",
    "SmsFallbackPolicy",
    "FallbackAttempt",
    "SmsFallbackOrchestrator",
]


class Clock(Protocol):
    def now(self) -> float:
        """Current unix time in seconds."""


class SystemClock:
    def now(self) -> float:
        import time

        return time.time()


@dataclass(frozen=True)
class SmsFallbackPolicy:
    fallback_channels: Tuple[str, ...] = ("voice", "email")
    retry_after_seconds: float = 30.0
    max_attempts: int = 3
    expiry_seconds: float = 300.0

    def __post_init__(self) -> None:
        if not self.fallback_channels or any(not channel for channel in self.fallback_channels):
            raise ValueError("at least one fallback channel is required")
        if len(set(self.fallback_channels)) != len(self.fallback_channels):
            raise ValueError("fallback channels must be unique")
        if self.retry_after_seconds <= 0:
            raise ValueError("retry_after_seconds must be positive")
        if self.max_attempts < 1:
            raise ValueError("max_attempts must be at least 1")
        if self.expiry_seconds <= 0:
            raise ValueError("expiry_seconds must be positive")


@dataclass
class FallbackAttempt:
    message_id: str
    phone_last4: str
    channel: str
    attempt: int
    status: str = "pending"  # pending | delivered | exhausted | expired
    next_action_at: float = 0.0
    created_at: float = 0.0
    history: List[str] = field(default_factory=list)


@dataclass(frozen=True)
class DueAction:
    message_id: str
    channel: str
    attempt: int


class SmsFallbackOrchestrator:
    def __init__(self, clock: Clock, policy: Optional[SmsFallbackPolicy] = None) -> None:
        self._clock = clock
        self._policy = policy or SmsFallbackPolicy()
        self._messages: Dict[str, FallbackAttempt] = {}

    def start(self, message_id: str, phone_last4: str) -> FallbackAttempt:
        if not message_id or len(message_id) > 128:
            raise ValueError("message_id is required")
        if len(phone_last4) != 4 or not phone_last4.isdigit():
            raise ValueError("phone_last4 must be 4 digits")
        if message_id in self._messages:
            raise ValueError(f"message {message_id} already has a fallback plan")
        now = self._clock.now()
        attempt = FallbackAttempt(
            message_id=message_id,
            phone_last4=phone_last4,
            channel="sms",
            attempt=1,
            next_action_at=now + self._policy.retry_after_seconds,
            created_at=now,
            history=["sms"],
        )
        self._messages[message_id] = attempt
        return attempt

    def mark_delivered(self, message_id: str) -> FallbackAttempt:
        attempt = self._get(message_id)
        attempt.status = "delivered"
        return attempt

    def record_failure(self, message_id: str) -> FallbackAttempt:
        attempt = self._get(message_id)
        if attempt.status != "pending":
            return attempt
        now = self._clock.now()
        if now - attempt.created_at > self._policy.expiry_seconds:
            attempt.status = "expired"
            return attempt
        fallback_index = attempt.attempt - 1
        if attempt.attempt >= self._policy.max_attempts or fallback_index >= len(self._policy.fallback_channels):
            attempt.status = "exhausted"
            return attempt
        attempt.channel = self._policy.fallback_channels[fallback_index]
        attempt.attempt += 1
        attempt.next_action_at = now + self._policy.retry_after_seconds
        attempt.history.append(attempt.channel)
        return attempt

    def due_actions(self) -> List[DueAction]:
        now = self._clock.now()
        actions: List[DueAction] = []
        for attempt in self._messages.values():
            if attempt.status != "pending":
                continue
            if now - attempt.created_at > self._policy.expiry_seconds:
                attempt.status = "expired"
                continue
            if now >= attempt.next_action_at:
                actions.append(DueAction(attempt.message_id, attempt.channel, attempt.attempt))
        return actions

    def get(self, message_id: str) -> Optional[FallbackAttempt]:
        return self._messages.get(message_id)

    def _get(self, message_id: str) -> FallbackAttempt:
        attempt = self._messages.get(message_id)
        if attempt is None:
            raise KeyError(f"unknown message {message_id}")
        return attempt
