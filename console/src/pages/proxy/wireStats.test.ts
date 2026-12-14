import { describe, expect, it } from "vitest";
import type { WireFlow } from "../../types/platform";
import { computeWireStats } from "./wireStats";

const LAYERS = {
  l3l4: { src_ip: "10.0.0.9", dst_ip: "1.2.3.4", src_port: 51000, dst_port: 443, transport: "tcp", ip_version: 4 },
  tls: { version: "TLS 1.3", cipher: null, sni: "api.openai.com", alpn: "h2", ja3: "aaa", ja3_string: null },
  http: { version: "HTTP/2", reason: "OK", request_headers: {}, response_headers: {} },
  timing: { tcp_setup_ms: 10, tls_setup_ms: 20, ttfb_ms: 100, total_ms: 130 },
};

function llmResp(prompt: number, completion: number): string {
  return JSON.stringify({
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: prompt, completion_tokens: completion },
  });
}

function flow(over: Partial<WireFlow> & object): WireFlow {
  return {
    seq: 1, method: "POST", scheme: "https", host: "api.openai.com", port: 443,
    path: "/v1/chat/completions", status_code: 200, ok: true,
    content_type: "application/json",
    request_body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
    response_body: "{}", run_id: "r1", side_effect_hash: null,
    ...over,
  } as WireFlow;
}

const FLOWS: WireFlow[] = [
  flow({ seq: 1, response_body: llmResp(100, 20), ...({ instance_id: "a", layers: LAYERS } as object) }),
  flow({ seq: 2, response_body: llmResp(50, 10), ...({ instance_id: "a", layers: LAYERS } as object) }),
  // A non-LLM failure on another host, empty bodies -> no l8, counts as a failure.
  flow({
    seq: 3, host: "health.example.com", path: "/health", status_code: 500, ok: false,
    request_body: "{}", response_body: "{}",
  }),
];

describe("computeWireStats", () => {
  it("returns an empty stat set for no flows", () => {
    const s = computeWireStats([]);
    expect(s.totalFlows).toBe(0);
    expect(s.protocols).toEqual([]);
  });

  it("counts totals and failures", () => {
    const s = computeWireStats(FLOWS);
    expect(s.totalFlows).toBe(3);
    expect(s.fails).toBe(1);
  });

  it("protocol hierarchy = share of flows carrying each layer", () => {
    const s = computeWireStats(FLOWS);
    const l8 = s.protocols.find((p) => p.layer === "l8");
    const tls = s.protocols.find((p) => p.layer === "tls");
    expect(l8?.flows).toBe(2); // flows 1 & 2 decode as LLM
    expect(tls?.flows).toBe(2);
    expect(l8?.share).toBeCloseTo(2 / 3);
  });

  it("endpoint hierarchy sorted by flow count", () => {
    const s = computeWireStats(FLOWS);
    expect(s.endpoints[0]).toMatchObject({ host: "api.openai.com", flows: 2, fails: 0 });
    expect(s.endpoints[1]).toMatchObject({ host: "health.example.com", flows: 1, fails: 1 });
  });

  it("token accounting rolled up per instance", () => {
    const s = computeWireStats(FLOWS);
    expect(s.tokensTotal).toEqual({ input: 150, output: 30 });
    expect(s.tokensByInstance).toHaveLength(1);
    expect(s.tokensByInstance[0]).toMatchObject({
      instance: "a", model: "gpt-4o-mini", flows: 2, input: 150, output: 30,
    });
  });

  it("llm-provider hierarchy rolls OpenAI-compatible aggregators under one dialect", () => {
    const flows = [
      flow({ seq: 1, host: "api.openai.com", request_body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "x" }] }), response_body: JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }) }),
      flow({ seq: 2, host: "api.z.ai", path: "/api/paas/v4/chat/completions", request_body: JSON.stringify({ model: "glm-4.6", messages: [{ role: "user", content: "x" }] }), response_body: JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }) }),
      flow({ seq: 3, host: "generativelanguage.googleapis.com", path: "/v1beta/models/gemini-2.0-flash:generateContent", request_body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "x" }] }] }), response_body: JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] }) }),
    ];
    const s = computeWireStats(flows);
    const openai = s.llmProviders.find((p) => p.provider === "openai");
    const gemini = s.llmProviders.find((p) => p.provider === "gemini");
    // openai dialect: 2 flows (openai.com + the GLM aggregator), models listed.
    expect(openai?.flows).toBe(2);
    expect(openai?.models).toEqual(["glm-4.6", "gpt-4o"]);
    expect(gemini?.flows).toBe(1);
  });

  it("inter-agent footprint appears only when the capture carries one", () => {
    const plain = computeWireStats([
      flow({ seq: 1, request_body: JSON.stringify({ q: 1 }) }),
    ]);
    expect(plain.handoffs).toBeNull();
    const mixed = computeWireStats([
      flow({ seq: 1, request_body: JSON.stringify({ action_type: "handoff", from_agent: "a", to_agent: "b" }), response_body: JSON.stringify({ status: "transferred", transfer_id: "ho_1" }) }),
      flow({ seq: 2, status_code: 422, ok: false, request_body: JSON.stringify({ action_type: "invoke_tool", tool: "t" }), response_body: JSON.stringify({ detail: "nope" }) }),
    ]);
    expect(mixed.handoffs).toEqual({
      handoffs: 1,
      invokes: 1,
      refused: 1,
      agents: ["a", "b", "t"],
    });
  });
});
