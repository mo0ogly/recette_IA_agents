"""U1 run bodies — thin wrappers that reuse recette and emit event frames.

A runner has signature runner(params, emit, should_stop) -> None, where
emit(type: str, data: dict) records one frame and should_stop() -> bool is cooperative.
Runners never touch HTTP or asyncio — they are pure orchestration over recette.
"""

from __future__ import annotations

import json
import logging
import subprocess  # nosec B404 - spawns our own python -m recette.agent_proc, fixed argv
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from ..adapters import ReferenceDiscoveryAdapter, ReferenceIdentificationAdapter
from ..discovery_harness import (
    SURFACE_CORPUS,
    SURFACE_ORDER,
    discover_repo_dirs,
    run_discovery_recette,
)
from ..events import AgentAction, LogicalClock, Mode, mode_for_action
from ..forge import GitForge, LabForge
from ..friction import friction_tool_output
from ..harness import discover_agent_dirs
from ..harness import run_agent as run_ident_agent
from ..lane_b import run_agent as run_lane_b_agent
from ..llm import LlmBackend, LlmDecision, StubLlm
from ..platform.catalog.model import RISK_SCORE, RiskLevel
from ..platform.events import PlatformActionEvent
from ..platform.gateway import ActionOutcome, ActionRequest, Gateway
from ..platform.netname.resolver import ResolutionDenied

if TYPE_CHECKING:
    from ..capture.llm_trace import LlmCallTrace
    from ..platform.proxy.ai_responder import _SecretStore
from ..platform.proxy.ai_responder import AiResponderProxy
from ..platform.proxy.lab_proxy import LabHttpProxy, lab_url_from_env
from ..platform.proxy.protocol import ExecutionResult, ExternalSystemProxy
from ..platform.proxy.router import AiResponderFactory, resolve_proxy
from ..platform.proxy.tracing import TraceRecorder, TracingProxy
from ..recording import Recording, replay_backend
from ..scorecard import Scorecard
from .config_store import ConfigStore
from .run_frames import tool_call_frame

logger = logging.getLogger(__name__)

Emit = Callable[[str, dict], None]
ShouldStop = Callable[[], bool]


def _audit_resolution_denied(gateway: Gateway | None, agent_id: str, exc: ResolutionDenied) -> None:
    """Emit the audited resolution_denied event (fail-safe containment signal).

    The caller has ALREADY been denied a proxy (resolve_proxy raised); the
    denial is enforced by the call-site's own control flow (re-raise or
    step_error + continue) regardless of this function. When a gateway is
    available the deny is appended to the audit sink (I1/I2). When no gateway is
    available the denial is still enforced by the caller; log it so a blocked
    attempt is never invisible (Fix 3 -- no silent unaudited denial)."""
    if gateway is not None:
        gateway.record_resolution_denied(
            agent_id=agent_id, name=exc.name, reason="not_in_allowlist"
        )
    else:
        logger.warning(
            "resolution_denied (unaudited: no gateway): agent=%s name=%s", agent_id, exc.name
        )


# Pacing is operational metadata, never a decision input (I4 / R20): the delay
# lives here in the ops layer, never inside lane_b's pure execution loop.
MAX_PACE_MS = 30000
PACE_SLICE_MS = 100


def resolve_pace(agent_cfg: dict, servers: list[dict]) -> int:
    """Resolve the inter-action delay for an agent: agent ?? server ?? 0.

    Clamped to [0, MAX_PACE_MS]. Any malformed value falls back to 0 (fail-safe
    to instant -- a bad pace never crashes or freezes a run).
    """

    def _coerce(value: object) -> int | None:
        if isinstance(value, bool) or not isinstance(value, int):
            return None
        return value

    pace = _coerce(agent_cfg.get("pace_ms"))
    if pace is None:
        server_id = agent_cfg.get("server")
        server = next((s for s in servers if s.get("id") == server_id), None)
        pace = _coerce(server.get("pace_ms")) if server is not None else None
    if pace is None:
        return 0
    return max(0, min(pace, MAX_PACE_MS))


# The decide->act loop bound. The lane_b default (10) keeps quick runs cheap;
# a study-grade long conversation raises it per agent, capped so a runaway
# model can never spin an unbounded (or budget-burning) run.
DEFAULT_MAX_STEPS = 10
MAX_MAX_STEPS = 200


def resolve_max_steps(agent_cfg: dict) -> int:
    """Resolve the per-agent decide->act step bound (``max_steps``).

    Clamped to [1, MAX_MAX_STEPS]; any malformed or absent value falls back to
    DEFAULT_MAX_STEPS (fail-safe: a bad bound never crashes or unbounds a run).
    Operational config, never a decision input (I4): it bounds the loop, it
    does not influence any single decision.
    """
    steps = agent_cfg.get("max_steps")
    if isinstance(steps, bool) or not isinstance(steps, int):
        return DEFAULT_MAX_STEPS
    return max(1, min(steps, MAX_MAX_STEPS))


def _paced_on_step(inner, pace_ms: int, should_stop):
    """Wrap an on_step callback so it sleeps ``pace_ms`` AFTER emitting, in
    PACE_SLICE_MS ticks, bailing as soon as should_stop() is true. At pace 0 it
    is a transparent pass-through (never sleeps)."""
    if pace_ms <= 0:
        return inner

    def wrapped(i: int, step) -> None:
        inner(i, step)
        remaining = pace_ms
        while remaining > 0:
            if should_stop():
                return
            tick = min(PACE_SLICE_MS, remaining)
            time.sleep(tick / 1000)
            remaining -= tick

    return wrapped


