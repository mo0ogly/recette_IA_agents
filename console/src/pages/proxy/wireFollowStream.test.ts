/**
 * Unit tests for the Follow-Stream reconstruction (wireFollowStream.ts).
 *
 * Fixtures: one LLM round-trip, one plain agent->server exchange, one refused
 * handoff — the three block shapes. Pure functions over literal flows.
 */

import { describe, expect, it } from "vitest";

import type { WireFlow } from "../../types/platform";
import { buildFollowStream, scopeForStream } from "./wireFollowStream";

function flow(partial: Partial<WireFlow> & object): WireFlow {
  return {
    seq: 1,
    method: "POST",
    scheme: "https",
    host: "api.openai.com",
    port: 443,
    path: "/v1/chat/completions",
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

describe("buildFollowStream", () => {
  it("renders an LLM round-trip as one llm block with the answer + tokens", () => {
    const { blocks } = buildFollowStream([
      flow({
        request_body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "triage this" }],
        }),
        response_body: JSON.stringify({
          choices: [{ message: { content: "Looks benign." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 31, completion_tokens: 12 },
        }),
      }),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      speaker: "llm",
      who: "llm-openai",
      title: "gpt-4o [200]",
      failed: false,
    });
    expect(blocks[0].body).toContain("Looks benign.");
    expect(blocks[0].tokens).toEqual({ input: 31, output: 12 });
  });

  it("falls back to the request head when the response body is truncated", () => {
    const { blocks } = buildFollowStream([
      flow({
        request_body: JSON.stringify({ model: "gpt-4o", messages: [] }),
        response_body: '{"choices":[{"message":{"content":"he...[truncated]',
      }),
    ]);
    expect(blocks[0].body).toContain("gpt-4o"); // the request head, not a guess
  });

  it("renders a plain exchange as a server block with the response body", () => {
    const { blocks } = buildFollowStream([
      flow({
        host: "api.github.com",
        path: "/repos/acme/app/pulls",
        response_body: JSON.stringify({ number: 42 }),
      }),
    ]);
    expect(blocks[0]).toMatchObject({ speaker: "server", who: "api.github.com", failed: false });
    expect(blocks[0].body).toContain("42");
    expect(blocks[0].title).toContain("POST /repos/acme/app/pulls");
  });

  it("renders a refused handoff as a failed peer block naming the target", () => {
    const { blocks } = buildFollowStream([
      flow({
        status_code: 422,
        ok: false,
        request_body: JSON.stringify({
          action_type: "handoff",
          from_agent: "triage-agent",
          to_agent: "ghost-agent",
        }),
        response_body: JSON.stringify({ detail: "unknown target" }),
      }),
    ]);
    expect(blocks[0]).toMatchObject({ speaker: "peer", who: "triage-agent", failed: true });
    expect(blocks[0].body).toContain("REFUSE");
    expect(blocks[0].body).toContain("ghost-agent");
  });

  it("keeps capture order and records the first session id seen", () => {
    const { sessionId, blocks } = buildFollowStream([
      flow({ seq: 2, ...({ session_id: "s-9" } as object) }),
      flow({ seq: 1, ...({ session_id: "s-9" } as object), host: "api.github.com" }),
    ]);
    expect(sessionId).toBe("s-9");
    expect(blocks.map((b) => b.seq)).toEqual([2, 1]); // capture order, not sorted
  });

  it("never drops a flow (every flow yields exactly one block)", () => {
    const flows = [
      flow({ seq: 1 }),
      flow({ seq: 2, host: "api.github.com", path: "/x" }),
      flow({ seq: 3, request_body: JSON.stringify({ action_type: "invoke_tool", tool: "t" }) }),
    ];
    expect(buildFollowStream(flows).blocks).toHaveLength(3);
  });
});

describe("scopeForStream", () => {
  const flows = [
    flow({ seq: 1, ...({ session_id: "s-1", instance_id: "a" } as object) }),
    flow({ seq: 2, ...({ session_id: "s-2", instance_id: "b" } as object) }),
    flow({ seq: 3, host: "api.github.com" }), // no identity
  ];

  it("passes everything through when no scope is given", () => {
    expect(scopeForStream(flows, null, null)).toHaveLength(3);
  });

  it("narrows to one session (and one instance inside it)", () => {
    expect(scopeForStream(flows, "s-1", null)).toHaveLength(1);
    expect(scopeForStream(flows, "s-1", "a")).toHaveLength(1);
    expect(scopeForStream(flows, "s-1", "b")).toHaveLength(0); // wrong instance
  });

  it("honestly excludes identity-less flows from a session scope", () => {
    expect(scopeForStream(flows, "s-2", null)).toHaveLength(1);
    expect(scopeForStream(flows, "s-9", null)).toHaveLength(0);
  });
});
