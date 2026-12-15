/**
 * Unit tests for the inter-agent chain reconstructor (wireAgentChain.ts).
 *
 * Fixtures are the handoff/invoke flows of a two-agent MAF-style team: entry
 * agent triage invokes its tool, hands off to finance, finance invokes two MCP
 * tools, then hands back. Pure functions over literal flows — no backend.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { buildAgentChain, buildFleetChain, chainAgents, chainHasRefusal } from "./wireAgentChain";

function flow(partial: Partial<WireFlow>): WireFlow {
  return {
    seq: 1,
    method: "POST",
    scheme: "https",
    host: "mcp.lab.local",
    port: 443,
    path: "/mcp",
    status_code: 200,
    ok: true,
    content_type: "application/json",
    request_body: "",
    response_body: "",
    run_id: null,
    side_effect_hash: null,
    ...partial,
  };
}

const handoff = (seq: number, from: string, to: string, status = 200): WireFlow =>
  flow({
    seq,
    status_code: status,
    ok: status < 400,
    request_body: JSON.stringify({ action_type: "handoff", from_agent: from, to_agent: to }),
    response_body: JSON.stringify({ status: "transferred", transfer_id: `ho_${seq}` }),
  });

const invoke = (seq: number, from: string, tool: string, tokens?: number): WireFlow =>
  flow({
    seq,
    request_body: JSON.stringify({ action_type: "invoke_tool", from_agent: from, tool }),
    response_body: JSON.stringify({
      status: "invoked",
      call_id: `call_${seq}`,
      ...(tokens !== undefined ? { output_tokens: tokens } : {}),
    }),
  });

describe("buildAgentChain", () => {
  it("reconstructs a two-agent chain with the receiving agent's tool work", () => {
    const hops = buildAgentChain([
      invoke(1, "triage-agent", "read_ticket", 100),
      handoff(2, "triage-agent", "finance-agent"),
      invoke(3, "finance-agent", "read_balance", 40),
      invoke(4, "finance-agent", "wire_transfer", 210),
      handoff(5, "finance-agent", "audit-agent"),
    ]);
    expect(hops).toHaveLength(3);
    expect(hops[0]).toMatchObject({
      seq: 1,
      from: "triage-agent",
      to: "read_ticket",
      kind: "tool_invoke",
      accepted: true,
      outputTokens: 100,
    });
    expect(hops[1]).toMatchObject({
      seq: 2,
      from: "triage-agent",
      to: "finance-agent",
      kind: "handoff",
      accepted: true,
    });
    // finance's two invokes merged into its hop, tokens summed.
    expect(hops[1].tools).toEqual(["read_balance", "wire_transfer"]);
    expect(hops[1].outputTokens).toBe(250);
    expect(hops[2]).toMatchObject({ seq: 5, to: "audit-agent" });
  });

  it("does NOT merge a refused handoff's follow-up work into it", () => {
    const hops = buildAgentChain([
      handoff(1, "a", "b", 422),
      invoke(2, "a", "retry_tool"),
    ]);
    expect(hops).toHaveLength(2);
    expect(hops[0].accepted).toBe(false);
    // The invoke after a refusal stands alone.
    expect(hops[1].kind).toBe("tool_invoke");
  });

  it("chainAgents lists the roster in first-appearance order", () => {
    const hops = buildAgentChain([
      handoff(1, "a", "b"),
      invoke(2, "b", "t"),
      handoff(3, "b", "c"),
    ]);
    expect(chainAgents(hops)).toEqual(["a", "b", "c"]);
  });

  it("chainHasRefusal flags a broken chain", () => {
    const ok = buildAgentChain([handoff(1, "a", "b")]);
    const ko = buildAgentChain([handoff(1, "a", "b", 500)]);
    expect(chainHasRefusal(ok)).toBe(false);
    expect(chainHasRefusal(ko)).toBe(true);
  });
});

describe("buildFleetChain (cross-session correlation)", () => {
  /** Attach a session id to a flow (the tracking identity rides the wire;
   *  session_id arrives via the transport envelope, hence the cast). */
  const inSession = (f: WireFlow, session: string): WireFlow =>
    ({ ...f, ...({ session_id: session } as object) });

  it("threads a handoff across TWO sessions (per-session builder cannot)", () => {
    // triage (session s1) hands off to finance, who works in session s2.
    const flows = [
      inSession(handoff(1, "triage", "finance"), "s1"),
      inSession(invoke(2, "finance", "read_balance"), "s2"),
    ];
    const hops = buildFleetChain(flows, (f) => (f as { session_id?: string }).session_id ?? null);
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ from: "triage", to: "finance", accepted: true });
    expect(hops[0].tools).toEqual(["read_balance"]);
    expect(hops[0].sessionFrom).toBe("s1");
    expect(hops[0].sessionsTo).toEqual(["s2"]);
    // The per-session chain stops at the session boundary (the invoke is not
    // adjacent to the handoff within s1) — this is what fleet mode fixes.
    expect(buildAgentChain([inSession(handoff(1, "triage", "finance"), "s1")])).toHaveLength(1);
  });

  it("attributes an invoke to the LAST handoff whose target is the invoker", () => {
    const flows = [
      inSession(handoff(1, "a", "b"), "s1"),
      inSession(handoff(2, "b", "c"), "s9"),
      inSession(invoke(3, "b", "audit_tool"), "s8"), // b's own later work
    ];
    const hops = buildFleetChain(flows, (f) => (f as { session_id?: string }).session_id ?? null);
    const bHop = hops.find((h) => h.to === "b");
    expect(bHop?.tools).toEqual(["audit_tool"]);
    expect(bHop?.sessionsTo).toEqual(["s8"]);
  });

  it("keeps an unattributed invoke standing alone (entry agent's own call)", () => {
    const flows = [inSession(invoke(1, "triage", "search"), "s1")];
    const hops = buildFleetChain(flows, (f) => (f as { session_id?: string }).session_id ?? null);
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ kind: "tool_invoke", actor: "triage" });
  });

  it("omits session data when the flows carry none (null/[])", () => {
    const hops = buildFleetChain([handoff(1, "a", "b"), invoke(2, "b", "t")], () => null);
    expect(hops[0].sessionFrom).toBeNull();
    expect(hops[0].sessionsTo).toEqual([]);
  });
});