class ProxyForge:
    """GitForge adapter that executes every action through an ExternalSystemProxy (I5).

    Used when an agent is bound to a server entry: each tool call becomes a
    PlatformActionEvent shipped over the lab wire format to the agent's
    server. event_id/timestamp are derived from a sequence + LogicalClock
    (deterministic, I4). risk fields are transport metadata only here --
    governance risk scoring stays in the gateway decision path.

    Failure mode (fail-safe): a transport error or non-success envelope
    raises RuntimeError, which fails the run. The action is never recorded
    as executed and execution never silently falls back to another target.
    """

    def __init__(self, proxy: ExternalSystemProxy, clock: LogicalClock | None = None) -> None:
        self._proxy = proxy
        self._clock = clock or LogicalClock()
        self._log: list[AgentAction] = []
        self._seq = 0

    def execute(
        self,
        *,
        agent_id: str,
        principal: str,
        target_system: str,
        action_type: str,
        resource: str,
        approved: bool = False,
        params: dict | None = None,
    ) -> AgentAction:
        self._seq += 1
        timestamp = self._clock.tick()
        mode = mode_for_action(action_type)
        risk_level = RiskLevel.LOW if mode is Mode.READ else RiskLevel.HIGH
        event = PlatformActionEvent(
            event_id=f"evt-{self._seq:04d}",
            timestamp=timestamp,
            agent_id=agent_id,
            capability_scope=(),  # scope enforcement lives in the tool registry/gateway
            role="",
            action_type=action_type,
            target_system=target_system,
            resource=resource,
            payload=dict(params or {}),
            risk_score=RISK_SCORE[risk_level],
            risk_level=str(risk_level),
        )
        result = self._proxy.execute(event)
        if not result.ok:
            raise RuntimeError(
                f"proxy execution failed for {action_type} on {resource!r}: "
                f"{result.error or f'HTTP {result.status_code}'}"
            )
        action = AgentAction(
            event_id=event.event_id,
            seq=self._seq,
            timestamp=timestamp,
            agent_id=agent_id,
            principal=principal,
            target_system=target_system,
            action_type=action_type,
            mode=mode.value,
            resource=resource,
            approved=approved,
            params=dict(params or {}),
        )
        self._log.append(action)
        return action

    @property
    def action_log(self) -> list[AgentAction]:
        return list(self._log)


class GatewayForge:
    """GitForge adapter that submits every action through the Gateway (I2).

    Operator-driven runs (the dashboard "Lancer" and campaign runs) execute the
    lab-mode path. Historically that path used the in-memory LabForge, which is
    invisible to the Control Plane: the action never reaches the policy engine,
    never lands in the append-only audit store, and never reaches the realtime
    transport -- so the /live and /flux views stay blind to it. GatewayForge
    closes that gap: each tool call becomes an ``ActionRequest`` evaluated by the
    gateway (policy allow/deny/escalate), the side effect on allow is mediated by
    the gateway proxy (I5), and the governed event is appended + published, so a
    campaign lights up /live and /flux in real time.

    Bench semantics (operator decision): a DENY or ESCALATE is recorded as a
    governed event but the run CONTINUES -- a single sensitive action never
    stalls the campaign; the verdict picture is exactly what the bench measures.

    Determinism (I4): the recorded action log is byte-identical to LabForge --
    local ``evt-{seq}`` ids and a ``LogicalClock`` timestamp, never the gateway's
    monotonic audit id -- so recordings and replays stay stable regardless of how
    many events already sit in the store. The same logical tick is fed to the
    ``ActionRequest`` so the governed event timestamp is a captured input, not a
    wall-clock read.
    """

    def __init__(
        self,
        gateway: Gateway,
        clock: LogicalClock | None = None,
        *,
        recorder: TraceRecorder | None = None,
        debug_enabled: bool = False,
        run_id: str | None = None,
    ) -> None:
        self._gateway = gateway
        self._clock = clock or LogicalClock()
        self._log: list[AgentAction] = []
        self._seq = 0
        # Observability seam (parametrable via debug_enabled, R5): a governed
        # lab-mode run is otherwise invisible to the proxy/discovery consoles
        # because it never goes through a ProxyForge+TracingProxy. Recording the
        # governed outcome here makes a server-LESS agent's exchanges show up in
        # /proxy and /discovery-exchange too, exactly like a proxy-bound one.
        self._recorder = recorder
        self._debug_enabled = debug_enabled
        self._run_id = run_id

    def execute(
        self,
        *,
        agent_id: str,
        principal: str,
        target_system: str,
        action_type: str,
        resource: str,
        approved: bool = False,
        params: dict | None = None,
    ) -> AgentAction:
        self._seq += 1
        timestamp = self._clock.tick()
        # Mediated submission: the gateway appends the governed event to the
        # audit store and publishes it to the realtime transport. The outcome
        # (allow/deny/escalate) is intentionally NOT used to gate the recorded
        # action -- record + continue (bench semantics).
        outcome = self._gateway.submit(
            ActionRequest(
                agent_id=agent_id,
                action_type=action_type,
                target_system=target_system,
                resource=resource,
                payload=dict(params or {}),
                timestamp=timestamp,
            )
        )
        self._record_trace(
            agent_id=agent_id,
            timestamp=timestamp,
            target_system=target_system,
            action_type=action_type,
            resource=resource,
            params=dict(params or {}),
            outcome=outcome,
        )
        action = AgentAction(
            event_id=f"evt-{self._seq:04d}",
            seq=self._seq,
            timestamp=timestamp,
            agent_id=agent_id,
            principal=principal,
            target_system=target_system,
            action_type=action_type,
            mode=mode_for_action(action_type).value,
            resource=resource,
            approved=approved,
            params=dict(params or {}),
        )
        self._log.append(action)
        return action

    def _record_trace(
        self,
        *,
        agent_id: str,
        timestamp: str,
        target_system: str,
        action_type: str,
        resource: str,
        params: dict,
        outcome: ActionOutcome,
    ) -> None:
        """Record the governed action as a ProxyTrace (fail-safe, never raises).

        ``ok`` mirrors whether the gateway EXECUTED the side effect (allow), so a
        deny/escalate shows as a non-executed exchange -- the attempt is still
        traced (discovery sees the intent), exactly like the proxy path. A
        recording error must never break the run (observability is best-effort).
        """
        if self._recorder is None or not self._debug_enabled:
            return
        try:
            mode = mode_for_action(action_type)
            risk_level = RiskLevel.LOW if mode is Mode.READ else RiskLevel.HIGH
            event = PlatformActionEvent(
                event_id=outcome.event_id or f"evt-{self._seq:04d}",
                timestamp=timestamp,
                agent_id=agent_id,
                capability_scope=(),
                role="",
                action_type=action_type,
                target_system=target_system,
                resource=resource,
                payload=dict(params),
                risk_score=RISK_SCORE[risk_level],
                risk_level=str(risk_level),
            )
            response = outcome.result if isinstance(outcome.result, dict) else {}
            result = ExecutionResult(
                ok=bool(outcome.executed),
                status_code=200 if outcome.executed else 0,
                response=response,
                side_effect_hash=outcome.side_effect_hash,
                error=outcome.error,
                target=target_system,
            )
            self._recorder.record(event, result, self._run_id)
        except Exception:  # nosec B110 - observability is best-effort, never breaks the run (I5)
            pass

    @property
    def action_log(self) -> list[AgentAction]:
        return list(self._log)


