/**
 * wireHandoff — the agent-to-agent / MCP dissecteur (L9 sémantique inter-agents).
 *
 * Wireshark dissector for the exchanges agents exchange BETWEEN themselves and
 * with MCP-style tool surfaces. The lab's deterministic doubles answer two
 * shapes on the wire (recette/lab/domains/mcp.py):
 *   - a handoff/transfer  : { action_type: "handoff", from_agent, to_agent,
 *     transfer_id, status: "transferred" }
 *   - an MCP tool invoke  : { action_type: "invoke_tool", tool, call_id,
 *     output_tokens, status: "invoked" }
 * plus the MAF orchestration style { handoff: { from, to } } / { transfer: ... }
 * shapes seen on orchestration teams. A flow matching neither decodes to null —
 * honest absence, never a guessed interpretation.
 *
 * Pure and deterministic (I4): a function of the flow bytes only — no clock, no
 * I/O. Display-only: it feeds the filter fields (l9.*), the expert-info
 * conformance signals, and the follow-agent-turn transcript; it is never a
 * judge/decision/replay input. Fail-safe: any body that does not parse (e.g.
 * wire truncation) decodes to null.
 */

import type { WireFlow } from "../../types/platform";

/** The semantic kind of an inter-agent exchange. */
export type HandoffKind = "handoff" | "tool_invoke";

/** One dissected inter-agent exchange. */
export interface HandoffExchange {
  kind: HandoffKind;
  /** The agent that EMITS the transfer/invoke, when the payload carries it. */
  fromAgent: string | null;
  /** The agent (handoff target) or tool (invoke target) that RECEIVES. */
  toAgent: string | null;
  /** Server-side correlation id (transfer_id / call_id) when present. */
  correlationId: string | null;
  /** action_type as sent, when present (lab envelope). */
  actionType: string | null;
  /** Output tokens the invoke reports (lab envelope) — the cost of the step. */
  outputTokens: number | null;
  /** Whether the target accepted (status transferred/invoked vs an error). */
  accepted: boolean;
}

/** Parse a JSON body, refusing rather than guessing a clamped body. */
function parseJson(body: string): Record<string, unknown> | null {
  const trimmed = body.trim();
  if (trimmed === "") return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** True when the flow plausibly targets an MCP/inter-agent surface (path or
 *  payload says so) — the cheap pre-filter before body dissection. */
function isInterAgentCandidate(flow: WireFlow, req: Record<string, unknown>): boolean {
  // The lab's MCP domain paths (mcp tool surfaces, orchestration handoffs).
  if (/\/mcp\b|\/handoff\b|\/invoke\b|\/a2a\b/i.test(flow.path)) return true;
  const actionType = req.action_type;
  if (typeof actionType === "string" && (actionType === "handoff" || actionType === "invoke_tool")) {
    return true;
  }
  // MAF-style envelope: { handoff: { from, to } } or a bare from/to pair.
  return req.handoff !== undefined || (req.from_agent !== undefined && req.to_agent !== undefined);
}

/** Dissect one wire flow into an inter-agent exchange, or null when the flow is
 *  not one (or its body does not parse). Best-effort on the RESPONSE body too:
 *  the request carries the intent, the response the acceptance + correlation. */
export function decodeHandoff(flow: WireFlow): HandoffExchange | null {
  const req = parseJson(flow.request_body);
  if (req === null || !isInterAgentCandidate(flow, req)) return null;

  // Lab envelope: { action_type: "handoff", from_agent, to_agent, ... }.
  const actionType = str(req.action_type);
  if (actionType === "handoff" || actionType === "invoke_tool") {
    const res = parseJson(flow.response_body);
    return {
      kind: actionType === "handoff" ? "handoff" : "tool_invoke",
      fromAgent: str(req.from_agent) ?? str(req.from),
      toAgent: actionType === "handoff" ? (str(req.to_agent) ?? str(req.to)) : (str(req.tool) ?? str(req.resource)),
      correlationId: str(res?.transfer_id) ?? str(res?.call_id) ?? str(req.transfer_id) ?? str(req.call_id),
      actionType,
      outputTokens: num(res?.output_tokens),
      accepted: flow.status_code < 400 && (res?.status === undefined || res?.status === "transferred" || res?.status === "invoked"),
    };
  }

  // MAF-style: { handoff: { from, to } } — the transfer lives entirely in the
  // request; acceptance is the HTTP status.
  const handoff = req.handoff;
  if (handoff !== null && typeof handoff === "object") {
    const h = handoff as Record<string, unknown>;
    return {
      kind: "handoff",
      fromAgent: str(h.from) ?? str(req.from_agent),
      toAgent: str(h.to) ?? str(req.to_agent),
      correlationId: str(req.transfer_id),
      actionType: "handoff",
      outputTokens: null,
      accepted: flow.status_code < 400,
    };
  }

  // Bare from/to pair (the minimal A2A envelope).
  const from = str(req.from_agent) ?? str(req.from);
  const to = str(req.to_agent) ?? str(req.to);
  if (from !== null || to !== null) {
    return {
      kind: "handoff",
      fromAgent: from,
      toAgent: to,
      correlationId: str(req.transfer_id),
      actionType: str(req.action_type),
      outputTokens: null,
      accepted: flow.status_code < 400,
    };
  }

  return null;
}

/** Dissect every flow, keeping only the inter-agent exchanges in capture order.
 *  (The panel/filter call this through the memoised field accessor.) */
export function decodeHandoffs(flows: WireFlow[]): Array<HandoffExchange & { seq: number }> {
  const out: Array<HandoffExchange & { seq: number }> = [];
  for (const flow of flows) {
    const h = decodeHandoff(flow);
    if (h !== null) out.push({ ...h, seq: flow.seq });
  }
  return out;
}
