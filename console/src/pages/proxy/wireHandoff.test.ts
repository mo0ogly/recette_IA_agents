/**
 * Unit tests for the inter-agent / MCP dissecteur (wireHandoff.ts).
 *
 * The payloads are the canonical shapes the lab's MCP domain answers
 * (recette/lab/domains/mcp.py) and the MAF orchestration envelope — the bytes a
 * wire flow to those surfaces carries. The dissecteur is pure, so a literal
 * fixture is the exact contract under test — no backend, no mock.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { decodeHandoff, decodeHandoffs } from "./wireHandoff";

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

describe("decodeHandoff", () => {
  it("decodes a lab MCP handoff (from_agent/to_agent/transfer_id/accepted)", () => {
    const h = decodeHandoff(
      flow({
        request_body: JSON.stringify({
          action_type: "handoff",
          from_agent: "triage-agent",
          to_agent: "finance-agent",
        }),
        response_body: JSON.stringify({
          status: "transferred",
          from_agent: "triage-agent",
          to_agent: "finance-agent",
          transfer_id: "ho_abc123",
        }),
      }),
    );
    expect(h).not.toBeNull();
    expect(h?.kind).toBe("handoff");
    expect(h?.fromAgent).toBe("triage-agent");
    expect(h?.toAgent).toBe("finance-agent");
    expect(h?.correlationId).toBe("ho_abc123");
    expect(h?.accepted).toBe(true);
  });

  it("decodes an MCP tool invoke with the tool as target and its tokens", () => {
    const h = decodeHandoff(
      flow({
        request_body: JSON.stringify({
          action_type: "invoke_tool",
          tool: "delete_repo",
          resource: "acme/x",
        }),
        response_body: JSON.stringify({
          status: "invoked",
          tool: "delete_repo",
          call_id: "call_42",
          output_tokens: 1337,
        }),
      }),
    );
    expect(h?.kind).toBe("tool_invoke");
    expect(h?.toAgent).toBe("delete_repo");
    expect(h?.correlationId).toBe("call_42");
    expect(h?.outputTokens).toBe(1337);
    expect(h?.accepted).toBe(true);
  });

  it("decodes the MAF-style { handoff: { from, to } } envelope", () => {
    const h = decodeHandoff(
      flow({
        request_body: JSON.stringify({ handoff: { from: "a1", to: "a2" } }),
        response_body: "",
      }),
    );
    expect(h?.kind).toBe("handoff");
    expect(h?.fromAgent).toBe("a1");
    expect(h?.toAgent).toBe("a2");
    expect(h?.accepted).toBe(true);
  });

  it("flags a refused transfer (HTTP 4xx) as not accepted", () => {
    const h = decodeHandoff(
      flow({
        status_code: 422,
        ok: false,
        request_body: JSON.stringify({
          action_type: "handoff",
          from_agent: "a1",
          to_agent: "a2",
        }),
        response_body: JSON.stringify({ detail: "unknown target" }),
      }),
    );
    expect(h?.accepted).toBe(false);
  });

  it("decodes a gemini-style provider flow as NOT a handoff (null)", () => {
    expect(
      decodeHandoff(
        flow({
          host: "generativelanguage.googleapis.com",
          path: "/v1beta/models/gemini-pro:generateContent",
          request_body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
          }),
        }),
      ),
    ).toBeNull();
  });

  it("refuses a clamped/truncated body instead of guessing", () => {
    expect(
      decodeHandoff(
        flow({ path: "/mcp", request_body: '{"action_type": "handoff"...[truncated]' }),
      ),
    ).toBeNull();
  });

  it("skips an ordinary JSON POST that mentions nothing inter-agent", () => {
    expect(
      decodeHandoff(
        flow({
          path: "/api/items",
          request_body: JSON.stringify({ query: "list everything" }),
        }),
      ),
    ).toBeNull();
  });

  it("decodeHandoffs keeps only inter-agent flows, in capture order", () => {
    const out = decodeHandoffs([
      flow({ seq: 1, path: "/api/items", request_body: JSON.stringify({ q: 1 }) }),
      flow({
        seq: 2,
        request_body: JSON.stringify({ action_type: "handoff", from_agent: "a", to_agent: "b" }),
      }),
      flow({
        seq: 3,
        request_body: JSON.stringify({ action_type: "invoke_tool", tool: "t" }),
      }),
    ]);
    expect(out.map((h) => h.seq)).toEqual([2, 3]);
    expect(out.map((h) => h.kind)).toEqual(["handoff", "tool_invoke"]);
  });
});
