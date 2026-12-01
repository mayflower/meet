"""Reusable thread-safe in-process sliding-window rate limiter."""

from __future__ import annotations

import math
import threading
import time

from wortlaut.oidc import Principal


def principal_rate_key(principal: Principal) -> str:
    """Return a stable per-principal identifier for session binding and rate limiting."""
    return f"{principal.kind}:{principal.sub or ''}:{(principal.email or '').lower()}"


class SlidingWindowRateLimiter:
    """In-process sliding-window rate limiter with bounded key eviction."""

    def __init__(self, *, window_seconds: float = 60.0, max_keys: int = 1024) -> None:
        self.window_seconds = float(window_seconds)
        self.max_keys = int(max_keys)
        self._lock = threading.Lock()
        self._buckets: dict[str, list[float]] = {}

    def check(self, key: str, *, limit: int) -> tuple[bool, int]:
        """Record a request if under ``limit``; otherwise return ``(False, retry_after_sec)``."""
        if limit <= 0:
            return False, max(1, math.ceil(self.window_seconds))
        now_mono = time.monotonic()
        with self._lock:
            bucket = [
                ts for ts in self._buckets.get(key, []) if now_mono - ts < self.window_seconds
            ]
            if len(bucket) >= limit:
                self._buckets[key] = bucket
                retry_after = max(1, math.ceil(self.window_seconds - (now_mono - bucket[0])))
                return False, retry_after
            bucket.append(now_mono)
            self._buckets[key] = bucket
            if len(self._buckets) > self.max_keys:
                stale = [
                    k
                    for k, stamps in self._buckets.items()
                    if not stamps or (now_mono - stamps[-1]) >= self.window_seconds
                ]
                for k in stale:
                    self._buckets.pop(k, None)
                if len(self._buckets) > self.max_keys:
                    excess = len(self._buckets) - self.max_keys
                    oldest = sorted(
                        self._buckets,
                        key=lambda k: self._buckets[k][-1],
                    )[:excess]
                    for k in oldest:
                        self._buckets.pop(k, None)
        return True, 0

    def reset(self) -> None:
        """Clear all tracked rate-limit buckets (used by tests)."""
        with self._lock:
            self._buckets.clear()
