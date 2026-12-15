/**
 * wireSequence — the sequence-diagram model over captured agent flows.
 *
 * The "who talks to whom, in what order" reading of a capture: the Wireshark
 * Flow Graph / sequence view. Given the (already filtered) wire flows, extract
 * the PARTICIPANTS and the ordered MESSAGE list:
 *
 *   - participants: the agents (tracking instance_id, or the dissected L9
 *     from_agent), the target servers (host:port), and the LLM providers the
 *     agents reasoned through (the L8 dialect, named "llm:openai" etc.).
 *   - messages: one per flow, ordered by seq. A flow to an LLM API becomes a
 *     "think" exchange (agent -> llm, then the answer rides the same flow's
 *     response — a round-trip, shown as one arrow pair); an inter-agent
 *     handoff/invoke (L9) becomes an agent->agent arrow; everything else is a
 *     plain request -> response pair to the target server.
 *
 * Pure and deterministic (I4): a function of the flows only — stable ordering,
 * no clock, no I/O. Display-only: the model feeds the SVG view and deep-links
 * (onPick(seq)); it is never a judge/decision/replay input. Fail-safe: a flow
 * whose dissection fails still yields a legible arrow (its host), never null.
 */

import type { WireFlow } from "../../types/platform";
import { decodeHandoff } from "./wireHandoff";
import { decodeLlmFlow } from "./wireLlmDecode";
import { instanceId } from "./wireLayers";

/** Visual class of a sequence message (drives arrow style + color tokens). */
export type SequenceMsgKind =
  | "think" // agent <-> LLM provider (the reasoning round-trip)
  | "request" // agent -> server (the effect)
  | "handoff" // agent -> agent (responsibility moves)
  | "tool_invoke"; // agent -> MCP tool surface

/** One arrow (or arrow pair) in the diagram. `from`/`to` are participant ids. */
export interface SequenceMsg {
  /** Anchor: the flow this message came from (selection deep-link). */
  seq: number;
  from: string;
  to: string;
  kind: SequenceMsgKind;
  /** HTTP status of the flow (both halves of the round-trip share it). */
  status: number;
  ok: boolean;
  /** Short label under the arrow: path (request), tool (invoke), model (think). */
  label: string;
  /** LLM token usage when the flow decodes as an LLM call; else null. */
  tokens: { input: number | null; output: number | null } | null;
  /** LLM tool names the model decided to call (think messages only). */
  toolCalls: string[];
  /** Round-trip latency in ms when the flow carries it (view-only, I4). */
  durationMs: number | null;
}

/** One lifeline of the diagram. `kind` drives the column color/label. */
export interface SequenceParticipant {
  id: string;
  kind: "agent" | "server" | "llm";
  /** Count of messages touching this participant (column ordering hint). */
  hits: number;
}

export interface SequenceDiagram {
  participants: SequenceParticipant[];
  messages: SequenceMsg[];
}

/** LLM dialect -> the participant id it appears as (the "brain" lifeline).
 *  Mermaid-safe (no colon): `llm-openai`, `llm-anthropic`, `llm-gemini`. */
function llmParticipant(provider: string): string {
  return `llm-${provider}`;
}

/** Build the sequence diagram over the given flows (capture order preserved).
 *  Participants are ordered: agents first (first appearance), then servers,
 *  then LLM brains — the reading order of an agent conversation. */
export function buildSequence(flows: WireFlow[]): SequenceDiagram {
  const msgs: SequenceMsg[] = [];
  const hits = new Map<string, { kind: SequenceParticipant["kind"]; hits: number }>();

  const touch = (id: string, kind: SequenceParticipant["kind"]): void => {
    const cur = hits.get(id);
    if (cur === undefined) hits.set(id, { kind, hits: 1 });
    else cur.hits += 1;
  };

  for (const flow of flows) {
    const handoff = decodeHandoff(flow);
    if (handoff !== null) {
      const from = handoff.fromAgent ?? instanceId(flow) ?? "agent";
      const to = handoff.toAgent ?? "?";
      touch(from, "agent");
      touch(to, handoff.kind === "handoff" ? "agent" : "server");
      msgs.push({
        seq: flow.seq,
        from,
        to,
        kind: handoff.kind,
        status: flow.status_code,
        ok: handoff.accepted,
        label: handoff.kind === "handoff" ? "handoff" : `invoke ${handoff.toAgent ?? ""}`,
        tokens: null,
        toolCalls: [],
        durationMs: flow.duration_ms ?? null,
      });
      continue;
    }
    const llm = decodeLlmFlow(flow);
    if (llm !== null) {
      const brain = llmParticipant(llm.provider);
      const who = instanceId(flow) ?? "agent";
      touch(who, "agent");
      touch(brain, "llm");
      msgs.push({
        seq: flow.seq,
        from: who,
        to: brain,
        kind: "think",
        status: flow.status_code,
        ok: flow.ok,
        label: llm.model ?? "llm",
        tokens: llm.usage,
        toolCalls: llm.toolCalls,
        durationMs: flow.duration_ms ?? null,
      });
      continue;
    }
    const who = instanceId(flow) ?? "agent";
    touch(who, "agent");
    touch(flow.host, "server");
    msgs.push({
      seq: flow.seq,
      from: who,
      to: flow.host,
      kind: "request",
      status: flow.status_code,
      ok: flow.ok,
      label: `${flow.method} ${flow.path}`,
      tokens: null,
      toolCalls: [],
      durationMs: flow.duration_ms ?? null,
    });
  }

  // Column order: agents first, then servers, then LLM brains; within a class
  // by first appearance (Map preserves insertion order). Deterministic.
  const order: Record<SequenceParticipant["kind"], number> = { agent: 0, server: 1, llm: 2 };
  const participants = [...hits.entries()]
    .map(([id, v]) => ({ id, kind: v.kind, hits: v.hits }))
    .sort(
      (a, b) =>
        order[a.kind] - order[b.kind] ||
        b.hits - a.hits || // busier lifelines first within a class
        a.id.localeCompare(b.id),
    );

  return { participants, messages: msgs };
}

/** Mermaid source of the diagram (sequenceDiagram) — used for the exported
 *  static snapshot of the CURRENT view (copy-paste into docs/reports). The
 *  live view renders its own SVG; this is the shareable text form. Pure. */
export function toMermaidSequence(diagram: SequenceDiagram): string {
  const lines: string[] = ["sequenceDiagram"];
  const safe = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, "_");
  for (const p of diagram.participants) {
    lines.push(`    participant ${safe(p.id)} as ${p.id}`);
  }
  const ids = new Set(diagram.participants.map((p) => safe(p.id)));
  for (const m of diagram.messages) {
    const from = safe(m.from);
    const to = safe(m.to);
    if (!ids.has(from) || !ids.has(to)) continue;
    // Dashed arrow (-->>) when the exchange FAILED, like a mermaid return path.
    const arrow = m.ok ? "->>" : "-->>";
    const bits = [m.label];
    if (m.status !== 0 && m.kind !== "think") bits.push(`[${m.status}]`);
    if (m.tokens !== null) {
      const t = m.tokens;
      if (t.input !== null || t.output !== null) {
        bits.push(`(${t.input ?? "?"}/${t.output ?? "?"} tok)`);
      }
    }
    const note = m.ok ? "" : " REFUSED";
    lines.push(`    ${from}${arrow}${to}: ${bits.join(" ")}${note}`);
  }
  return lines.join("\n");
}