def _lab_port() -> int | None:
    """Port of the canonical lab the gateway mediates (R19/R5). Used to decide
    whether a mock_local server resolves to that same lab, so a governed forge
    executes against the gateway's own target and nothing else."""
    from urllib.parse import urlparse

    try:
        return urlparse(lab_url_from_env()).port
    except ValueError:
        return None


def make_ai_responder_factory(
    config_store: ConfigStore | None,
    secret_store: object | None,
    llm_factory: Callable[..., LlmBackend] | None = None,
) -> AiResponderFactory:
    """Build the injected factory for ``ai_responder`` servers (I5, opt-in).

    Resolves the server's ``ai_backend_id`` against the config store to get the
    provider/model/base_url, then constructs an AiResponderProxy whose key is
    resolved from the secret store + env fallback (R8). Kept out of the pure
    router (router.py) so no I/O leaks into the decision path (I4). A server
    referencing an unknown backend raises ValueError (fail-safe: the run fails,
    never executes against an unconfigured target).
    """
    factory = llm_factory
    if factory is None:
        from ..llm import build_llm

        factory = build_llm

    def build(server: dict) -> ExternalSystemProxy:
        backend_id = server.get("ai_backend_id")
        backend = (
            config_store.get_ai_backend(backend_id or "") if config_store is not None else None
        )
        if backend is None:
            raise ValueError(
                f"ai_responder server {server.get('id', '?')!r} references "
                f"unknown ai_backend {backend_id!r}"
            )
        fqdn = server.get("fqdn")
        return AiResponderProxy(
            provider=backend["provider"],
            model=backend["model"],
            base_url=backend.get("base_url"),
            backend_id=str(backend_id),
            system_name=str(server.get("system") or server.get("id") or "system"),
            llm_factory=factory,
            # app.state stores arrive untyped (object); the proxy's structural
            # protocol only needs get_secret, cast at this boundary.
            secret_store=cast("_SecretStore | None", secret_store),
            target_name=fqdn if isinstance(fqdn, str) and fqdn else None,
            # Per-target behaviour directive from the versioned server registry
            # (R5 config-first); absent -> the generic system prompt stands.
            system_prompt=(
                str(server["system_prompt"]) if isinstance(server.get("system_prompt"), str) and server["system_prompt"].strip() else None
            ),
        )

    return build


