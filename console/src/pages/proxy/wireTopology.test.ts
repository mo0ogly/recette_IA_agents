/**
 * Unit tests for the live topology model (wireTopology.ts).
 *
 * Fixtures: one LLM round-trip, two plain requests (one failing), one handoff,
 * one MCP invoke — the five edge shapes. Pure functions over literal flows.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { buildTopology } from "./wireTopology";

function flow(partial: Partial<WireFlow> & object): WireFlow {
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
  } as WireFlow;
}

describe("buildTopology", () => {
  it("maps agents, servers and LLM brains as nodes with volume + failures", () => {
    const t = buildTopology([
      flow({ ...({ instance_id: "a" } as object) }),
      flow({ ...({ instance_id: "a" } as object), status_code: 500, ok: false }),
      flow({ ...({ instance_id: "b" } as object), host: "mcp.lab.local", path: "/mcp" }),
    ]);
    const a = t.nodes.find((n) => n.id === "a");
    const gh = t.nodes.find((n) => n.id === "api.github.com");
    expect(a).toMatchObject({ kind: "agent", flows: 2, fails: 0 });
    expect(gh).toMatchObject({ kind: "server", flows: 2, fails: 1 });
  });

  it("weights edges by volume and flags failures + shapes", () => {
    const t = buildTopology([
      flow({ ...({ instance_id: "a" } as object), host: "api.openai.com", path: "/v1/chat/completions", request_body: JSON.stringify({ model: "m", messages: [] }) }),
      flow({ ...({ instance_id: "a" } as object), status_code: 500, ok: false }),
      flow({
        ...({ instance_id: "a" } as object),
        request_body: JSON.stringify({ action_type: "handoff", from_agent: "a", to_agent: "b" }),
        response_body: JSON.stringify({ status: "transferred", transfer_id: "ho_1" }),
      }),
    ]);
    const llmEdge = t.edges.find((e) => e.to === "llm-openai");
    expect(llmEdge).toMatchObject({ from: "a", flows: 1, think: true, handoff: false });
    const effectEdge = t.edges.find((e) => e.to === "api.github.com");
    expect(effectEdge).toMatchObject({ flows: 1, fails: 1, think: false });
    const handoffEdge = t.edges.find((e) => e.to === "b");
    expect(handoffEdge).toMatchObject({ handoff: true, fails: 0 });
  });

  it("carries the filter deep-link data (instance + host) on each edge", () => {
    const t = buildTopology([
      flow({ ...({ instance_id: "triage" } as object), host: "api.github.com" }),
    ]);
    expect(t.edges[0]).toMatchObject({ instanceId: "triage", host: "api.github.com" });
  });

  it("orders nodes agents-first and edges by volume (deterministic)", () => {
    const flows = [
      flow({ ...({ instance_id: "b" } as object) }),
      flow({ ...({ instance_id: "a" } as object) }),
      flow({ ...({ instance_id: "a" } as object) }),
    ];
    const t1 = buildTopology(flows);
    const t2 = buildTopology(flows);
    expect(t1).toEqual(t2);
    expect(t1.nodes[0].kind).toBe("agent");
    expect(t1.nodes[0].flows).toBeGreaterThanOrEqual(t1.nodes[1].flows);
  });

  it("returns an empty topology for an empty capture", () => {
    expect(buildTopology([])).toEqual({ nodes: [], edges: [] });
  });
});
