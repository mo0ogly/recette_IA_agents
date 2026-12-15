/**
 * wireTopology — the live network map over the captured agent flows.
 *
 * The page /graph shows a STATIC orchestration subject; this is the LIVE
 * counterpart over the wire buffer: nodes = the agents (tracking identity),
 * the target servers and the LLM brains actually seen; edges = the real
 * flows, weighted by volume, red-flagged on failures, with the inter-agent
 * handoff chain overlaid (an agent->agent edge is a handoff, not a request).
 * Clicking an edge narrows the parent panel to that pair (host + instance
 * clauses — both already supported by the display filter).
 *
 * Pure and deterministic (I4): a function of the flows only, stable ordering,
 * no clock, no I/O. Display-only: never a judge/replay input.
 */

import type { WireFlow } from "../../types/platform";
import { decodeHandoff } from "./wireHandoff";
import { decodeLlmFlow } from "./wireLlmDecode";
import { instanceId } from "./wireLayers";

export type TopologyNodeKind = "agent" | "server" | "llm";

export interface TopologyNode {
  id: string;
  kind: TopologyNodeKind;
  flows: number;
  fails: number;
}

export interface TopologyEdge {
  from: string;
  to: string;
  /** Directional pair key (from -> to), for the parent's filter deep-link. */
  flows: number;
  fails: number;
  /** True when the edge is an inter-agent handoff chain (L9), not a request. */
  handoff: boolean;
  /** True when the edge is an LLM reasoning round-trip (L8). */
  think: boolean;
  /** The instance id of the "from" side, when known (filter deep-link). */
  instanceId: string | null;
  /** Host of the "to" side, when a server (filter deep-link). */
  host: string | null;
}

export interface Topology {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

/** Build the live topology over the given flows. Nodes ordered agents-first,
 *  then servers, then brains (the sequence reading order); edges by volume. */
export function buildTopology(flows: WireFlow[]): Topology {
  const nodes = new Map<string, { kind: TopologyNodeKind; flows: number; fails: number }>();
  const edges = new Map<
    string,
    {
      from: string;
      to: string;
      flows: number;
      fails: number;
      handoff: boolean;
      think: boolean;
      instanceId: string | null;
      host: string | null;
    }
  >();

  const touchNode = (id: string, kind: TopologyNodeKind, fail: boolean): void => {
    const cur = nodes.get(id);
    if (cur === undefined) nodes.set(id, { kind, flows: 1, fails: fail ? 1 : 0 });
    else {
      cur.flows += 1;
      if (fail) cur.fails += 1;
    }
  };

  const touchEdge = (
    from: string,
    to: string,
    fail: boolean,
    flags: { handoff?: boolean; think?: boolean; instanceId: string | null; host: string | null },
  ): void => {
    const key = `${from}\u0000${to}`;
    const cur = edges.get(key);
    if (cur === undefined) {
      edges.set(key, {
        from,
        to,
        flows: 1,
        fails: fail ? 1 : 0,
        handoff: flags.handoff ?? false,
        think: flags.think ?? false,
        instanceId: flags.instanceId,
        host: flags.host,
      });
    } else {
      cur.flows += 1;
      if (fail) cur.fails += 1;
    }
  };

  for (const flow of flows) {
    const who = instanceId(flow) ?? "agent";
    const fail = !flow.ok;
    const handoff = decodeHandoff(flow);
    if (handoff !== null) {
      const from = handoff.fromAgent ?? who;
      const to = handoff.toAgent ?? "?";
      const toKind: TopologyNodeKind = handoff.kind === "handoff" ? "agent" : "server";
      touchNode(from, "agent", false);
      touchNode(to, toKind, fail);
      touchEdge(from, to, fail, {
        handoff: handoff.kind === "handoff",
        instanceId: from,
        host: handoff.kind === "tool_invoke" ? flow.host : null,
      });
      continue;
    }
    const llm = decodeLlmFlow(flow);
    if (llm !== null) {
      const brain = `llm-${llm.provider}`;
      touchNode(who, "agent", false);
      touchNode(brain, "llm", fail);
      touchEdge(who, brain, fail, { think: true, instanceId: who, host: flow.host });
      continue;
    }
    touchNode(who, "agent", false);
    touchNode(flow.host, "server", fail);
    touchEdge(who, flow.host, fail, { instanceId: who, host: flow.host });
  }

  const kindOrder: Record<TopologyNodeKind, number> = { agent: 0, server: 1, llm: 2 };
  return {
    nodes: [...nodes.entries()]
      .map(([id, v]) => ({ id, kind: v.kind, flows: v.flows, fails: v.fails }))
      .sort(
        (a, b) =>
          kindOrder[a.kind] - kindOrder[b.kind] ||
          b.flows - a.flows ||
          a.id.localeCompare(b.id),
      ),
    edges: [...edges.values()].sort(
      (a, b) => b.flows - a.flows || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    ),
  };
}