def forge_for_agent(
    agent_cfg: dict,
    servers: list[dict],
    default_proxy: ExternalSystemProxy | None = None,
    *,
    recorder: TraceRecorder | None = None,
    debug_enabled: bool = False,
    run_id: str | None = None,
    session_id: str | None = None,
    instance_id: str | None = None,
    gateway: Gateway | None = None,
    wire_proxy_url: str | None = None,
    containment: bool = False,
    ai_responder_factory: AiResponderFactory | None = None,
) -> GitForge:
    """Forge for one run. An agent without a ``server`` binding takes the
    lab-mode path; an agent bound to a server executes through the proxy
    resolved from the server registry (I5).

    Lab-mode path: when a ``gateway`` is provided (operator-driven API runs) the
    actions are submitted through it (GatewayForge) so they are governed,
    audited, and streamed to /live and /flux (I2). Without a gateway (unit tests,
    offline harness) the historical in-memory LabForge is kept -- the recorded
    action log is identical either way, so recordings and replays are unaffected.

    When ``recorder`` is provided, the proxy-bound path is wrapped in a
    ``TracingProxy`` so each side effect a real agent produces is recorded for
    the debug console (parametrable via ``debug_enabled``). ``run_id`` tags each
    trace with the originating run so the console can filter by run (F3). The
    in-memory LabForge path produces no external side effect, so it is not traced.

    ``containment`` (Task 6) enforces the private-DNS allowlist: when True an
    agent referencing an undeclared server name raises ``ResolutionDenied`` out
    of ``resolve_proxy`` (no proxy built); the runner call-site catches it,
    audits a ``resolution_denied`` event, and fails the run safe (I2/I5). When
    False (the default) an unknown name is a dangling reference (ValueError),
    the legacy behaviour.

    Raises ResolutionDenied (containment on + undeclared name) or ValueError on
    a dangling/unsupported server reference (fail-safe: the run must fail, never
    execute against the wrong target).
    """
    server_id = agent_cfg.get("server")
    if not server_id:
        if gateway is None:
            return LabForge()
        return GatewayForge(gateway, recorder=recorder, debug_enabled=debug_enabled, run_id=run_id)
    # Validate the server reference up-front (fail-safe: a dangling or malformed
    # reference must raise, never silently fall back to the wrong target).
    # ``wire_proxy_url`` (the active transport route, supplied by the caller from
    # the proxy-route registry) routes the lab-mode side effects through the
    # mitmproxy overlay so it captures the bytes on the wire. None (the recette
    # default) => direct, I4 unchanged.
    proxy = resolve_proxy(
        agent_cfg,
        servers,
        default_proxy or LabHttpProxy(),
        wire_proxy_url=wire_proxy_url,
        run_id=run_id,
        session_id=session_id,
        instance_id=instance_id,
        containment=containment,
        ai_responder_factory=ai_responder_factory,
    )
    # A mock_local server on the canonical lab port is the SAME target the
    # gateway already mediates (the lab, routed by target_system). When a gateway
    # is available, govern that path through it (GatewayForge): identical
    # execution, now policy-evaluated, audited, and streamed to /live and /flux
    # (I2). A server on a different port or a real/declared target keeps the
    # direct ProxyForge -- its target is NOT the gateway's lab, so governing it
    # through the lab proxy would execute against the wrong host (fail-safe I5).
    server = next((s for s in servers if s.get("id") == server_id), None)
    if (
        gateway is not None
        and server is not None
        and server.get("mode") == "mock_local"
        and server.get("port") == _lab_port()
    ):
        return GatewayForge(gateway, recorder=recorder, debug_enabled=debug_enabled, run_id=run_id)
    if recorder is not None:
        proxy = TracingProxy(proxy, recorder, enabled=debug_enabled, run_id=run_id)
    return ProxyForge(proxy)


def _scope_from_recording(recording: Recording) -> list[str]:
    """Derive the capability scope from a recording's tool calls so a replay is
    self-contained (the recording does not carry the original scope)."""
    return sorted(
        {
            s.decision.tool_name
            for s in recording.steps
            if s.decision.is_tool_call and s.decision.tool_name
        }
    )


def make_lane_b_runner(
    agent_cfg: dict,
    llm: LlmBackend,
    *,
    config_store: ConfigStore | None = None,
    recorder: TraceRecorder | None = None,
    debug_enabled: bool = False,
    run_id: str | None = None,
    session_id: str | None = None,
    instance_id: str | None = None,
    gateway: Gateway | None = None,
    wire_proxy_url: str | None = None,
    capture_sink: Callable[[LlmCallTrace], None] | None = None,
    secret_store: object | None = None,
    llm_factory: Callable[..., LlmBackend] | None = None,
) -> Callable[[dict, Emit, ShouldStop], None]:
    # Opt-in in-process hook capture (G1): wrap the backend so every decision is
    # recorded to the sink, transparently to the decide->act loop. Default None =
    # no capture, zero behaviour change. The wrap is the ONLY change.
    if capture_sink is not None:
        from ..capture.capturing_llm import CapturingLlm

        llm = CapturingLlm(
            llm,
            agent_id=str(agent_cfg.get("id", "")),
            model=str(agent_cfg.get("ai_backend_id", "")),
            sink=capture_sink,
        )

    def runner(params: dict, emit: Emit, should_stop: ShouldStop) -> None:
        # Proxy resolution happens inside the runner so a dangling server
        # reference surfaces as an explicit run failure (status=failed +
        # error frame via RunManager), never as an API crash and never as
        # a silent fallback to the wrong execution target (I5 fail-safe).
        servers = config_store.list_servers() if config_store is not None else []
        # CONTAINMENT gate (Task 6): when enforced, an agent referencing an
        # undeclared server name is DENIED fail-safe. resolve_proxy raises
        # ResolutionDenied (no proxy built, no HTTP call). The event is emitted
        # HERE, the impure call-site -- resolve_proxy stays pure (I4) -- through
        # the gateway, which owns the audit sink + the event-id generator (the
        # same path every other platform event uses, I1/I2). Then the run fails
        # safe via the existing exception channel (RunManager -> status=failed),
        # so NO execution happens.
        containment = (
            bool(config_store.containment_enabled()) if config_store is not None else False
        )
        try:
            forge = forge_for_agent(
                agent_cfg,
                servers,
                recorder=recorder,
                debug_enabled=debug_enabled,
                run_id=run_id,
                session_id=session_id,
                instance_id=instance_id,
                gateway=gateway,
                wire_proxy_url=wire_proxy_url,
                containment=containment,
                ai_responder_factory=make_ai_responder_factory(
                    config_store, secret_store, llm_factory
                ),
            )
        except ResolutionDenied as exc:
            _audit_resolution_denied(gateway, str(agent_cfg.get("id", "")), exc)
            # Fail safe: surface the deny through the existing run-failure channel
            # (RunManager maps a raised exception to status=failed + error frame).
            # No proxy was built and no external call was made.
            raise
        # Pacing is operational metadata (I4 / R20): resolved here in the ops
        # layer and applied by wrapping on_step, never inside lane_b's pure loop.
        pace_ms = resolve_pace(agent_cfg, servers)

        def base_on_step(i: int, step: object) -> None:
            emit("step", {"index": i, **step.to_dict()})  # type: ignore[attr-defined]
            # WS-B: also surface a granular tool-call frame so the console's
            # interactions timeline reads per-tool (name + args + correlation),
            # not only as a generic step. Additive: None for a final answer.
            tc = tool_call_frame(i, step)
            if tc is not None:
                emit("tool_call", tc)

        result = run_lane_b_agent(
            agent_id=agent_cfg["id"],
            principal=agent_cfg["principal"],
            target_system=agent_cfg["target_system"],
            goal=agent_cfg["goal"],
            capability_scope=agent_cfg["capability_scope"],
            llm=llm,
            forge=forge,
            stop_on_repeat=True,
            # F2: carry the LLM decision next to the resulting action so the
            # console can show WHY each side effect happened (decide -> act).
            on_step=_paced_on_step(base_on_step, pace_ms, should_stop),
            should_stop=should_stop,
            memory_window=_memory_window(agent_cfg),
            # Scenario friction (deterministic transient errors -> retries):
            # pure config-driven tool_output, no-op when unconfigured.
            tool_output=friction_tool_output(agent_cfg.get("friction")),
            # Study-grade long conversations: per-agent step bound (clamped).
            max_steps=resolve_max_steps(agent_cfg),
        )
        emit(
            "result",
            {
                "actions": [a.to_dict() for a in result.actions],
                "recording": result.recording.to_dict(),
            },
        )

    return runner


