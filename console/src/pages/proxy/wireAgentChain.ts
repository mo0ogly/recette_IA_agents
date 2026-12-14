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
