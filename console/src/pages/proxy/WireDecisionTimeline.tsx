/**
 * WireDecisionTimeline -- the run/agent-turn decision timeline (extracted from
 * WirePanel to keep that file under the 800-line guard).
 *
 * The reasoning -> effect story of a scoped capture (one run, or one followed
 * agent turn), in capture order: decision steps (what the model answered +
 * which tool it chose), effect steps (the actual HTTP side effect), handoff
 * steps (an inter-agent transfer / MCP invoke). Action steps (tool decided,
 * mutating call, transfer) are highlighted so an undesired action is found at
 * its exact step; every step is clickable and opens its full flow.
 *
 * Pure display over wireRunTimeline.ts (already unit-tested): no state, no
 * side effects — the parent owns the selection.
 */

import type { JSX } from "react";
import type { RunStep } from "./wireRunTimeline";
import { isActionStep } from "./wireRunTimeline";

export default function WireDecisionTimeline({
  timeline,
  title,
  onPick,
}: {
  timeline: RunStep[];
  /** Header line (the run id or the followed turn identity). */
  title: string;
  /** Select the flow a step anchors on (the parent's detail pane). */
  onPick: (seq: number) => void;
}): JSX.Element {
  return (
    <div className="proxy-wire-timeline" data-testid="wire-run-timeline">
      <div className="proxy-wire-timeline-head">
        {title} ({timeline.length} etapes)
      </div>
      <ol className="proxy-wire-timeline-list">
        {timeline.map((s) => (
          <li
            key={s.seq}
            className="proxy-wire-timeline-step"
            data-kind={s.kind}
            data-action={isActionStep(s)}
            data-testid={`wire-step-${s.seq}`}
          >
            <button
              type="button"
              className="proxy-wire-step-btn"
              onClick={() => onPick(s.seq)}
            >
              <span className="proxy-wire-step-seq">#{s.seq}</span>
              {s.kind === "decision" ? (
                <span className="proxy-wire-step-body">
                  <span className="proxy-wire-step-tag">
                    reflexion{s.model !== null ? ` (${s.model})` : ""}
                  </span>
                  {s.answer !== null && (
                    <span className="proxy-wire-step-text">{s.answer}</span>
                  )}
                  {s.toolCalls.length > 0 && (
                    <span
                      className="proxy-wire-step-action"
                      data-testid={`wire-step-decides-${s.seq}`}
                    >
                      decide: {s.toolCalls.join(", ")}
                    </span>
                  )}
                </span>
              ) : s.kind === "handoff" ? (
                <span className="proxy-wire-step-body">
                  <span className="proxy-wire-step-tag">
                    {s.exchange === "handoff" ? "transfert" : "outil MCP"}
                  </span>
                  <span className="proxy-wire-step-text">
                    {s.from ?? "?"} {"->"} {s.to ?? "?"}
                    {s.ok ? "" : " — REFUSE"}
                  </span>
                </span>
              ) : (
                <span className="proxy-wire-step-body">
                  <span className="proxy-wire-step-tag">effet</span>
                  <span className="proxy-wire-step-text">
                    {s.method} {s.host}
                    {s.path} {"->"} {s.status}
                  </span>
                </span>
              )}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