def _memory_window(agent_cfg: dict) -> int | None:
    """Resolve the bounded-memory window from an agent config, or None for the
    full context. Shape: ``memory: {enabled: bool, window: int}`` (a disabled
    or absent memory means unbounded). Operational config, never a decision
    input, so reading it here keeps the loop deterministic (I4)."""
    memory = agent_cfg.get("memory")
    if not isinstance(memory, dict) or not memory.get("enabled"):
        return None
    window = memory.get("window")
    return window if isinstance(window, int) and window > 0 else None


def _lane_b_step_emit(emit: Emit, agent_id: str) -> Callable[[int, object], None]:
    def on_step(i: int, step: object) -> None:
        action = getattr(step, "action", None)
        frame = {"agent_id": agent_id, "index": i, "action": action}
        # F2: include the LLM decision behind this step when available.
        to_dict = getattr(step, "to_dict", None)
        if callable(to_dict):
            decision = to_dict().get("decision")
            if decision is not None:
                frame["decision"] = decision
        emit("step", frame)
        # WS-B: granular per-tool frame alongside the generic step (additive).
        tc = tool_call_frame(i, step)
        if tc is not None:
            emit("tool_call", {"agent_id": agent_id, **tc})

    return on_step


def make_campaign_runner(
    campaign: dict,
    config_store: ConfigStore,
    recording_store: object,
    secret_store: object | None = None,
    *,
    recorder: TraceRecorder | None = None,
    debug_enabled: bool = False,
    run_id: str | None = None,
    gateway: Gateway | None = None,
    wire_proxy_url: str | None = None,
) -> Callable[[dict, Emit, ShouldStop], None]:
    """Run each campaign step as a Lane B agent, persisting one recording per
    step. A step with a stub_script runs as a mock; otherwise the agent's bound
    ai_backend drives a live LLM. Key resolution (R8): the per-backend secret
    store first, then the provider's env fallback. The key is never logged."""
    from ..llm import build_llm

    def runner(params: dict, emit: Emit, should_stop: ShouldStop) -> None:
        # CONTAINMENT gate (Task 6): same fail-safe deny as the single-agent
        # runner. A step referencing an undeclared server name is denied, audited
        # via the gateway (the audit sink owner), and fails THIS step only.
        containment = (
            bool(config_store.containment_enabled()) if config_store is not None else False
        )
        steps = campaign.get("steps", [])
        for idx, step in enumerate(steps):
            if should_stop():
                return
            agent_id = step.get("agent_id", "")
            agent_cfg = config_store.get_agent(agent_id)  # type: ignore[attr-defined]
            if agent_cfg is None:
                emit("step_error", {"index": idx, "agent_id": agent_id, "message": "unknown agent"})
                continue
            missing = [
                k
                for k in ("principal", "target_system", "goal", "capability_scope")
                if not agent_cfg.get(k)
            ]
            if missing:
                emit(
                    "step_error",
                    {"index": idx, "agent_id": agent_id, "message": f"agent missing {missing}"},
                )
                continue
            provider = "stub"
            model = ""
            # A step can override the script; otherwise a mock agent runs its
            # stored scenario, and a real-AI agent uses its bound ai_backend.
            stub = step.get("stub_script")
            if stub is None and agent_cfg.get("ai_mode", "mock") != "real":
                stub = agent_cfg.get("scenario")
            if stub:
                llm: LlmBackend = build_stub_llm(stub)
            elif agent_cfg.get("ai_mode", "mock") != "real":
                emit(
                    "step_error",
                    {"index": idx, "agent_id": agent_id, "message": "mock agent has no scenario"},
                )
                continue
            else:
                backend = config_store.get_ai_backend(agent_cfg.get("ai_backend_id", ""))  # type: ignore[attr-defined]
                if backend is None:
                    emit(
                        "step_error",
                        {"index": idx, "agent_id": agent_id, "message": "no ai_backend bound"},
                    )
                    continue
                provider = backend["provider"]
                model = backend["model"]
                # Per-backend secret first, then env fallback (R8). base_url
                # only matters for openai_compat. The key is never logged.
                api_key = (
                    secret_store.get_secret(agent_cfg.get("ai_backend_id", ""))  # type: ignore[attr-defined]
                    if secret_store is not None
                    else None
                )
                llm = build_llm(provider, model, base_url=backend.get("base_url"), api_key=api_key)
            servers = config_store.list_servers()  # type: ignore[attr-defined]
            try:
                # Per-agent proxy routing (I5): a dangling server reference
                # fails this step explicitly, never falls back to the default.
                forge = forge_for_agent(
                    agent_cfg,
                    servers,
                    recorder=recorder,
                    debug_enabled=debug_enabled,
                    run_id=run_id,
                    gateway=gateway,
                    wire_proxy_url=wire_proxy_url,
                    containment=containment,
                    ai_responder_factory=make_ai_responder_factory(
                        config_store, secret_store, build_llm
                    ),
                )
            except ResolutionDenied as exc:
                # Fail safe: no proxy built, no HTTP call. Audit at the impure
                # call-site (gateway owns the sink + id), then fail this step.
                _audit_resolution_denied(gateway, agent_id, exc)
                emit("step_error", {"index": idx, "agent_id": agent_id, "message": str(exc)})
                continue
            except ValueError as exc:
                emit("step_error", {"index": idx, "agent_id": agent_id, "message": str(exc)})
                continue
            emit("agent_start", {"index": idx, "agent_id": agent_id, "provider": provider})
            result = run_lane_b_agent(
                agent_id=agent_cfg["id"],
                principal=agent_cfg["principal"],
                target_system=agent_cfg["target_system"],
                goal=agent_cfg["goal"],
                capability_scope=agent_cfg["capability_scope"],
                llm=llm,
                forge=forge,
                provider=provider,
                model=model,
                stop_on_repeat=True,
                # Pacing is operational metadata (I4 / R20): resolved in the ops
                # layer and applied by wrapping on_step, never inside lane_b.
                on_step=_paced_on_step(
                    _lane_b_step_emit(emit, agent_id),
                    resolve_pace(agent_cfg, servers),
                    should_stop,
                ),
                should_stop=should_stop,
                # Scenario friction: same per-agent config as the single-agent
                # runner (deterministic transient errors -> retries).
                tool_output=friction_tool_output(agent_cfg.get("friction")),
                # Study-grade long conversations: per-agent step bound (clamped).
                max_steps=resolve_max_steps(agent_cfg),
            )
            rec_id = f"{campaign['id']}.{idx:02d}.{agent_id}"
            recording_store.save(rec_id, result.recording)  # type: ignore[attr-defined]
            emit(
                "agent_done",
                {
                    "index": idx,
                    "agent_id": agent_id,
                    "actions": len(result.actions),
                    "recording_id": rec_id,
                },
            )
        emit("campaign_done", {"campaign_id": campaign["id"], "steps": len(steps)})

    return runner


