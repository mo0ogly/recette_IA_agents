/**
 * wireStats — conversation statistics over captured agent flows (defensive).
 *
 * The Wireshark "Statistics" menu equivalent for agent traffic: protocol
 * hierarchy (which dissected layers are present), endpoint hierarchy (top hosts),
 * and a token/cost accounting rolled up per autonomous instance. Pure aggregation
 * over already-captured flows — no I/O, no generation, no attack logic; it only
 * COUNTS and SUMS what crossed the wire. Deterministic (I4): sorted outputs, no
 * clock, no randomness.
 */

import type { WireFlow } from "../../types/platform";
import { instanceId, readLayers } from "./wireLayers";
import { decodeHandoff } from "./wireHandoff";
import { decodeLlmFlow } from "./wireLlmDecode";

/** Share of flows that carry a given dissected layer. */
export interface ProtocolStat {
  layer: string;
  flows: number;
  share: number; // 0..1
}

/** Per-host footprint. */
export interface EndpointStat {
  host: string;
  flows: number;
  fails: number;
}

/** Token accounting rolled up under one instance (or "-" when unattributed). */
export interface TokenStat {
  instance: string;
  model: string | null;
  flows: number;
  input: number;
  output: number;
}

/** LLM wire-protocol footprint: which provider dialect crossed the wire, how
 *  often, and how many of those calls failed — the "protocol hierarchy" of the
 *  agents' model traffic (openai-shape aggregators roll up under `openai`). */
export interface LlmProviderStat {
  provider: string;
  flows: number;
  fails: number;
  models: string[];
}

/** Inter-agent footprint: handoffs vs MCP tool invokes, accepted vs refused. */
export interface HandoffStat {
  handoffs: number;
  invokes: number;
  refused: number;
  agents: string[];
}

export interface WireStats {
  totalFlows: number;
  fails: number;
  protocols: ProtocolStat[];
  endpoints: EndpointStat[];
  tokensByInstance: TokenStat[];
  tokensTotal: { input: number; output: number };
  llmProviders: LlmProviderStat[];
  handoffs: HandoffStat | null;
}

const _EMPTY: WireStats = {
  totalFlows: 0,
  fails: 0,
  protocols: [],
  endpoints: [],
  tokensByInstance: [],
  tokensTotal: { input: 0, output: 0 },
  llmProviders: [],
  handoffs: null,
};

function _protocols(flows: WireFlow[]): ProtocolStat[] {
  const total = flows.length;
  const counts: Record<string, number> = { l3l4: 0, tls: 0, http: 0, timing: 0, l8: 0 };
  for (const flow of flows) {
    const l = readLayers(flow);
    if (l?.l3l4) counts.l3l4 += 1;
    if (l?.tls) counts.tls += 1;
    if (l?.http) counts.http += 1;
    if (l?.timing) counts.timing += 1;
    if (decodeLlmFlow(flow) !== null) counts.l8 += 1;
  }
  // Fixed layer order (network stack, bottom-up) -> deterministic.
  return ["l3l4", "tls", "http", "l8", "timing"].map((layer) => ({
    layer,
    flows: counts[layer],
    share: total > 0 ? counts[layer] / total : 0,
  }));
}

function _endpoints(flows: WireFlow[]): EndpointStat[] {
  const by = new Map<string, EndpointStat>();
  for (const flow of flows) {
    const host = flow.host || "(unknown)";
    const cur = by.get(host);
    if (cur === undefined) {
      by.set(host, { host, flows: 1, fails: flow.ok ? 0 : 1 });
    } else {
      cur.flows += 1;
      if (!flow.ok) cur.fails += 1;
    }
  }
  // Most-active host first; ties broken by host name for stable order.
  return [...by.values()].sort((a, b) => b.flows - a.flows || a.host.localeCompare(b.host));
}

function _tokens(flows: WireFlow[]): { rows: TokenStat[]; total: { input: number; output: number } } {
  const by = new Map<string, TokenStat>();
  let ti = 0;
  let to = 0;
  for (const flow of flows) {
    const l8 = decodeLlmFlow(flow);
    if (l8 === null) continue;
    const inTok = l8.usage?.input ?? 0;
    const outTok = l8.usage?.output ?? 0;
    ti += inTok;
    to += outTok;
    const key = instanceId(flow) ?? "-";
    const cur = by.get(key);
    if (cur === undefined) {
      by.set(key, { instance: key, model: l8.model, flows: 1, input: inTok, output: outTok });
    } else {
      cur.flows += 1;
      cur.input += inTok;
      cur.output += outTok;
      if (cur.model === null) cur.model = l8.model;
    }
  }
  const rows = [...by.values()].sort(
    (a, b) => b.input + b.output - (a.input + a.output) || a.instance.localeCompare(b.instance),
  );
  return { rows, total: { input: ti, output: to } };
}

/** Provider-dialect hierarchy over the LLM calls (l8 present). The dissecteur
 *  normalises every OpenAI-compatible aggregator to "openai", so the hierarchy
 *  reads by WIRE SHAPE first; the per-provider models make the vendors legible. */
function _llmProviders(flows: WireFlow[]): LlmProviderStat[] {
  const by = new Map<string, { flows: number; fails: number; models: Set<string> }>();
  for (const flow of flows) {
    const l8 = decodeLlmFlow(flow);
    if (l8 === null) continue;
    const cur = by.get(l8.provider) ?? { flows: 0, fails: 0, models: new Set<string>() };
    cur.flows += 1;
    if (!flow.ok) cur.fails += 1;
    if (l8.model !== null) cur.models.add(l8.model);
    by.set(l8.provider, cur);
  }
  return [...by.entries()]
    .map(([provider, v]) => ({
      provider,
      flows: v.flows,
      fails: v.fails,
      models: [...v.models].sort(),
    }))
    .sort((a, b) => b.flows - a.flows || a.provider.localeCompare(b.provider));
}

/** Inter-agent footprint (null when the capture carries no inter-agent flow). */
function _handoffs(flows: WireFlow[]): HandoffStat | null {
  const stat: HandoffStat = { handoffs: 0, invokes: 0, refused: 0, agents: [] };
  for (const flow of flows) {
    const h = decodeHandoff(flow);
    if (h === null) continue;
    if (h.kind === "handoff") stat.handoffs += 1;
    else stat.invokes += 1;
    if (!h.accepted) stat.refused += 1;
    for (const who of [h.fromAgent, h.toAgent]) {
      if (who !== null && !stat.agents.includes(who)) stat.agents.push(who);
    }
  }
  return stat.handoffs + stat.invokes > 0 ? { ...stat, agents: stat.agents.sort() } : null;
}

/** Aggregate statistics over the given flows (pure, deterministic). */
export function computeWireStats(flows: WireFlow[]): WireStats {
  if (flows.length === 0) return _EMPTY;
  const { rows, total } = _tokens(flows);
  return {
    totalFlows: flows.length,
    fails: flows.reduce((n, f) => (f.ok ? n : n + 1), 0),
    protocols: _protocols(flows),
    endpoints: _endpoints(flows),
    tokensByInstance: rows,
    tokensTotal: total,
    llmProviders: _llmProviders(flows),
    handoffs: _handoffs(flows),
  };
}
