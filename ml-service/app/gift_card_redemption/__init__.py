"""Deterministic gift-card redemption quotes.

This module computes a decision only. Callers must persist the resulting
balance in the same transaction that records the redemption.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable, Literal, Mapping


@dataclass(frozen=True)
class GiftCard:
    currency: str
    balance_minor: int
    active: bool = True
    expires_at: datetime | None = None


@dataclass(frozen=True)
class RedemptionDecision:
    status: Literal["approved", "partial"]
    redeemed_minor: int
    remaining_balance_minor: int
    currency: str


@dataclass(frozen=True)
class RedemptionFailure:
    code: str
    message: str


@dataclass(frozen=True)
class RedemptionResult:
    decision: RedemptionDecision | None = None
    error: RedemptionFailure | None = None

    @property
    def ok(self) -> bool:
        return self.decision is not None


Observer = Callable[[str, Mapping[str, str | int]], None]


def _currency(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip().upper()
    if not 3 <= len(normalized) <= 10 or not normalized.isalnum():
        return None
    return normalized


def _failure(code: str, message: str, observer: Observer | None) -> RedemptionResult:
    if observer is not None:
        observer("gift_card_redemption.rejected", {"reason": code})
    return RedemptionResult(error=RedemptionFailure(code=code, message=message))


def quote_redemption(
    card: GiftCard,
    amount_minor: int,
    currency: str,
    *,
    now: datetime | None = None,
    observer: Observer | None = None,
) -> RedemptionResult:
    """Quote a full or partial redemption without mutating card state."""
    if isinstance(amount_minor, bool) or not isinstance(amount_minor, int) or amount_minor <= 0:
        return _failure("INVALID_AMOUNT", "amount_minor must be a positive integer", observer)
    if isinstance(card.balance_minor, bool) or not isinstance(card.balance_minor, int) or card.balance_minor < 0:
        return _failure("INVALID_BALANCE", "card balance must be a non-negative integer", observer)

    requested_currency = _currency(currency)
    card_currency = _currency(card.currency)
    if requested_currency is None or card_currency is None:
        return _failure("CURRENCY_MISMATCH", "currency must be a valid currency code", observer)
    if requested_currency != card_currency:
        return _failure("CURRENCY_MISMATCH", "redemption currency does not match card currency", observer)
    if not isinstance(card.active, bool):
        return _failure("INVALID_CARD", "card active status must be boolean", observer)
    if not card.active:
        return _failure("INACTIVE_CARD", "gift card is not active", observer)

    current_time = now or datetime.now(timezone.utc)
    if not isinstance(current_time, datetime):
        return _failure("INVALID_TIMESTAMP", "now must be a datetime", observer)
    if current_time.tzinfo is None or current_time.utcoffset() is None:
        return _failure("INVALID_TIMESTAMP", "now must be timezone-aware", observer)
    if card.expires_at is not None:
        if not isinstance(card.expires_at, datetime):
            return _failure("INVALID_TIMESTAMP", "expires_at must be a datetime", observer)
        if card.expires_at.tzinfo is None or card.expires_at.utcoffset() is None:
            return _failure("INVALID_TIMESTAMP", "expires_at must be timezone-aware", observer)
        if current_time >= card.expires_at:
            return _failure("EXPIRED_CARD", "gift card has expired", observer)
    if card.balance_minor == 0:
        return _failure("EMPTY_BALANCE", "gift card has no remaining balance", observer)

    redeemed_minor = min(amount_minor, card.balance_minor)
    decision = RedemptionDecision(
        status="approved" if redeemed_minor == amount_minor else "partial",
        redeemed_minor=redeemed_minor,
        remaining_balance_minor=card.balance_minor - redeemed_minor,
        currency=card_currency,
    )
    if observer is not None:
        observer(
            "gift_card_redemption.quoted",
            {"currency": card_currency, "redeemed_minor": redeemed_minor, "status": decision.status},
        )
    return RedemptionResult(decision=decision)


__all__ = ["GiftCard", "RedemptionDecision", "RedemptionFailure", "RedemptionResult", "quote_redemption"]