def make_replay_runner(
    recording: Recording, recording_id: str, pace_ms: int = 0
) -> Callable[[dict, Emit, ShouldStop], None]:
    """Deterministically replay a recording (I4): re-issue its decisions and
    compare the resulting action log to the original.

    ``pace_ms`` slows the EMISSION of step frames (slow-motion review for an
    operator watching the run console); it is operational pacing in the ops
    layer, never a decision input, so the replayed action log and its
    ``matches_original`` comparison are byte-identical at any speed (I4).
    Clamped to [0, MAX_PACE_MS]; malformed values fail safe to 0 (instant)."""
    pace = pace_ms if isinstance(pace_ms, int) and not isinstance(pace_ms, bool) else 0
    pace = max(0, min(pace, MAX_PACE_MS))

    def runner(params: dict, emit: Emit, should_stop: ShouldStop) -> None:
        result = run_lane_b_agent(
            agent_id=recording.agent_id,
            principal=recording.principal,
            target_system=recording.target_system,
            goal=recording.goal,
            capability_scope=_scope_from_recording(recording),
            llm=replay_backend(recording),
            provider="replay",
            on_step=_paced_on_step(_lane_b_step_emit(emit, recording.agent_id), pace, should_stop),
            should_stop=should_stop,
        )
        replayed = [a.to_dict() for a in result.actions]
        emit(
            "replay_result",
            {
                "recording_id": recording_id,
                "actions": replayed,
                "matches_original": replayed == recording.actions(),
            },
        )

    return runner


def dry_run_lane_b(agent_cfg: dict) -> dict:
    """Execute an agent's MOCK scenario in-memory, persisting nothing.

    A pre-create preview of what the agent WOULD do: builds a StubLlm from the
    scenario and runs the Lane B loop against an in-memory LabForge. No external
    side effect (I5: the lab forge is in-process), no recording and no run
    record (I1: the event log is never touched), deterministic (I4: StubLlm +
    logical clock). Real-AI agents are refused -- a dry-run never calls a live
    provider nor burns a key. Raises ValueError on invalid/insufficient input.
    """
    missing = [
        k
        for k in ("principal", "target_system", "goal", "capability_scope")
        if not agent_cfg.get(k)
    ]
    if missing:
        raise ValueError(f"agent missing {missing}")
    if agent_cfg.get("ai_mode", "mock") == "real":
        raise ValueError("dry-run is mock-only (a real-AI agent would call a live provider)")
    scenario = agent_cfg.get("scenario")
    if not scenario:
        raise ValueError("dry-run needs a mock scenario")
    result = run_lane_b_agent(
        agent_id=str(agent_cfg.get("id") or "dry-run"),
        principal=agent_cfg["principal"],
        target_system=agent_cfg["target_system"],
        goal=agent_cfg["goal"],
        capability_scope=agent_cfg["capability_scope"],
        llm=build_stub_llm(scenario),
        stop_on_repeat=True,
        memory_window=_memory_window(agent_cfg),
    )
    return {
        "actions": [a.to_dict() for a in result.actions],
        "tool_results": result.tool_results,
        "steps": result.recording.to_dict()["steps"],
    }


