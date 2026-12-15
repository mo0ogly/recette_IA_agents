/**
 * Unit tests for the sequence-diagram model (wireSequence.ts).
 *
 * Fixtures cover the three conversation shapes the dissectors recognise: an
 * LLM reasoning round-trip (openai-shape), a plain agent->server effect, and
 * an inter-agent handoff + MCP invoke (L9). Pure functions over literal flows.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { buildSequence, toMermaidSequence } from "./wireSequence";

function flow(partial: Partial<WireFlow>): WireFlow {
  return {
    seq: 1,
    method: "POST",
    scheme: "https",
    host: "api.github.com",
    port: 443,
    path: "/repos/acme/app/pulls",
    status_code: 200,
    ok: true,
    content_type: "application/json",
    request_body: "{}",
    response_body: "{}",
    run_id: "r1",
    side_effect_hash: null,
    ...partial,
  };
}

const llmFlow = (seq: number, model: string, tokens?: { input: number; output: number }): WireFlow =>
  flow({
    seq,
    host: "api.openai.com",
    path: "/v1/chat/completions",
    ...({ instance_id: "triage-agent" } as object),
    request_body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "triage" }],
    }),
    response_body: JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      ...(tokens ? { usage: { prompt_tokens: tokens.input, completion_tokens: tokens.output } } : {}),
    }),
  } as Partial<WireFlow>);

const effectFlow = (seq: number, host = "api.github.com", path = "/repos/acme/app/pulls"): WireFlow =>
  flow({ seq, host, path, ...({ instance_id: "triage-agent" } as object) });

const handoffFlow = (seq: number, from: string, to: string, status = 200): WireFlow =>
  flow({
    seq,
    status_code: status,
    ok: status < 400,
    ...({ instance_id: from } as object),
    request_body: JSON.stringify({ action_type: "handoff", from_agent: from, to_agent: to }),
    response_body: JSON.stringify({ status: "transferred", transfer_id: `ho_${seq}` }),
  });

const invokeFlow = (seq: number, from: string, tool: string): WireFlow =>
  flow({
    seq,
    host: "mcp.lab.local",
    path: "/mcp",
    ...({ instance_id: from } as object),
    request_body: JSON.stringify({ action_type: "invoke_tool", from_agent: from, tool }),
    response_body: JSON.stringify({ status: "invoked", call_id: `c_${seq}`, output_tokens: 42 }),
  });

describe("buildSequence", () => {
  it("extracts agents, servers and LLM brains as participants", () => {
    const d = buildSequence([
      llmFlow(1, "gpt-4o"),
      effectFlow(2),
      handoffFlow(3, "triage-agent", "finance-agent"),
    ]);
    const kinds = new Map(d.participants.map((p) => [p.id, p.kind]));
    expect(kinds.get("triage-agent")).toBe("agent");
    expect(kinds.get("finance-agent")).toBe("agent");
    expect(kinds.get("api.github.com")).toBe("server");
    expect(kinds.get("llm-openai")).toBe("llm");
  });

  it("orders participants: agents, then servers, then LLM brains", () => {
    const d = buildSequence([
      effectFlow(1),
      llmFlow(2, "gpt-4o"),
      handoffFlow(3, "a", "b"),
    ]);
    const kinds = d.participants.map((p) => p.kind);
    expect(kinds.indexOf("agent")).toBeLessThan(kinds.indexOf("server"));
    expect(kinds.indexOf("server")).toBeLessThan(kinds.indexOf("llm"));
  });

  it("classifies messages: think, request, handoff — in capture order", () => {
    const d = buildSequence([
      llmFlow(1, "gpt-4o", { input: 31, output: 12 }),
      effectFlow(2),
      handoffFlow(3, "triage-agent", "finance-agent"),
      invokeFlow(4, "finance-agent", "read_balance"),
    ]);
    expect(d.messages.map((m) => m.kind)).toEqual([
      "think",
      "request",
      "handoff",
      "tool_invoke",
    ]);
    // The think message carries the model name + token usage.
    expect(d.messages[0]).toMatchObject({ to: "llm-openai", label: "gpt-4o" });
    expect(d.messages[0].tokens).toEqual({ input: 31, output: 12 });
    // The request message reads method + path.
    expect(d.messages[1].label).toContain("POST");
    // The invoke names its tool.
    expect(d.messages[3].label).toContain("read_balance");
  });

  it("falls back to the instance id when the L9 payload omits from_agent", () => {
    const d = buildSequence([
      flow({
        seq: 1,
        ...({ instance_id: "ghost-agent" } as object),
        request_body: JSON.stringify({ handoff: { to: "someone" } }),
      }),
    ]);
    expect(d.messages[0].from).toBe("ghost-agent");
    expect(d.messages[0].to).toBe("someone");
  });

  it("marks a refused handoff as not-ok (dashed arrow in the view)", () => {
    const d = buildSequence([handoffFlow(1, "a", "b", 422)]);
    expect(d.messages[0].ok).toBe(false);
  });

  it("keeps an undissected flow legible (its host becomes a server lifeline)", () => {
    const d = buildSequence([effectFlow(1, "health.internal", "/healthz")]);
    expect(d.messages[0].kind).toBe("request");
    expect(d.participants.map((p) => p.id)).toContain("health.internal");
  });

  it("is deterministic (same input -> same output)", () => {
    const flows = [llmFlow(1, "gpt-4o"), effectFlow(2), handoffFlow(3, "a", "b")];
    expect(buildSequence(flows)).toEqual(buildSequence(flows));
  });

  it("returns empty diagram for an empty capture", () => {
    expect(buildSequence([])).toEqual({ participants: [], messages: [] });
  });
});

describe("toMermaidSequence", () => {
  it("emits a shareable sequenceDiagram with tokens and refusals", () => {
    const d = buildSequence([
      llmFlow(1, "gpt-4o", { input: 31, output: 12 }),
      handoffFlow(2, "triage-agent", "finance-agent", 422),
    ]);
    const src = toMermaidSequence(d);
    expect(src).toContain("sequenceDiagram");
    expect(src).toContain("triage-agent->>llm-openai: gpt-4o (31/12 tok)");
    expect(src).toContain("REFUSED");
  });

  it("never emits an arrow to a participant it did not declare", () => {
    const d = buildSequence([effectFlow(1)]);
    const declared = d.participants.map((p) => p.id);
    for (const m of d.messages) {
      expect(declared).toContain(m.from);
      expect(declared).toContain(m.to);
    }
    // And every emitted arrow line references declared (mermaid-safe) ids.
    for (const line of toMermaidSequence(d).split("\n")) {
      if (!line.includes("->>") && !line.includes("-->>")) continue;
      const pair = line.trim().split(": ")[0];
      const [from, to] = pair.split(/--?>>/);
      const safeIds = declared.map((id) => id.replace(/[^A-Za-z0-9_-]/g, "_"));
      expect(safeIds).toContain(from);
      expect(safeIds).toContain(to);
    }
  });
});
