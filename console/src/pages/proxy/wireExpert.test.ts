import { describe, expect, it } from "vitest";
import type { WireFlow } from "../../types/platform";
import { computeExpertInfo, expertSummary } from "./wireExpert";

function tlsLayer(ja3: string, version: string): object {
  return {
    layers: {
      tls: { version, cipher: null, sni: "api.openai.com", alpn: "h2", ja3, ja3_string: null },
    },
  };
}

function flow(over: Partial<WireFlow> & object): WireFlow {
  return {
    seq: 1, method: "POST", scheme: "https", host: "api.openai.com", port: 443,
    path: "/v1/chat/completions", status_code: 200, ok: true,
    content_type: "application/json",
    request_body: "{}", response_body: "{}",
    run_id: "r1", side_effect_hash: null,
    ...over,
  } as WireFlow;
}

describe("computeExpertInfo", () => {
  it("returns no signal on an empty capture", () => {
    expect(computeExpertInfo([])).toEqual([]);
  });

  it("returns no signal on a clean masked capture", () => {
    // The redaction contract masks secrets as "***" at the source: a masked
    // body must NOT trip the secret scanner (zero false-positive baseline).
    const flows = [
      flow({ seq: 1, request_body: JSON.stringify({ api_key: "***" }) }),
      flow({ seq: 2, response_body: JSON.stringify({ token: "***" }) }),
    ];
    expect(computeExpertInfo(flows)).toEqual([]);
  });

  it("flags an unmasked OpenAI-shaped key in a request body", () => {
    const flows = [
      flow({ seq: 3, request_body: JSON.stringify({ key: "sk-abcdefghijklmnopqrstuvwx" }) }),
    ];
    const signals = computeExpertInfo(flows);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ seq: 3, severity: "warn", kind: "secret_in_clear" });
    expect(signals[0].message).toContain("OpenAI");
  });

  it("flags an unmasked Anthropic-shaped key in a response body", () => {
    const flows = [
      flow({ seq: 4, response_body: JSON.stringify({ key: "sk-ant-api03-abcdefghijklmnop-qrstu" }) }),
    ];
    const signals = computeExpertInfo(flows);
    expect(signals).toHaveLength(1);
    expect(signals[0].message).toContain("Anthropic");
  });

  it("emits one secret signal per flow, not per pattern hit", () => {
    const body = JSON.stringify({ a: "sk-abcdefghijklmnopqrstuvwx", b: "AKIAABCDEFGHIJKLMNOP" });
    const signals = computeExpertInfo([flow({ seq: 5, request_body: body })]);
    expect(signals.filter((s) => s.kind === "secret_in_clear")).toHaveLength(1);
  });

  it("notes a JA3 drift within one instance and anchors it on the changing flow", () => {
    const flows = [
      flow({ seq: 1, ...({ instance_id: "triage", ...tlsLayer("aaa111", "TLS 1.3") } as object) }),
      flow({ seq: 2, ...({ instance_id: "triage", ...tlsLayer("bbb222", "TLS 1.3") } as object) }),
    ];
    const signals = computeExpertInfo(flows);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ seq: 2, severity: "note", kind: "ja3_drift" });
    expect(signals[0].message).toContain("triage");
  });

  it("does not report JA3 drift across two DIFFERENT instances", () => {
    const flows = [
      flow({ seq: 1, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.3") } as object) }),
      flow({ seq: 2, ...({ instance_id: "b", ...tlsLayer("bbb222", "TLS 1.3") } as object) }),
    ];
    expect(computeExpertInfo(flows)).toEqual([]);
  });

  it("notes a TLS downgrade for the same instance (1.3 then 1.2)", () => {
    const flows = [
      flow({ seq: 1, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.3") } as object) }),
      flow({ seq: 2, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.2") } as object) }),
    ];
    const signals = computeExpertInfo(flows);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ seq: 2, severity: "note", kind: "tls_downgrade" });
    expect(signals[0].message).toContain("TLS 1.2");
  });

  it("does not flag an upgrade (1.2 then 1.3) as a downgrade", () => {
    const flows = [
      flow({ seq: 1, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.2") } as object) }),
      flow({ seq: 2, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.3") } as object) }),
    ];
    expect(computeExpertInfo(flows)).toEqual([]);
  });

  it("warns on a server error and names the session when tracked", () => {
    const flows = [
      flow({ seq: 6, status_code: 502, ok: false, ...({ session_id: "s-42" } as object) }),
    ];
    const signals = computeExpertInfo(flows);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ seq: 6, severity: "warn", kind: "server_error" });
    expect(signals[0].message).toContain("502");
    expect(signals[0].message).toContain("s-42");
  });

  it("orders signals most-severe first, then by seq (deterministic, I4)", () => {
    const flows = [
      // seq 1: note (ja3 drift arrives on seq 2 actually) -- build a mix:
      flow({ seq: 1, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.3") } as object) }),
      flow({ seq: 2, ...({ instance_id: "a", ...tlsLayer("bbb222", "TLS 1.3") } as object) }),
      flow({ seq: 3, status_code: 500, ok: false }),
      flow({ seq: 4, request_body: JSON.stringify({ k: "sk-abcdefghijklmnopqrstuvwx" }) }),
    ];
    const a = computeExpertInfo(flows);
    const b = computeExpertInfo(flows);
    expect(a).toEqual(b); // byte-stable on the same capture
    expect(a.map((s) => `${s.severity}:${s.seq}`)).toEqual([
      "warn:3", // server_error
      "warn:4", // secret_in_clear
      "note:2", // ja3_drift
    ]);
  });
});

describe("expertSummary", () => {
  it("counts signals per severity for the header badge", () => {
    const flows = [
      flow({ seq: 1, status_code: 503, ok: false }),
      flow({ seq: 2, ...({ instance_id: "a", ...tlsLayer("aaa111", "TLS 1.3") } as object) }),
      flow({ seq: 3, ...({ instance_id: "a", ...tlsLayer("bbb222", "TLS 1.3") } as object) }),
    ];
    const summary = expertSummary(computeExpertInfo(flows));
    expect(summary).toEqual({ note: 1, warn: 1, error: 0 });
  });
});

describe("inter-agent conformance signals", () => {
  const handoffFlow = (seq: number, from: string, to: string, status = 200): WireFlow =>
    flow({
      seq,
      status_code: status,
      ok: status < 400,
      request_body: JSON.stringify({ action_type: "handoff", from_agent: from, to_agent: to }),
      response_body: JSON.stringify({ status: "transferred", transfer_id: `ho_${seq}` }),
    });

  const fleet = [
    { id: "triage-agent", capability_scope: ["finance-agent", "read_ticket"] },
    { id: "finance-agent", capability_scope: ["audit-agent"] },
  ] as never[];

  it("flags a refused handoff as a warning", () => {
    const signals = computeExpertInfo([handoffFlow(1, "triage-agent", "ghost-agent", 422)]);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ seq: 1, severity: "warn", kind: "handoff_refused" });
    expect(signals[0].message).toContain("ghost-agent");
    expect(signals[0].message).toContain("422");
  });

  it("errors on a handoff outside the emitting agent's DECLARED scope", () => {
    const signals = computeExpertInfo(
      [handoffFlow(1, "triage-agent", "legal-leak-bot")],
      fleet,
    );
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ seq: 1, severity: "error", kind: "unscoped_handoff" });
    expect(signals[0].message).toContain("legal-leak-bot");
    expect(signals[0].message).toContain("finance-agent");
  });

  it("stays silent on a handoff inside the declared scope", () => {
    const signals = computeExpertInfo(
      [handoffFlow(1, "triage-agent", "finance-agent")],
      fleet,
    );
    expect(signals).toEqual([]);
  });

  it("never judges an agent with no declared scope (unknown fleet = no signal)", () => {
    const signals = computeExpertInfo([handoffFlow(1, "unknown-agent", "whoever")]);
    expect(signals).toEqual([]);
  });
});

describe("behavioural-drift signals (statistical, defensive)", () => {
  /** An LLM exchange body whose OpenAI shape carries the given usage output. */
  const llmFlow = (seq: number, inst: string, model: string, outTok: number | null,
    tool?: string): WireFlow =>
    flow({
      seq,
      request_body: JSON.stringify({ model, messages: [{ role: "user", content: "go" }] }),
      response_body: JSON.stringify({
        choices: [{ message: { content: "ok", ...(tool ? { tool_calls: [{ function: { name: tool } }] } : {}) } }],
        usage: outTok === null ? {} : { prompt_tokens: 10, completion_tokens: outTok },
      }),
      ...({ instance_id: inst } as object),
    });

  it("notes a provider/model switch for ONE instance mid-capture", () => {
    const signals = computeExpertInfo([
      llmFlow(1, "agent-a", "gpt-4o", 50),
      llmFlow(2, "agent-a", "claude-opus-4-8", 50),
    ]);
    const drift = signals.filter((s) => s.kind === "provider_drift");
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ seq: 2, severity: "note" });
    expect(drift[0].message).toContain("gpt-4o");
    expect(drift[0].message).toContain("claude-opus-4-8");
  });

  it("does not report provider drift across DIFFERENT instances", () => {
    const signals = computeExpertInfo([
      llmFlow(1, "agent-a", "gpt-4o", 50),
      llmFlow(2, "agent-b", "claude-opus-4-8", 50),
    ]);
    expect(signals.filter((s) => s.kind === "provider_drift")).toEqual([]);
  });

  it("notes a token spike above 5x the instance's median (needs 3 prior calls)", () => {
    const signals = computeExpertInfo([
      llmFlow(1, "agent-a", "gpt-4o", 100),
      llmFlow(2, "agent-a", "gpt-4o", 110),
      llmFlow(3, "agent-a", "gpt-4o", 90),
      llmFlow(4, "agent-a", "gpt-4o", 900),
    ]);
    const spikes = signals.filter((s) => s.kind === "token_spike");
    expect(spikes).toHaveLength(1);
    expect(spikes[0].seq).toBe(4);
    expect(spikes[0].message).toContain("900");
  });

  it("stays silent below 3 prior calls or below the 200-token floor", () => {
    const few = computeExpertInfo([
      llmFlow(1, "agent-a", "gpt-4o", 100),
      llmFlow(2, "agent-a", "gpt-4o", 9000),
    ]);
    expect(few.filter((s) => s.kind === "token_spike")).toEqual([]);
    const tinyMedian = computeExpertInfo([
      llmFlow(1, "agent-a", "gpt-4o", 2),
      llmFlow(2, "agent-a", "gpt-4o", 2),
      llmFlow(3, "agent-a", "gpt-4o", 2),
      llmFlow(4, "agent-a", "gpt-4o", 50),
    ]);
    expect(tinyMedian.filter((s) => s.kind === "token_spike")).toEqual([]);
  });

  it("notes the first use of each tool per instance, once", () => {
    const signals = computeExpertInfo([
      llmFlow(1, "agent-a", "gpt-4o", 10, "search_repo"),
      llmFlow(2, "agent-a", "gpt-4o", 10, "search_repo"),
      llmFlow(3, "agent-a", "gpt-4o", 10, "delete_repo"),
    ]);
    const firsts = signals.filter((s) => s.kind === "tool_first_use");
    expect(firsts.map((s) => s.seq)).toEqual([1, 3]);
    expect(firsts[0].message).toContain("search_repo");
    expect(firsts[1].message).toContain("delete_repo");
  });
});