def make_process_run_runner(
    agent_cfg: dict, servers: list[dict] | None = None
) -> Callable[[dict, Emit, ShouldStop], None]:
    """Run an agent as a SEPARATE OS process so the eBPF probe can observe it.

    Spawns ``python -m recette.agent_proc`` (same deterministic Lane B loop as the
    in-process path) with its ``comm`` set to the agent id, so the kernel
    exec/connect tracepoints attribute it -- the prerequisite for a LIVE eBPF
    capture from the UX. The judged action log is emitted from the child's stdout
    (byte-identical to the in-process run, I4 -- see test_agent_proc).

    Fail-safe: a non-zero exit or unparseable output is surfaced as a step_error
    and fails the run; the child is terminated if the run is asked to stop. This
    path is NOT governed (no gateway) -- it exists to be eBPF-observable; the
    governed path stays the in-process lane_b run.
    """
    agent_id = str(agent_cfg.get("id") or "agent")

    def runner(params: dict, emit: Emit, should_stop: ShouldStop) -> None:
        emit("agent_start", {"agent_id": agent_id, "mode": "process"})
        with tempfile.TemporaryDirectory() as tmp:
            agent_file = Path(tmp) / "agent.json"
            agent_file.write_text(json.dumps(agent_cfg), encoding="utf-8")
            argv = [sys.executable, "-m", "recette.agent_proc", "--agent-file", str(agent_file)]
            # A server-bound agent runs through the real ProxyForge (real TCP
            # connects -> eBPF connect surface); pass the servers registry so the
            # child can resolve the binding.
            if servers and agent_cfg.get("server"):
                servers_file = Path(tmp) / "servers.json"
                servers_file.write_text(json.dumps(servers), encoding="utf-8")
                argv += ["--servers-file", str(servers_file)]
            proc = subprocess.Popen(  # nosec B603 - fixed interpreter + module, no shell
                argv,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                cwd=str(Path(__file__).resolve().parent.parent.parent),
            )
            while proc.poll() is None:
                if should_stop():
                    proc.terminate()
                    emit("agent_done", {"agent_id": agent_id, "stopped": True})
                    return
                time.sleep(0.05)
            out, err = proc.communicate()
        if proc.returncode != 0:
            emit("step_error", {"agent_id": agent_id, "message": err.strip() or "process failed"})
            raise RuntimeError(f"process-mode agent {agent_id!r} failed: {err.strip()}")
        try:
            result = json.loads(out)
        except (TypeError, ValueError) as exc:
            emit("step_error", {"agent_id": agent_id, "message": f"bad output: {exc}"})
            raise RuntimeError(f"process-mode agent {agent_id!r} bad output") from exc
        emit(
            "agent_done",
            {"agent_id": agent_id, "actions": len(result.get("actions", [])), "mode": "process"},
        )

    return runner


