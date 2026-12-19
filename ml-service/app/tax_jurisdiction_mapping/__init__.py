"""Tax jurisdiction mapping with strategy-pattern dispatch (#1764).

Python mirror of ``backend/src/events/tax_jurisdiction_mapping`` for the ML
service feature pipeline. Signals are tried in priority order. Each strategy
normalises its own evidence (country aliases, case, subdivision format) and
returns ``None`` when its signal is missing or unusable, so resolution falls
through to the next strategy.

    resolver = TaxJurisdictionResolver()
    result = resolver.resolve({"billing_address": {"country": "us", "subdivision": "ca"}})
    result.jurisdiction  # "US-CA"

New sources are added with ``resolver.register(strategy)``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict, Iterable, List, Mapping, Optional, Tuple

__all__ = [
    "TaxJurisdictionError",
    "NormalizedJurisdiction",
    "JurisdictionStrategy",
    "TaxJurisdictionResolver",
    "normalize_country",
    "normalize_subdivision",
    "default_strategies",
]

COUNTRY_ALIASES = {"UK": "GB", "USA": "US", "UAE": "AE", "EL": "GR"}
VALID_COUNTRY_CODES = None  # format check only; ISO list lives in the backend mapping


class TaxJurisdictionError(ValueError):
    """Raised when resolver input or a strategy registration is invalid."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class NormalizedJurisdiction:
    country: str
    subdivision: Optional[str]
    jurisdiction: str
    source: str
    confidence: str


def normalize_country(raw: object) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    value = raw.strip().upper()
    if not value or len(value) > 3:
        return None
    mapped = COUNTRY_ALIASES.get(value, value)
    if len(mapped) != 2 or not mapped.isalpha() or mapped == "XX":
        return None
    return mapped


def normalize_subdivision(raw: object) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    value = raw.strip().upper()
    if len(value) >= 3 and value[2] == "-" and value[:2].isalpha():
        value = value[3:]
    if not (1 <= len(value) <= 3) or not value.isalnum():
        return None
    return value


@dataclass(frozen=True)
class JurisdictionStrategy:
    source: str
    priority: int
    confidence: str
    resolve: Callable[[Mapping[str, Mapping[str, object]]], Optional[Tuple[str, Optional[str]]]]


def _address_strategy(source: str, priority: int, confidence: str, key: str) -> JurisdictionStrategy:
    def resolve(signals: Mapping[str, Mapping[str, object]]) -> Optional[Tuple[str, Optional[str]]]:
        raw = signals.get(key)
        if not isinstance(raw, Mapping):
            return None
        country = normalize_country(raw.get("country"))
        if country is None:
            return None
        return country, normalize_subdivision(raw.get("subdivision"))

    return JurisdictionStrategy(source=source, priority=priority, confidence=confidence, resolve=resolve)


def _country_strategy(source: str, priority: int, confidence: str, key: str) -> JurisdictionStrategy:
    def resolve(signals: Mapping[str, Mapping[str, object]]) -> Optional[Tuple[str, Optional[str]]]:
        raw = signals.get(key)
        if not isinstance(raw, Mapping):
            return None
        country = normalize_country(raw.get("country"))
        return (country, None) if country is not None else None

    return JurisdictionStrategy(source=source, priority=priority, confidence=confidence, resolve=resolve)


def default_strategies() -> List[JurisdictionStrategy]:
    """Highest confidence and priority first."""
    return [
        _country_strategy("tax_id", 10, "documented", "tax_id"),
        _address_strategy("customer_declared", 20, "declared", "customer_declared"),
        _address_strategy("billing_address", 30, "documented", "billing_address"),
        _address_strategy("shipping_address", 40, "documented", "shipping_address"),
        _country_strategy("ip_geo", 50, "inferred", "ip_geo"),
    ]


class TaxJurisdictionResolver:
    def __init__(self, strategies: Optional[Iterable[JurisdictionStrategy]] = None) -> None:
        self._strategies: List[JurisdictionStrategy] = []
        for strategy in strategies if strategies is not None else default_strategies():
            self.register(strategy)

    def register(self, strategy: JurisdictionStrategy) -> "TaxJurisdictionResolver":
        if not strategy.source or not callable(strategy.resolve):
            raise TaxJurisdictionError("INVALID_SIGNAL", "strategy needs a source and a resolve function")
        self._strategies = [existing for existing in self._strategies if existing.source != strategy.source]
        self._strategies.append(strategy)
        self._strategies.sort(key=lambda item: item.priority)
        return self

    def sources(self) -> List[str]:
        return [strategy.source for strategy in self._strategies]

    def resolve(self, signals: Mapping[str, Mapping[str, object]]) -> Optional[NormalizedJurisdiction]:
        if not isinstance(signals, Mapping):
            raise TaxJurisdictionError("INVALID_SIGNAL", "signals must be a mapping")
        for strategy in self._strategies:
            resolved = strategy.resolve(signals)
            if resolved is None:
                continue
            country_raw, subdivision_raw = resolved
            country = normalize_country(country_raw)
            if country is None:
                continue
            subdivision = normalize_subdivision(subdivision_raw)
            jurisdiction = f"{country}-{subdivision}" if subdivision else country
            return NormalizedJurisdiction(
                country=country,
                subdivision=subdivision,
                jurisdiction=jurisdiction,
                source=strategy.source,
                confidence=strategy.confidence,
            )
        return None
