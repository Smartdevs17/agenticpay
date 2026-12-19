"""Incremental memoization cache for ML service agent handshakes (#1800)."""

from dataclasses import dataclass
from typing import Callable, Dict, Tuple


@dataclass(frozen=True)
class HandshakeRecord:
    agent_id: str
    key_version: int
    capabilities_hash: str
    verified: bool


class IncrementalHandshakeCache:
    def __init__(self) -> None:
        self._store: Dict[str, Tuple[int, str, HandshakeRecord]] = {}

    def get_or_compute(
        self,
        agent_id: str,
        key_version: int,
        capabilities_hash: str,
        compute: Callable[[], HandshakeRecord],
    ) -> HandshakeRecord:
        cached = self._store.get(agent_id)
        if cached and cached[0] == key_version and cached[1] == capabilities_hash:
            return cached[2]
        record = compute()
        self._store[agent_id] = (key_version, capabilities_hash, record)
        return record
