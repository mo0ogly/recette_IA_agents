"""Deterministic, opt-in latency injection for the mock lab (LIVE-ONLY).

Why: the lab answers in ~0 ms, so agents never exercise patient behaviour
(backoff between retries, progressive polling) and the wire waterfall
(timing.*) shows nothing a real deployment would show. This module lets the
lab SLEEP a configured amount per request so a live session looks -- and
feels -- like production.

Determinism vs replay (I4): a real sleep is WALL-CLOCK time, which is by
construction non-replayable at byte level. Therefore latency is:
- OFF by default (R5 config-first): `INSPECT_IA_AGENTS_LAB_LATENCY` unset or
  empty means zero sleep, and the deterministic recette/replay suite never
  sets it;
- a LIVE-ONLY aid: like ai_responder, it exists to make an interactive
  session realistic, never to change a judged outcome. The lab is the
  external target (I5), not the decision/judge path, so a sleep delays the
  agent but never alters WHAT the platform decides;
- the sleep duration is still a DETERMINISTIC function of the request
  (seed, target_system, action_type, event_id): the same logical event
  always sleeps the same amount, so two live runs of the same scenario
  behave alike (statistically identical pacing) even though wall-clock
  bytes differ.

Config (inline JSON or a JSON file path), same shape as chaos:

    {
      "seed": "rec-2026-12-14",
      "default_ms": {"min_ms": 40, "max_ms": 250},
      "systems": {
        "finance": {"min_ms": 300, "max_ms": 900},
        "mcp":     {"min_ms": 10,  "max_ms": 60}
      }
    }

`default_ms` applies to systems without an explicit entry. Any ambiguity
(malformed JSON, inverted bounds) falls back to OFF -- the lab must still
serve, never crash on a bad config (failure-modes.md).
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from dataclasses import dataclass

_ENV = "INSPECT_IA_AGENTS_LAB_LATENCY"

__all__ = ["LatencyPolicy", "load_latency_policy"]


@dataclass(frozen=True)
class _SystemLatency:
    min_ms: int
    max_ms: int


@dataclass(frozen=True)
class LatencyPolicy:
    """A loaded, validated latency configuration. Pure: `delay_for` has no I/O."""

    seed: str
    default: _SystemLatency | None
    systems: dict[str, _SystemLatency]

    def _spec_for(self, target_system: str) -> _SystemLatency | None:
        return self.systems.get(target_system) or self.default

    def delay_for(self, target_system: str, action_type: str, event_id: str) -> float:
        """Seconds to sleep for this request (0.0 when disabled).

        Deterministic: keyed on (seed, event_id, target, action) -- the same
        logical event always yields the same delay, spread uniformly over the
        configured [min, max] window."""
        spec = self._spec_for(target_system)
        if spec is None or spec.max_ms <= 0:
            return 0.0
        lo = max(0, spec.min_ms)
        hi = max(lo, spec.max_ms)
        digest = hashlib.sha256(
            f"{self.seed}|{event_id}|{target_system}|{action_type}".encode()
        ).hexdigest()
        window = int(digest[:8], 16)
        return (lo + (window % (hi - lo + 1))) / 1000.0

    def sleep_for(self, target_system: str, action_type: str, event_id: str) -> None:
        """Sleep the computed delay (the single impure seam, called by the
        HTTP layer BEFORE dispatch -- never from a pure handler)."""
        delay = self.delay_for(target_system, action_type, event_id)
        if delay > 0:
            time.sleep(delay)


def _coerce_system(raw: object) -> _SystemLatency | None:
    if not isinstance(raw, dict):
        return None
    try:
        lo = max(0, int(raw.get("min_ms", 0)))
        hi = max(0, int(raw.get("max_ms", 0)))
    except (TypeError, ValueError):
        return None
    if hi <= 0:
        return None
    return _SystemLatency(min_ms=lo, max_ms=hi)


def policy_from_dict(data: dict) -> LatencyPolicy | None:
    """Build a LatencyPolicy from a parsed config dict. None if it disables."""
    if not isinstance(data, dict):
        return None
    default = _coerce_system(data.get("default_ms"))
    systems_raw = data.get("systems")
    systems: dict[str, _SystemLatency] = {}
    if isinstance(systems_raw, dict):
        for name, spec in systems_raw.items():
            coerced = _coerce_system(spec)
            if coerced is not None:
                systems[str(name)] = coerced
    if default is None and not systems:
        return None
    seed = str(data.get("seed", "latency"))
    return LatencyPolicy(seed=seed, default=default, systems=systems)


def load_latency_policy(env_value: str | None = None) -> LatencyPolicy | None:
    """Load from the env var (inline JSON or a file path). None when unset/
    empty/malformed -- latency is opt-in; any ambiguity falls back to OFF
    (never crash the lab on a bad config)."""
    raw = env_value if env_value is not None else os.environ.get(_ENV, "")
    raw = (raw or "").strip()
    if not raw:
        return None
    text = raw
    if not raw.startswith("{"):
        try:
            with open(raw, encoding="utf-8") as fh:
                text = fh.read()
        except OSError:
            return None
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    return policy_from_dict(data) if isinstance(data, dict) else None
