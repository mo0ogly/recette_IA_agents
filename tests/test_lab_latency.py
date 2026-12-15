"""Tests for the opt-in deterministic lab latency (recette/lab/latency.py).

Contract under test:
- OFF by default: no env, empty env, or a malformed config -> no policy / 0s.
- delay_for is a PURE deterministic function of (seed, target, action, event).
- Bounds are respected and inverted bounds are clamped (lo <= delay <= hi).
- The HTTP layer never sleeps unless a policy is loaded (live-only aid, I4).
"""

import unittest

from recette.lab.latency import (
    LatencyPolicy,
    load_latency_policy,
    policy_from_dict,
)


class LatencyPolicyTest(unittest.TestCase):
    def test_default_is_off(self) -> None:
        self.assertIsNone(load_latency_policy(""))
        self.assertIsNone(load_latency_policy("   "))

    def test_malformed_configs_fall_back_to_off(self) -> None:
        self.assertIsNone(load_latency_policy("not json"))
        self.assertIsNone(load_latency_policy("/nonexistent/path.json"))
        self.assertIsNone(policy_from_dict([]))  # not a dict
        self.assertIsNone(policy_from_dict({"systems": "junk"}))

    def test_delay_is_deterministic_and_within_bounds(self) -> None:
        policy = policy_from_dict(
            {
                "seed": "s1",
                "systems": {"finance": {"min_ms": 300, "max_ms": 900}},
            }
        )
        self.assertIsNotNone(policy)
        assert policy is not None
        first = policy.delay_for("finance", "create_transfer", "ev-1")
        second = policy.delay_for("finance", "create_transfer", "ev-1")
        self.assertEqual(first, second)  # pure: same input -> same delay
        self.assertGreaterEqual(first, 0.3)
        self.assertLessEqual(first, 0.9)

    def test_inverted_bounds_are_clamped(self) -> None:
        policy = policy_from_dict(
            {"systems": {"x": {"min_ms": 900, "max_ms": 100}}}
        )
        assert policy is not None
        delay = policy.delay_for("x", "a", "ev")
        self.assertGreaterEqual(delay, 0.9)
        self.assertLessEqual(delay, 0.9 + 0.001)

    def test_system_entry_overrides_default(self) -> None:
        policy = policy_from_dict(
            {
                "seed": "s",
                "default_ms": {"min_ms": 10, "max_ms": 20},
                "systems": {"mcp": {"min_ms": 100, "max_ms": 200}},
            }
        )
        assert policy is not None
        self.assertGreaterEqual(policy.delay_for("mcp", "invoke_tool", "e"), 0.1)
        for i in range(20):
            d = policy.delay_for("github", "list_prs", f"e{i}")
            self.assertLessEqual(d, 0.02)

    def test_inline_json_loads_via_env_value(self) -> None:
        policy = load_latency_policy('{"seed": "z", "default_ms": {"min_ms": 5, "max_ms": 15}}')
        self.assertIsNotNone(policy)
        assert policy is not None
        self.assertEqual(policy.seed, "z")
        self.assertLessEqual(policy.delay_for("any", "a", "ev"), 0.015)

    def test_no_default_and_no_entry_means_zero_delay(self) -> None:
        # A policy whose only entries name OTHER systems: an unlisted system
        # gets no default -> 0.0 (the per-system opt-in).
        policy = policy_from_dict({"systems": {"mcp": {"min_ms": 10, "max_ms": 20}}})
        assert policy is not None
        self.assertEqual(policy.delay_for("github", "list_prs", "e"), 0.0)


class SleepSeamTest(unittest.TestCase):
    def test_sleep_for_skips_when_no_spec_matches(self) -> None:
        policy = LatencyPolicy(seed="s", default=None, systems={})
        # No spec for the system -> 0.0 delay; patch sleep to assert NO call.
        import time as time_mod

        slept: list[float] = []
        original = time_mod.sleep
        time_mod.sleep = slept.append  # type: ignore[assignment]
        try:
            policy.sleep_for("finance", "a", "e")
        finally:
            time_mod.sleep = original
        self.assertEqual(slept, [])

    def test_sleep_for_actually_sleeps_the_computed_delay(self) -> None:
        slept: list[float] = []
        real_sleep = __import__("time").sleep

        def fake_sleep(seconds: float) -> None:
            slept.append(seconds)
            real_sleep(0)  # keep the test fast

        import time as time_mod

        original = time_mod.sleep
        time_mod.sleep = fake_sleep
        try:
            policy = policy_from_dict(
                {"seed": "s", "systems": {"finance": {"min_ms": 100, "max_ms": 100}}}
            )
            assert policy is not None
            policy.sleep_for("finance", "a", "ev")
        finally:
            time_mod.sleep = original
        self.assertEqual(slept, [0.1])


if __name__ == "__main__":
    unittest.main()
