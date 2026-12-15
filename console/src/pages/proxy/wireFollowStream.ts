/**
 * wireFollowStream — the Follow-Stream reading of an agent conversation.
 *
 * Wireshark's "Follow TCP Stream" ported to agent traffic: from a starting
 * flow (or the followed session+instance), render the conversation as a
 * CONTINUOUS, color-coded transcript — one block per half-exchange, each
 * attributed to the participant that spoke (the LLM's reasoning, the agent's
 * request, the server's answer, a handoff to another agent). The reader scans
 * top to bottom and sees the whole exchange as each side lived it, not as a
 * column table.
 *
 * Pure and deterministic (I4): a function of the flows only — stable order
 * (seq), no clock, no I/O. Display-only: never a judge/replay input. Bodies
 * come from the dissectors when they apply (L8 for an LLM call, L9 for an
 * inter-agent exchange) and fall back to the raw (already redacted) bytes.
 */

import type { WireFlow } from "../../types/platform";
import { decodeHandoff } from "./wireHandoff";
import { decodeLlmFlow } from "./wireLlmDecode";
import { instanceId, sessionId } from "./wireLayers";

/** Who "speaks" a transcript block (drives the block color). */
export type StreamSpeaker = "agent" | "llm" | "server" | "peer";

/** One continuous-reading block of the followed stream. */
export interface StreamBlock {
  /** Anchor flow (deep-link / detail-pane selection). */
  seq: number;
  speaker: StreamSpeaker;
  /** Display name of the speaker (instance id, provider, or host). */
  who: string;
  /** One-line header of the block (method path [status], model, handoff...). */
  title: string;
  /** The readable body: LLM transcript, L9 summary, or raw (redacted) bytes. */
  body: string;
  /** LLM token usage when the block is an LLM round-trip; else null. */
  tokens: { input: number | null; output: number | null } | null;
  /** HTTP failure marker (block colored red in the view). */
  failed: boolean;
}

export interface FollowStream {
  /** Session the stream is scoped to (null = whole-buffer stream). */
  sessionId: string | null;
  blocks: StreamBlock[];
}

/** The readable body of an LLM round-trip: the model's answer, the tools it
 *  called, and the (bounded) prompt head. Deterministic formatting. */
function llmBody(answer: string | null, toolCalls: string[], requestBody: string): string {
  const parts: string[] = [];
  const answerTrimmed = answer?.trim() ?? "";
  if (answerTrimmed !== "") parts.push(answerTrimmed);
  if (toolCalls.length > 0) parts.push(`[tools appeles: ${toolCalls.join(", ")}]`);
  if (parts.length === 0) {
    // Nothing usable in the response: show the (clamped) request head instead.
    const head = requestBody.length > 400 ? `${requestBody.slice(0, 400)}…` : requestBody;
    parts.push(head === "" ? "(corps vide)" : head);
  }
  return parts.join("\n");
}

/** The readable body of an inter-agent exchange (L9): the transfer/invoke in
 *  one legible line-set, straight from the dissected fields. */
function handoffLines(
  kind: "handoff" | "tool_invoke",
  from: string | null,
  to: string | null,
  correlationId: string | null,
  accepted: boolean,
): string {
  const lines: string[] = [];
  if (kind === "handoff") {
    lines.push(`transfert d'agent : ${from ?? "?"} -> ${to ?? "?"}`);
  } else {
    lines.push(`invocation MCP : ${to ?? "?"} (par ${from ?? "?"})`);
  }
  if (correlationId !== null) lines.push(`correlation : ${correlationId}`);
  lines.push(accepted ? "accepte par la cible" : "REFUSE par la cible");
  return lines.join("\n");
}

/** Raw bytes fallback: clamped for reading (the bodies are already redacted
 *  and size-capped by the recorder; this is display economy only). */
function rawBody(text: string): string {
  if (text === "") return "(corps vide)";
  return text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
}

/** Build the followed stream over the given (already scoped) flows. Every flow
 *  yields ONE block speaking as its primary participant: an LLM call speaks as
 *  the brain (its answer is the visible half), a handoff/invoke as the agent,
 *  a plain exchange as the SERVER (the response is what the agent received).
 *  Capture order preserved; nothing dropped. */
export function buildFollowStream(flows: WireFlow[]): FollowStream {
  const blocks: StreamBlock[] = [];
  let sid: string | null = null;
  for (const flow of flows) {
    const s = sessionId(flow);
    if (sid === null && s !== null) sid = s;

    const inst = instanceId(flow) ?? "agent";
    const handoff = decodeHandoff(flow);
    if (handoff !== null) {
      blocks.push({
        seq: flow.seq,
        speaker: "peer",
        who: handoff.fromAgent ?? inst,
        title:
          handoff.kind === "handoff"
            ? `handoff -> ${handoff.toAgent ?? "?"} [${flow.status_code}]`
            : `invoke ${handoff.toAgent ?? "?"} [${flow.status_code}]`,
        body: handoffLines(
          handoff.kind,
          handoff.fromAgent,
          handoff.toAgent,
          handoff.correlationId,
          handoff.accepted,
        ),
        tokens: null,
        failed: !handoff.accepted,
      });
      continue;
    }

    const llm = decodeLlmFlow(flow);
    if (llm !== null) {
      blocks.push({
        seq: flow.seq,
        speaker: "llm",
        who: `llm-${llm.provider}`,
        title: `${llm.model ?? "llm"} [${flow.status_code}]`,
        body: llmBody(llm.responseText, llm.toolCalls, flow.request_body),
        tokens: llm.usage,
        failed: !flow.ok,
      });
      continue;
    }

    blocks.push({
      seq: flow.seq,
      speaker: "server",
      who: flow.host,
      title: `${flow.method} ${flow.path} [${flow.status_code}]`,
      body: rawBody(flow.response_body !== "" ? flow.response_body : flow.request_body),
      tokens: null,
      failed: !flow.ok,
    });
  }
  return { sessionId: sid, blocks };
}

/** Scope the capture to one conversation before streaming: the flows of the
 *  selected session (and optionally one instance inside it), in capture order.
 *  A flow without identity never matches a session scope (honest absence). */
export function scopeForStream(
  flows: WireFlow[],
  sessionIdFilter: string | null,
  instanceIdFilter: string | null,
): WireFlow[] {
  if (sessionIdFilter === null && instanceIdFilter === null) return flows;
  return flows.filter((f) => {
    if (sessionIdFilter !== null && sessionId(f) !== sessionIdFilter) return false;
    if (instanceIdFilter !== null && instanceId(f) !== instanceIdFilter) return false;
    return true;
  });
}
