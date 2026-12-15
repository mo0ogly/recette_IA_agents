/**
 * wireAgentChain -- the inter-agent follow-stream ("Follow agent chain").
 *
 * Wireshark's "Follow TCP Stream" generalized to multi-agent: given a capture,
 * reconstruct the CHAIN of inter-agent transfers (A hands off to B, B to C...)
 * from the L9 dissected flows (wireHandoff.ts), each hop carrying the tool
 * invocations and token cost the receiving agent performed before handing off
 * again. The result is the conversation the TEAM had, not one agent's view —
 * what an auditor reads to follow one request across every agent it touched.
 *
 * Pure and deterministic (I4): a function of the flows only, stable ordering by
 * capture order; no clock, no I/O. Display-only: never a judge/replay input.
 * A handoff whose emitting agent is unknown anchors on the wire instance id
 * (the tracking identity), so an un-instrumented chain still reads.
 */

import type { WireFlow } from "../../types/platform";
import { decodeHandoff, type HandoffExchange } from "./wireHandoff";

/** One hop in the chain: who transferred, to whom, and what happened between
 *  the arrival and the next transfer (tools invoked, tokens, HTTP failures). */
export interface ChainHop {
  /** Capture order of the transfer flow (stable key + deep-link anchor). */
  seq: number;
  /** The agent that emitted the handoff/invoke (unknown -> the instance id). */
  from: string;
  /** The agent (handoff) or tool (invoke) targeted. */
  to: string;
  kind: HandoffExchange["kind"];
  accepted: boolean;
  correlationId: string | null;
  /** Tool invocations performed BY this hop before the next transfer. */
  tools: string[];
  /** Sum of the MCP output tokens this hop reports (null when none). */
  outputTokens: number | null;
  /** The actor (agent or instance) that performed this hop's follow-up work. */
  actor: string;
}

/** Reconstruct the ordered inter-agent chain from a capture. Hops appear in
 *  capture order; each hop absorbs the tool invokes recorded after it and
 *  before the next handoff (the work the receiving agent did in between). */
export function buildAgentChain(flows: WireFlow[]): ChainHop[] {
  const hops: ChainHop[] = [];
  for (const flow of flows) {
    const h = decodeHandoff(flow);
    if (h === null) continue;
    if (h.kind === "handoff") {
      hops.push({
        seq: flow.seq,
        from: h.fromAgent ?? "?",
        to: h.toAgent ?? "?",
        kind: h.kind,
        accepted: h.accepted,
        correlationId: h.correlationId,
        tools: [],
        outputTokens: null,
        // The receiving agent is the actor of the work that follows the hop.
        actor: h.toAgent ?? "?",
      });
    } else {
      // A tool invoke: attach to the LAST handoff's receiving agent (the work
      // the current holder of the request performed). With no prior handoff the
      // invoke stands alone (the entry agent's own tool call).
      const last = hops[hops.length - 1];
      const actor = h.fromAgent ?? "?";
      if (last !== undefined && last.accepted) {
        if (h.toAgent !== null) last.tools.push(h.toAgent);
        if (h.outputTokens !== null) {
          last.outputTokens = (last.outputTokens ?? 0) + h.outputTokens;
        }
      } else {
        hops.push({
          seq: flow.seq,
          from: actor,
          to: h.toAgent ?? "?",
          kind: h.kind,
          accepted: h.accepted,
          correlationId: h.correlationId,
          tools: [],
          outputTokens: h.outputTokens,
          actor,
        });
      }
    }
  }
  return hops;
}

/** Distinct agents the chain touched, in first-appearance order — the roster an
 *  auditor checks against the declared team (the L9 unscoped_handoff signal is
 *  the per-hop verdict; this is the whole-chain view). */
export function chainAgents(hops: ChainHop[]): string[] {
  const seen: string[] = [];
  for (const hop of hops) {
    for (const who of [hop.from, hop.to]) {
      if (who !== "?" && !seen.includes(who)) seen.push(who);
    }
  }
  return seen;
}

/** True when the chain contains at least one REFUSED hop — the transfer chain
 *  broke somewhere (a one-line verdict for the panel header). */
export function chainHasRefusal(hops: ChainHop[]): boolean {
  return hops.some((h) => !h.accepted);
}

/** A fleet-level hop: a chain hop PLUS the sessions it spans. Cross-session
 *  correlation reads the WHO even when each agent runs in its own session
 *  (two real agents never share a session id; the per-session chain of
 *  buildAgentChain then stops at the first transfer). */
export interface FleetHop extends ChainHop {
  /** Session the transfer was sent from (null when untracked). */
  sessionFrom: string | null;
  /** Sessions the receiving agent worked in after the hop (deduped, ordered). */
  sessionsTo: string[];
}

/** Reconstruct the inter-agent chain ACROSS sessions from the whole (filtered)
 *  capture. Ordering stays capture order; each handoff absorbs the tool invokes
 *  of the RECEIVING AGENT (by identity, not by session adjacency) up to the
 *  next transfer FROM that agent. Pure (I4): a function of the flows only.
 *
 * Why both builders exist: inside ONE session, adjacency IS the follow-stream
 * (buildAgentChain); across the fleet, identity is the thread — a hop's work
 * is whatever the target agent did next, wherever its session lives. */
export function buildFleetChain(flows: WireFlow[], sessionIdOf: (f: WireFlow) => string | null): FleetHop[] {
  const handoffs = flows
    .map((flow) => ({ flow, h: decodeHandoff(flow) }))
    .filter((x): x is { flow: WireFlow; h: HandoffExchange } => x.h !== null);

  const hops: FleetHop[] = [];
  for (const { flow, h } of handoffs) {
    if (h.kind !== "handoff") continue;
    hops.push({
      seq: flow.seq,
      from: h.fromAgent ?? "?",
      to: h.toAgent ?? "?",
      kind: h.kind,
      accepted: h.accepted,
      correlationId: h.correlationId,
      tools: [],
      outputTokens: null,
      actor: h.toAgent ?? "?",
      sessionFrom: sessionIdOf(flow),
      sessionsTo: [],
    });
  }

  // Attribute each invoke to the LAST handoff whose target is the invoker
  // (identity thread), regardless of sessions; unattributed invokes stand
  // alone (the entry agent's own tool call), like the per-session builder.
  for (const { flow, h } of handoffs) {
    if (h.kind !== "tool_invoke") continue;
    const who = h.fromAgent;
    const target = [...hops].reverse().find((hop) => hop.accepted && hop.to === who);
    if (target !== undefined) {
      if (h.toAgent !== null) target.tools.push(h.toAgent);
      if (h.outputTokens !== null) {
        target.outputTokens = (target.outputTokens ?? 0) + h.outputTokens;
      }
      const sid = sessionIdOf(flow);
      if (sid !== null && !target.sessionsTo.includes(sid)) target.sessionsTo.push(sid);
    } else {
      const actor = who ?? "?";
      hops.push({
        seq: flow.seq,
        from: actor,
        to: h.toAgent ?? "?",
        kind: h.kind,
        accepted: h.accepted,
        correlationId: h.correlationId,
        tools: [],
        outputTokens: h.outputTokens,
        actor,
        sessionFrom: sessionIdOf(flow),
        sessionsTo: [],
      });
    }
  }
  return hops;
}
