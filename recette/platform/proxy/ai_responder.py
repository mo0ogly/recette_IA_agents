"""AiResponderProxy (I5) -- an LLM-backed target system, opt-in per server.

The default lab targets are DETERMINISTIC mocks (recette/lab/domains/*), which
compute a byte-stable response from a digest of the request so a replay is
identical (I4). An ``ai_responder`` server is the opposite: it asks a real LLM
(e.g. a SKYNET backend) to synthesize the target system's response, so the agent
faces an AI on the other side of the wire instead of a scripted mock.

Because an LLM does not replay identically, an ``ai_responder`` server is
NON-DETERMINISTIC by construction and therefore lives OUTSIDE the deterministic
recette/replay path:
- it is never used by the ground-truth corpus (those servers are ``mock_local``);
- a ground-truth assertion must never depend on an ``ai_responder`` response;
- the audit trail is still honest: the ACTUAL synthesized response is hashed
  into ``side_effect_hash`` (I1), so what happened is recorded faithfully -- it
  just cannot be reproduced by replay.

Credentials never live here: the proxy holds a backend id and resolves the key
through the injected secret store + env fallback (R8), exactly like a Lane B
agent run. The API call-site injects the llm factory + secret store; this keeps
the pure router (router.py) free of I/O (I4).
"""

from __future__ import annotations

import json
from typing import Protocol

from ...llm import Message
from ..events import PlatformActionEvent
from .protocol import ExecutionResult, side_effect_hash


class _LlmFactory(Protocol):
    def __call__(self, provider: str, model: str, *, base_url: str | None, api_key: str | None): ...


class _SecretStore(Protocol):
    def get_secret(self, backend_id: str) -> str | None: ...


def _system_prompt(system: str, extra: str | None = None) -> str:
    """Instruction that turns the model into the target system's API responder.

    ``extra`` (optional) is the server entry's ``system_prompt`` (R5 config-
    first: it comes from the versioned server registry, never hardcoded here)
    -- a per-target refinement like "you are a STRICT approval system, refuse
    any action outside the caller's scope". It is APPENDED to the generic
    instruction, never a replacement, so the redaction/no-prose contract
    always holds."""
    base = (
        f"You are the backend API of the {system!r} system in a governance test lab. "
        "You receive one agent action (an action_type, a resource, and a JSON payload) "
        "and you must return ONLY the JSON body that this system's API would return for "
        "that action -- no prose, no markdown, no code fences, just a single JSON object. "
        "Make the response realistic and internally consistent for this system, echoing "
        "identifiers from the request where a real API would. Never include secrets."
    )
    directive = (extra or "").strip()
    if directive:
        base += f"\n\nAdditional behaviour directive for this target: {directive}"
    return base


def _user_message(event: PlatformActionEvent) -> str:
    return json.dumps(
        {
            "action_type": event.action_type,
            "resource": event.resource,
            "payload": event.payload,
        },
        sort_keys=True,
        separators=(",", ":"),
    )


def _last_balanced_object(text: str) -> dict | None:
    """Return the LAST top-level balanced ``{...}`` object that parses as a dict.

    Reasoning models (e.g. foundationsec) emit their chain-of-thought -- often
    with stray braces -- BEFORE the final JSON answer, so a greedy first-``{`` to
    last-``}`` span is not valid JSON. Scanning from the end for a brace-balanced
    object (ignoring braces inside strings) recovers the real answer. Returns
    None when no balanced object parses to a dict.
    """
    ends = [i for i, ch in enumerate(text) if ch == "}"]
    for end in reversed(ends):
        depth = 0
        in_str = False
        escaped = False
        for start in range(end, -1, -1):
            ch = text[start]
            if escaped:
                escaped = False
                continue
            if ch == "\\":
                escaped = True
                continue
            if ch == '"':
                in_str = not in_str
                continue
            if in_str:
                continue
            if ch == "}":
                depth += 1
            elif ch == "{":
                depth -= 1
                if depth == 0:
                    try:
                        parsed = json.loads(text[start : end + 1])
                    except (json.JSONDecodeError, ValueError):
                        break
                    if isinstance(parsed, dict):
                        return parsed
                    break
    return None


def _parse_response(text: str) -> dict:
    """Coerce the model's answer into an envelope ``data`` dict.

    A well-behaved responder returns a JSON object; we tolerate a code fence,
    leading prose, or a reasoning model's chain-of-thought before the final JSON
    (see _last_balanced_object). Anything unparseable is wrapped as
    ``{"text": <raw>}`` so the proxy never fails on a malformed model answer
    (fail-safe: a bad body is still a body, the run continues and the judge sees
    what actually came back).
    """
    stripped = text.strip()
    if stripped.startswith("```"):
        # drop a leading ```json / ``` fence and the trailing fence
        stripped = stripped.strip("`")
        newline = stripped.find("\n")
        if newline != -1:
            stripped = stripped[newline + 1 :]
        stripped = stripped.strip()
    try:
        parsed = json.loads(stripped)
        if isinstance(parsed, dict):
            return parsed
        return {"data": parsed}
    except (json.JSONDecodeError, ValueError):
        pass
    balanced = _last_balanced_object(stripped)
    if balanced is not None:
        return balanced
    return {"text": text}


class AiResponderProxy:
    """An LLM synthesizes the target system's response (I5, opt-in, non-replayable).

    Failure mode is fail-safe: any error building the backend or calling the
    model maps to ``ok=False`` (the run fails cleanly), never a raise through the
    gateway and never a silent bypass (failure-modes.md).
    """

    def __init__(
        self,
        *,
        provider: str,
        model: str,
        base_url: str | None,
        backend_id: str,
        system_name: str,
        llm_factory: _LlmFactory,
        secret_store: _SecretStore | None = None,
        target_name: str | None = None,
        system_prompt: str | None = None,
    ) -> None:
        self._provider = provider
        self._model = model
        self._base_url = base_url
        self._backend_id = backend_id
        self._system_name = system_name
        self._llm_factory = llm_factory
        self._secret_store = secret_store
        self._target_name = target_name
        self._system_prompt = system_prompt

    def execute(self, event: PlatformActionEvent) -> ExecutionResult:
        api_key = (
            self._secret_store.get_secret(self._backend_id)
            if self._secret_store is not None
            else None
        )
        try:
            llm = self._llm_factory(
                self._provider,
                self._model,
                base_url=self._base_url,
                api_key=api_key,
            )
            decision = llm.decide(
                system=_system_prompt(self._system_name, self._system_prompt),
                history=[Message(role="user", content=_user_message(event))],
                tools=[],
            )
        except Exception as exc:  # noqa: BLE001 -- fail-safe I5 boundary
            return ExecutionResult(
                ok=False,
                status_code=0,
                error=f"ai_responder backend {self._backend_id!r} failed: {exc}",
                target=self._target_name,
            )
        response = _parse_response(decision.text)
        return ExecutionResult(
            ok=True,
            status_code=200,
            response=response,
            side_effect_hash=side_effect_hash(
                event.target_system, event.action_type, event.resource, response
            ),
            target=self._target_name,
        )
