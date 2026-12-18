"""Track tado's daily API quota from the `ratelimit` response header.

tado returns e.g. ``ratelimit: "perday";r=87`` on each API response, and
``"perday";r=0;t=3600`` once the quota is used up (t = seconds until refill).
See https://help.tado.com/en/articles/12165739-limitation-for-rest-api-usage
"""

from __future__ import annotations

import re
import threading
import time
from dataclasses import dataclass

import requests

_R_RE = re.compile(r"(?:^|;)\s*r=(\d+)")
_T_RE = re.compile(r"(?:^|;)\s*t=(\d+)")


def parse_ratelimit(header: str | None) -> tuple[int | None, int | None]:
    """Return (remaining, seconds_until_refill) from a ratelimit header."""
    if not header:
        return None, None
    r = _R_RE.search(header)
    t = _T_RE.search(header)
    return (int(r.group(1)) if r else None, int(t.group(1)) if t else None)


@dataclass
class QuotaSnapshot:
    remaining: int | None
    refill_at: float | None  # unix time when the quota refills, if known
    observed_at: float | None
    calls_this_session: int

    def as_dict(self) -> dict:
        now = time.time()
        return {
            "remaining_today": self.remaining,
            "refill_in_seconds": (
                max(0, int(self.refill_at - now)) if self.refill_at else None
            ),
            "last_seen_seconds_ago": (
                int(now - self.observed_at) if self.observed_at else None
            ),
            "api_calls_this_session": self.calls_this_session,
        }


class QuotaTracker:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._remaining: int | None = None
        self._refill_at: float | None = None
        self._observed_at: float | None = None
        self._calls = 0

    def record(self, header: str | None) -> None:
        remaining, refill = parse_ratelimit(header)
        now = time.time()
        with self._lock:
            self._calls += 1
            if remaining is not None:
                self._remaining = remaining
                self._observed_at = now
                self._refill_at = now + refill if refill is not None else None

    def snapshot(self) -> QuotaSnapshot:
        with self._lock:
            remaining = self._remaining
            # Once the refill time passes the quota is back; we just don't know the size.
            if self._refill_at is not None and time.time() >= self._refill_at:
                remaining = None
            return QuotaSnapshot(remaining, self._refill_at, self._observed_at, self._calls)


class QuotaTrackingSession(requests.Session):
    """A requests session that records tado's ratelimit header on each API response."""

    def __init__(self, tracker: QuotaTracker) -> None:
        super().__init__()
        self.tracker = tracker

    def send(self, request, **kwargs):  # type: ignore[override]
        response = super().send(request, **kwargs)
        if "my.tado.com" in (request.url or "") or "hops.tado.com" in (request.url or ""):
            self.tracker.record(response.headers.get("ratelimit"))
        return response
