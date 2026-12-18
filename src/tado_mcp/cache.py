"""A tiny time-based cache so repeated questions don't burn tado API calls."""

from __future__ import annotations

import threading
import time
from typing import Any, Callable


class TTLCache:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._data: dict[str, tuple[float, Any]] = {}

    def get(self, key: str, ttl: float) -> tuple[Any, float] | None:
        """Return (value, age_seconds) if present and younger than ttl."""
        with self._lock:
            item = self._data.get(key)
        if item is None:
            return None
        stored_at, value = item
        age = self._clock() - stored_at
        if age > ttl:
            return None
        return value, age

    def get_any_age(self, key: str) -> tuple[Any, float] | None:
        with self._lock:
            item = self._data.get(key)
        if item is None:
            return None
        stored_at, value = item
        return value, self._clock() - stored_at

    def set(self, key: str, value: Any) -> None:
        with self._lock:
            self._data[key] = (self._clock(), value)

    def invalidate(self, *keys: str) -> None:
        with self._lock:
            for key in keys:
                self._data.pop(key, None)