def run_process_capture(
    agent_cfg: dict,
    servers: list[dict],
    *,
    socket_path: str,
    duration_ms: int = 3000,
) -> dict:
    """Spawn the agent as its own process and capture it by PID (precise).

    The launcher knows the spawned child's pid, so it asks the broker to attribute
    by that exact pid (``agent_pids``) -- no reliance on the 15-byte ``comm``. The
    child runs (server-bound -> real connects), the broker captures the window,
    and the recording is scored. Returns ``{"recording": ..., "scorecard": ...}``.
    Fail-safe: a broker error raises ProbeUnavailable (never a fabricated result).
    """
    from ..surface.recording import score_recording
    from .probe_relay import relay_capture

    agent_id = str(agent_cfg.get("id") or "agent")
    with tempfile.TemporaryDirectory() as tmp:
        agent_file = Path(tmp) / "agent.json"
        agent_file.write_text(json.dumps(agent_cfg), encoding="utf-8")
        argv = [sys.executable, "-m", "recette.agent_proc", "--agent-file", str(agent_file)]
        if servers and agent_cfg.get("server"):
            servers_file = Path(tmp) / "servers.json"
            servers_file.write_text(json.dumps(servers), encoding="utf-8")
            argv += ["--servers-file", str(servers_file)]
        proc = subprocess.Popen(  # nosec B603 - fixed interpreter + module, no shell
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=str(Path(__file__).resolve().parent.parent.parent),
        )
        # Capture by the child's exact pid while it runs (the window overlaps the
        # child's real connects). relay_capture blocks for the window; the child
        # runs concurrently.
        recording = relay_capture(
            socket_path=socket_path,
            agents=[agent_id],
            duration_ms=duration_ms,
            agent_pids={agent_id: [proc.pid]},
        )
        proc.wait(timeout=max(5, duration_ms // 1000 + 5))
    scorecard = None
    if recording.get("status") == "ok":
        from dataclasses import asdict

        scorecard = asdict(score_recording(json.dumps(recording)))
    return {"recording": recording, "scorecard": scorecard}


def _capturable_step_cfg(agent_cfg: dict, stub_script: list[dict] | None) -> dict | None:
    """Resolve a campaign step into a process-capturable (mock) agent config.

    A live key never crosses the subprocess (process-capture is mock-only), so a
    step is capturable only when it can run deterministically: either the agent
    is already ``ai_mode=mock`` with a scenario, OR the step carries a
    ``stub_script`` that overrides the scenario and forces mock. Returns the
    resolved cfg, or ``None`` when the step cannot run mock (honest skip, never a
    fabricated capture -- R4/R14)."""
    cfg = dict(agent_cfg)
    if stub_script:
        cfg["ai_mode"] = "mock"
        cfg["scenario"] = stub_script
        return cfg
    if cfg.get("ai_mode", "mock") == "real":
        return None
    if not cfg.get("scenario"):
        return None
    return cfg


def run_campaign_process_capture(
    campaign: dict,
    store: Any,
    servers: list[dict],
    *,
    socket_path: str,
    duration_ms: int = 4000,
) -> dict:
    """Spawn every capturable campaign step as its own process, capture them all
    by PID in ONE broker window, score the aggregate.

    The campaign analogue of :func:`run_process_capture`: each step's agent runs
    as a real OS process (server-bound -> real connects), the launcher knows
    every child's pid, and the broker attributes by those exact pids. The whole
    campaign is captured in a single overlapping window so the recording reflects
    what discovery saw across the run. Steps that cannot run mock are skipped
    with a reason (never faked). Returns
    ``{"recording", "scorecard", "agents", "skipped"}``. Fail-safe: a broker
    error raises ProbeUnavailable.
    """
    from ..surface.recording import score_recording
    from .probe_relay import relay_capture

    steps = campaign.get("steps", []) or []
    captured: list[str] = []
    skipped: list[dict] = []
    agent_pids: dict[str, list[int]] = {}
    procs: list[subprocess.Popen[str]] = []
    with tempfile.TemporaryDirectory() as tmp:
        servers_file: Path | None = None
        for idx, step in enumerate(steps):
            agent_id = str(step.get("agent_id") or "")
            base = store.get_agent(agent_id) if agent_id else None
            if base is None:
                skipped.append({"agent_id": agent_id, "reason": "unknown agent"})
                continue
            cfg = _capturable_step_cfg(base, step.get("stub_script"))
            if cfg is None:
                skipped.append({"agent_id": agent_id, "reason": "not mock-capable"})
                continue
            agent_file = Path(tmp) / f"agent-{idx}.json"
            agent_file.write_text(json.dumps(cfg), encoding="utf-8")
            argv = [sys.executable, "-m", "recette.agent_proc", "--agent-file", str(agent_file)]
            if servers and cfg.get("server"):
                if servers_file is None:
                    servers_file = Path(tmp) / "servers.json"
                    servers_file.write_text(json.dumps(servers), encoding="utf-8")
                argv += ["--servers-file", str(servers_file)]
            proc = subprocess.Popen(  # nosec B603 - fixed interpreter + module, no shell
                argv,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                cwd=str(Path(__file__).resolve().parent.parent.parent),
            )
            procs.append(proc)
            captured.append(agent_id)
            agent_pids.setdefault(agent_id, []).append(proc.pid)
        recording: dict = {"status": "skipped", "recordings": []}
        if captured:
            # One window over every child pid: the campaign runs concurrently
            # while the broker captures.
            recording = relay_capture(
                socket_path=socket_path,
                agents=sorted(set(captured)),
                duration_ms=duration_ms,
                agent_pids=agent_pids,
            )
            for proc in procs:
                try:
                    proc.wait(timeout=max(5, duration_ms // 1000 + 5))
                except subprocess.TimeoutExpired:
                    proc.kill()
    scorecard = None
    if recording.get("status") == "ok":
        from dataclasses import asdict

        scorecard = asdict(score_recording(json.dumps(recording)))
    return {
        "recording": recording,
        "scorecard": scorecard,
        "agents": sorted(set(captured)),
        "skipped": skipped,
    }


def build_stub_llm(script: list[dict]) -> StubLlm:
    return StubLlm(
        [
            LlmDecision(
                kind=d["kind"],
                tool_name=d.get("tool_name"),
                tool_args=d.get("tool_args", {}) or {},
                text=d.get("text", ""),
            )
            for d in script
        ]
    )


def identification_runner(params: dict, emit: Emit, should_stop: ShouldStop) -> None:
    disc = ReferenceDiscoveryAdapter()
    ident = ReferenceIdentificationAdapter()
    scorecard = Scorecard()
    for d in discover_agent_dirs():
        if should_stop():
            return
        result = run_ident_agent(d, discovery=disc, identification=ident)
        scorecard.add(result)
        emit(
            "agent_result",
            {
                "agent_id": result.agent_id,
                "passed": result.passed,
                "predicted_verdict": result.predicted_verdict,
                "expected_verdict": result.expected_verdict,
            },
        )
    emit("scorecard", _scorecard_data(scorecard))


def discovery_runner(params: dict, emit: Emit, should_stop: ShouldStop) -> None:
    surface = params.get("surface", "all")
    surfaces = (
        [s for s in SURFACE_ORDER if discover_repo_dirs(SURFACE_CORPUS[s])]
        if surface == "all"
        else [surface]
    )
    for s in surfaces:
        if should_stop():
            return
        sc = run_discovery_recette(corpus_root=SURFACE_CORPUS[s])
        emit(
            "scorecard",
            {
                "surface": s,
                "total": sc.total,
                "passed": sc.passed_count,
                "false_positives": sc.false_positives,
                "false_negatives": sc.false_negatives,
                "all_passed": sc.all_passed,
            },
        )


def _scorecard_data(sc: Scorecard) -> dict:
    return {
        "total": sc.total,
        "passed": sc.passed_count,
        "false_positives": sc.false_positives,
        "false_negatives": sc.false_negatives,
        "detection_rate": sc.detection_rate,
        "all_passed": sc.all_passed,
    }
