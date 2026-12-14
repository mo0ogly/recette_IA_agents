# tests/test_proxy_router.py
"""B6: per-agent proxy routing via the server registry (I5).

resolve_proxy is pure: given the agent entry, the configured servers and the
default proxy, it returns the ExternalSystemProxy the run must execute
through, or raises ValueError (fail-safe: a dangling/unsupported server
reference must fail the run, never silently fall back to the default).
"""

from __future__ import annotations

import unittest

from recette.platform.proxy.lab_proxy import LabHttpProxy
from recette.platform.proxy.router import resolve_proxy

SERVERS = [
    {"id": "gh-mock", "system": "github", "mode": "mock_local", "port": 9101},
    {
        "id": "gl-lab",
        "system": "gitlab",
        "mode": "declared_url",
        "base_url": "http://lab.internal:9000",
    },
    {"id": "okta-prod", "system": "okta", "mode": "real_saas", "owner": "secops"},
    {
        "id": "okta-ai",
        "system": "okta",
        "mode": "ai_responder",
        "ai_backend_id": "skynet-gpt-oss-120b",
    },
]


def _base_url(proxy: LabHttpProxy) -> str:
    # StdlibHttpClient exposes a public base_url; the client handle on the
    # proxy is private, which is acceptable introspection in tests.
    return proxy._client.base_url  # noqa: SLF001


class ProxyRouterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.default = LabHttpProxy("http://localhost:8082")

    def test_agent_without_server_returns_the_exact_default(self) -> None:
        agent = {"id": "a1", "target_system": "github"}
        resolved = resolve_proxy(agent, SERVERS, self.default)
        self.assertIs(resolved, self.default)

    def test_agent_with_empty_server_returns_the_exact_default(self) -> None:
        agent = {"id": "a1", "target_system": "github", "server": ""}
        resolved = resolve_proxy(agent, SERVERS, self.default)
        self.assertIs(resolved, self.default)

    def test_mock_local_routes_to_loopback_ip_matching_server_manager(self) -> None:
        # ServerManager binds and health-checks 127.0.0.1 explicitly; the proxy
        # base must use the same literal IP (not "localhost", which may resolve
        # to ::1 first on some hosts and miss the bound IPv4 socket).
        agent = {"id": "a1", "target_system": "github", "server": "gh-mock"}
        resolved = resolve_proxy(agent, SERVERS, self.default)
        self.assertIsInstance(resolved, LabHttpProxy)
        self.assertIsNot(resolved, self.default)
        self.assertEqual(_base_url(resolved), "http://127.0.0.1:9101")

    def test_declared_url_routes_to_base_url(self) -> None:
        agent = {"id": "a2", "target_system": "gitlab", "server": "gl-lab"}
        resolved = resolve_proxy(agent, SERVERS, self.default)
        self.assertIsInstance(resolved, LabHttpProxy)
        self.assertEqual(_base_url(resolved), "http://lab.internal:9000")

    def test_unknown_server_id_is_an_error_not_a_fallback(self) -> None:
        agent = {"id": "a1", "target_system": "github", "server": "gh-missing"}
        with self.assertRaises(ValueError) as ctx:
            resolve_proxy(agent, SERVERS, self.default)
        self.assertIn("gh-missing", str(ctx.exception))

    def test_real_saas_without_factory_is_an_error(self) -> None:
        # No real_proxy_factory injected -> the pure router cannot build a real
        # proxy (holds no credentials) -> fail-safe error, never the default.
        agent = {"id": "a3", "target_system": "okta", "server": "okta-prod"}
        with self.assertRaises(ValueError) as ctx:
            resolve_proxy(agent, SERVERS, self.default)
        self.assertIn("real_saas execution requires realmode wiring", str(ctx.exception))

    def test_real_saas_uses_injected_factory(self) -> None:
        # With a factory injected, real_saas routes to the factory-built proxy,
        # which receives the resolved server entry.
        sentinel = object()
        seen: list[dict] = []

        def factory(server: dict) -> object:
            seen.append(server)
            return sentinel

        agent = {"id": "a3", "target_system": "okta", "server": "okta-prod"}
        resolved = resolve_proxy(agent, SERVERS, self.default, real_proxy_factory=factory)
        self.assertIs(resolved, sentinel)
        self.assertEqual(seen[0]["id"], "okta-prod")

    def test_factory_is_not_called_for_lab_modes(self) -> None:
        # A lab-mode agent never triggers the real factory (no env/credential reach).
        called = []
        agent = {"id": "a1", "target_system": "github", "server": "gh-mock"}
        resolve_proxy(agent, SERVERS, self.default, real_proxy_factory=lambda s: called.append(s))
        self.assertEqual(called, [])

    def test_ai_responder_without_factory_is_an_error(self) -> None:
        # No ai_responder_factory injected -> the pure router cannot build an
        # LLM-backed proxy (holds no keys) -> fail-safe error, never the default.
        agent = {"id": "a4", "target_system": "okta", "server": "okta-ai"}
        with self.assertRaises(ValueError) as ctx:
            resolve_proxy(agent, SERVERS, self.default)
        self.assertIn("ai_responder execution requires an injected", str(ctx.exception))

    def test_ai_responder_uses_injected_factory(self) -> None:
        sentinel = object()
        seen: list[dict] = []

        def factory(server: dict) -> object:
            seen.append(server)
            return sentinel

        agent = {"id": "a4", "target_system": "okta", "server": "okta-ai"}
        resolved = resolve_proxy(agent, SERVERS, self.default, ai_responder_factory=factory)
        self.assertIs(resolved, sentinel)
        self.assertEqual(seen[0]["id"], "okta-ai")

    def test_ai_responder_factory_not_called_for_other_modes(self) -> None:
        called: list[dict] = []
        agent = {"id": "a1", "target_system": "github", "server": "gh-mock"}
        resolve_proxy(agent, SERVERS, self.default, ai_responder_factory=lambda s: called.append(s))
        self.assertEqual(called, [])

    def test_unsupported_mode_is_an_error(self) -> None:
        servers = [{"id": "weird", "system": "github", "mode": "carrier_pigeon"}]
        agent = {"id": "a1", "target_system": "github", "server": "weird"}
        with self.assertRaises(ValueError) as ctx:
            resolve_proxy(agent, servers, self.default)
        self.assertIn("weird", str(ctx.exception))

    def test_mock_local_without_integer_port_is_an_error(self) -> None:
        servers = [{"id": "gh-bad", "system": "github", "mode": "mock_local", "port": "9101"}]
        agent = {"id": "a1", "target_system": "github", "server": "gh-bad"}
        with self.assertRaises(ValueError) as ctx:
            resolve_proxy(agent, servers, self.default)
        self.assertIn("gh-bad", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
