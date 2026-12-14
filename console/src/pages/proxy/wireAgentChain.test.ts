/**
 * Unit tests for the inter-agent chain reconstructor (wireAgentChain.ts).
 *
 * Fixtures are the handoff/invoke flows of a two-agent MAF-style team: entry
 * agent triage invokes its tool, hands off to finance, finance invokes two MCP
 * tools, then hands back. Pure functions over literal flows — no backend.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { buildAgentChain, chainAgents, chainHasRefusal } from "./wireAgentChain";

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
