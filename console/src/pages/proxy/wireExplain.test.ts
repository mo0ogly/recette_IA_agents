/**
 * wireExplain tests: the deterministic summary over fixture flows — LLM call,
 * inter-agent transfer, plain HTTP. Pure functions, no backend.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { explainFlow, explainFlowText } from "./wireExplain";

function flow(over: Partial<WireFlow> & object): WireFlow {
  return {
    seq: 1, method: "POST", scheme: "https", host: "api.openai.com", port: 443,
    path: "/v1/chat/completions", status_code: 200, ok: true,
    content_type: "application/json", request_body: "{}", response_body: "{}",
    run_id: "r1", side_effect_hash: null,
    ...over,
  } as WireFlow;
}

describe("explainFlow", () => {
  it("summarizes an LLM call: actor, decision with tokens/stop, network", () => {
    const f = flow({
      request_body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
      response_body: JSON.stringify({
        choices: [{ message: { content: "Voici l'analyse." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 31, completion_tokens: 120 },
      }),
      ...({ instance_id: "triage", session_id: "s1" } as object),
    });
    const lines = explainFlow(f);
    expect(lines.map((l) => l.tag)).toEqual(["acteur", "decision", "reseau"]);
    expect(lines[0].text).toContain("triage a envoye POST api.openai.com");
    expect(lines[0].text).toContain("session s1");
    expect(lines[1].text).toContain("gpt-4o");
    expect(lines[1].text).toContain("120 tokens en sortie");
    expect(lines[1].text).toContain("fin : stop");
    expect(lines[1].text).toContain("Voici l'analyse.");
    // No timing layer on this fixture -> the plain status line.
    expect(lines[2].text).toBe("Echange termine en 200.");
  });

  it("summarizes a refused inter-agent handoff with the transfer line", () => {
    const f = flow({
      host: "mcp.lab.local",
      path: "/mcp",
      status_code: 422,
      ok: false,
      request_body: JSON.stringify({ action_type: "handoff", from_agent: "a", to_agent: "ghost" }),
      response_body: JSON.stringify({ error: "unknown agent" }),
    });
    const lines = explainFlow(f);
    const transfer = lines.find((l) => l.tag === "transfert");
    expect(transfer).toBeDefined();
    expect(transfer?.text).toContain("a -> ghost");
    expect(transfer?.text).toContain("REFUSE");
  });

  it("clips long answers to 200 chars", () => {
    const f = flow({
      response_body: JSON.stringify({
        choices: [{ message: { content: "x".repeat(500) }, finish_reason: "stop" }],
      }),
    });
    const decision = explainFlow(f).find((l) => l.tag === "decision");
    expect(decision?.text.length).toBeLessThan(400);
    expect(decision?.text).toContain("…");
  });

  it("renders a plain HTTP flow without decision/transfer lines", () => {
    const f = flow({ host: "api.github.com", path: "/repos/acme/app/pulls", method: "GET" });
    const lines = explainFlow(f);
    expect(lines.map((l) => l.tag)).toEqual(["acteur", "reseau"]);
  });

  it("explainFlowText renders one [tag] line per line", () => {
    const text = explainFlowText(flow({}));
    expect(text).toMatch(/^\[acteur\]/m);
    expect(text.split("\n").every((l) => l.startsWith("["))).toBe(true);
  });
});
