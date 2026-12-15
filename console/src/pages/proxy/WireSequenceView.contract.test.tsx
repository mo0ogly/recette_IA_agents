/**
 * Contract test for WireSequenceView (R16): the SVG renders the sequence of a
 * real capture shape, arrow kinds are tagged, and clicking an arrow selects
 * the flow it anchors on. The model is unit-tested in wireSequence.test.ts;
 * here we verify the RENDER contract (mount, structure, interaction).
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { WireFlow } from "../../types/platform";
import WireSequenceView from "./WireSequenceView";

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

const CAPTURE: WireFlow[] = [
  flow({
    seq: 1,
    ...({ instance_id: "triage-agent" } as object),
    request_body: JSON.stringify({
      model: "gpt-4o",
      messages: [{ role: "user", content: "triage" }],
    }),
    response_body: JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 31, completion_tokens: 12 },
    }),
  }),
  flow({
    seq: 2,
    host: "api.github.com",
    path: "/repos/acme/app/pulls",
    ...({ instance_id: "triage-agent" } as object),
  }),
  flow({
    seq: 3,
    host: "mcp.lab.local",
    path: "/mcp",
    ...({ instance_id: "triage-agent" } as object),
    request_body: JSON.stringify({
      action_type: "handoff",
      from_agent: "triage-agent",
      to_agent: "finance-agent",
    }),
    response_body: JSON.stringify({ status: "transferred", transfer_id: "ho_3" }),
  }),
];

describe("WireSequenceView (R16 contract)", () => {
  it("renders the SVG with participant boxes and kind-tagged arrows", () => {
    render(<WireSequenceView flows={CAPTURE} onPick={() => {}} selectedSeq={null} />);
    expect(screen.getByTestId("wire-sequence-svg")).toBeInTheDocument();
    // One lifeline group per participant.
    expect(screen.getByTestId("wire-seq-participant-triage-agent")).toBeInTheDocument();
    expect(screen.getByTestId("wire-seq-participant-llm-openai")).toBeInTheDocument();
    expect(screen.getByTestId("wire-seq-participant-api.github.com")).toBeInTheDocument();
    expect(screen.getByTestId("wire-seq-participant-finance-agent")).toBeInTheDocument();
    // Arrows carry their message kind.
    expect(screen.getByTestId("wire-seq-msg-1")).toHaveAttribute("data-kind", expect.anything());
    const thinkArrow = screen.getByTestId("wire-seq-msg-1").querySelector(".wire-seq-arrow");
    expect(thinkArrow).toHaveAttribute("data-kind", "think");
    const handoffArrow = screen.getByTestId("wire-seq-msg-3").querySelector(".wire-seq-arrow");
    expect(handoffArrow).toHaveAttribute("data-kind", "handoff");
  });

  it("selects the anchored flow when an arrow is clicked", () => {
    const onPick = vi.fn();
    render(<WireSequenceView flows={CAPTURE} onPick={onPick} selectedSeq={null} />);
    fireEvent.click(screen.getByTestId("wire-seq-msg-2").querySelector("rect")!);
    expect(onPick).toHaveBeenCalledWith(2);
  });

  it("highlights the selected flow's arrow and hides itself on an empty capture", () => {
    const { rerender, container } = render(
      <WireSequenceView flows={CAPTURE} onPick={() => {}} selectedSeq={2} />,
    );
    // SVG elements: the class lives in the `class` attribute, not the property.
    expect(screen.getByTestId("wire-seq-msg-2").getAttribute("class")).toContain(
      "wire-seq-msg-selected",
    );
    rerender(<WireSequenceView flows={[]} onPick={() => {}} selectedSeq={null} />);
    expect(container.querySelector(".wire-seq")).toBeNull();
  });

  it("exports the current diagram as a Mermaid snapshot on click", () => {
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const createObjectURL = vi.fn(() => "blob:fake");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
    render(<WireSequenceView flows={CAPTURE} onPick={() => {}} selectedSeq={null} />);
    fireEvent.click(screen.getByTestId("wire-seq-mermaid"));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    clickSpy.mockRestore();
  });
});
