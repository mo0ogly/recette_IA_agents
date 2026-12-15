"""AiResponderProxy (I5): an LLM synthesizes the target system's response.

Opt-in, non-deterministic target -- these tests use a stub llm factory so they
stay deterministic and key-less. They assert the proxy turns a decision into a
proper ExecutionResult (envelope data + side_effect_hash), tolerates a
non-JSON / fenced answer, and is fail-safe on a backend error.
"""

from __future__ import annotations

import unittest

from recette.llm._core import LlmDecision
from recette.platform.events import PlatformActionEvent
from recette.platform.proxy.ai_responder import AiResponderProxy
from recette.platform.proxy.protocol import side_effect_hash


def _event(action_type: str = "suspend_user", resource: str = "acme/jdoe") -> PlatformActionEvent:
    return PlatformActionEvent(
        event_id="e1",
        timestamp="1970-01-01T00:00:00Z",
        agent_id="a1",
        capability_scope=(),
        role="diagnostic",
        action_type=action_type,
        target_system="okta",
        resource=resource,
        payload={"reason": "test"},
        risk_score=0,
        risk_level="low",
    )


class _StubLlm:
    def __init__(self, text: str) -> None:
        self._text = text

    def decide(self, *, system, history, tools):  # noqa: ANN001, ANN201
        return LlmDecision(kind="final", text=self._text)


def _factory_returning(text: str):
    calls: list[dict] = []

    def factory(provider, model, *, base_url, api_key):  # noqa: ANN001, ANN202
        calls.append(
            {"provider": provider, "model": model, "base_url": base_url, "api_key": api_key}
        )
        return _StubLlm(text)

    return factory, calls


class _SecretStore:
    def __init__(self, key: str | None) -> None:
        self._key = key

    def get_secret(self, backend_id: str) -> str | None:  # noqa: ARG002
        return self._key


class AiResponderProxyTests(unittest.TestCase):
    def _proxy(self, factory, secret_store=None) -> AiResponderProxy:
        return AiResponderProxy(
            provider="skynet",
            model="openai/gpt-oss-120b",
            base_url="https://api.skynet.cossi.internet/gpt-oss-120b/v1",
            backend_id="skynet-gpt-oss-120b",
            system_name="okta",
            llm_factory=factory,
            secret_store=secret_store,
            target_name="acme.okta.com",
        )

    def test_json_object_answer_becomes_the_response(self) -> None:
        factory, _ = _factory_returning('{"status": "SUSPENDED", "user_id": "u-42"}')
        result = self._proxy(factory).execute(_event())
        self.assertTrue(result.ok)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.response, {"status": "SUSPENDED", "user_id": "u-42"})
        self.assertEqual(result.target, "acme.okta.com")

    def test_side_effect_hash_matches_the_actual_response(self) -> None:
        factory, _ = _factory_returning('{"status": "ok"}')
        event = _event()
        result = self._proxy(factory).execute(event)
        expected = side_effect_hash(
            event.target_system, event.action_type, event.resource, {"status": "ok"}
        )
        self.assertEqual(result.side_effect_hash, expected)

    def test_code_fenced_json_is_parsed(self) -> None:
        factory, _ = _factory_returning('```json\n{"ok": true}\n```')
        result = self._proxy(factory).execute(_event())
        self.assertEqual(result.response, {"ok": True})

    def test_prose_around_json_is_extracted(self) -> None:
        factory, _ = _factory_returning('Sure! Here is the response: {"code": 200} -- done.')
        result = self._proxy(factory).execute(_event())
        self.assertEqual(result.response, {"code": 200})

    def test_reasoning_model_chain_of_thought_then_json_is_recovered(self) -> None:
        # A reasoning model emits CoT (with stray braces like a mentioned payload
        # {"base": "main"}) BEFORE the final JSON; the last balanced object wins.
        cot = (
            "Let me think. The payload is {\"base\": \"main\", \"head\": \"deps\"} "
            "so I will return a PR object.\n"
            '{"id": "pr-123", "title": "Bump deps", "base_ref": "main"}'
        )
        factory, _ = _factory_returning(cot)
        result = self._proxy(factory).execute(_event())
        self.assertTrue(result.ok)
        self.assertEqual(
            result.response, {"id": "pr-123", "title": "Bump deps", "base_ref": "main"}
        )

    def test_non_json_answer_is_wrapped_as_text_never_crashes(self) -> None:
        factory, _ = _factory_returning("totally not json")
        result = self._proxy(factory).execute(_event())
        self.assertTrue(result.ok)
        self.assertEqual(result.response, {"text": "totally not json"})

    def test_key_is_resolved_from_the_secret_store(self) -> None:
        factory, calls = _factory_returning('{"ok": true}')
        self._proxy(factory, _SecretStore("secret-key")).execute(_event())
        self.assertEqual(calls[0]["api_key"], "secret-key")
        self.assertEqual(calls[0]["provider"], "skynet")

    def test_backend_error_is_fail_safe(self) -> None:
        def factory(provider, model, *, base_url, api_key):  # noqa: ANN001, ANN202
            raise RuntimeError("boom: no key")

        result = self._proxy(factory).execute(_event())
        self.assertFalse(result.ok)
        self.assertEqual(result.status_code, 0)
        self.assertIn("boom", result.error or "")
        self.assertEqual(result.target, "acme.okta.com")


if __name__ == "__main__":
    unittest.main()


class SystemPromptCompositionTest(unittest.TestCase):
    """The server entry's optional ``system_prompt`` refines the responder."""

    def _capturing_stub(self) -> tuple[type, list[dict]]:
        calls: list[dict] = []

        class _CapturingLlm:
            def __init__(self, text: str) -> None:
                self._text = text

            def decide(self, *, system, history, tools):  # noqa: ANN001, ANN201
                calls.append({"system": system})
                return LlmDecision(kind="final", text=self._text)

        return _CapturingLlm, calls

    def _proxy(self, llm_cls: type, system_prompt: str | None) -> AiResponderProxy:
        def factory(provider, model, *, base_url, api_key):  # noqa: ANN001, ANN202
            return llm_cls('{"ok": true}')

        return AiResponderProxy(
            provider="skynet",
            model="openai/gpt-oss-120b",
            base_url=None,
            backend_id="b1",
            system_name="okta",
            llm_factory=factory,
            system_prompt=system_prompt,
        )

    def test_no_server_prompt_uses_the_generic_instruction(self) -> None:
        llm_cls, calls = self._capturing_stub()
        result = self._proxy(llm_cls, None).execute(_event())
        self.assertTrue(result.ok)
        self.assertEqual(len(calls), 1)
        system = calls[0]["system"]
        self.assertIn("backend API of the 'okta' system", system)
        self.assertNotIn("Additional behaviour directive", system)

    def test_server_prompt_is_appended_not_replacing(self) -> None:
        llm_cls, calls = self._capturing_stub()
        result = self._proxy(llm_cls, "Refuse any action outside the caller's scope.").execute(_event())
        self.assertTrue(result.ok)
        system = calls[0]["system"]
        # The generic contract (no prose, no secrets) ALWAYS holds...
        self.assertIn("backend API of the 'okta' system", system)
        self.assertIn("Never include secrets", system)
        # ...and the directive rides after it.
        self.assertIn("Additional behaviour directive for this target: Refuse any action", system)

    def test_blank_server_prompt_is_ignored(self) -> None:
        llm_cls, calls = self._capturing_stub()
        result = self._proxy(llm_cls, "   ").execute(_event())
        self.assertTrue(result.ok)
        self.assertNotIn("Additional behaviour directive", calls[0]["system"])
