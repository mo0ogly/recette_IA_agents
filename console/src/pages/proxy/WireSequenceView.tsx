/**
 * WireSequenceView — the live sequence-diagram view over captured agent flows
 * (the Wireshark "Flow Graph" reading of the buffer).
 *
 * Renders the pure model (wireSequence.ts) as a lightweight SVG: one lifeline
 * column per participant (agents first, then servers, then LLM brains), one
 * arrow per message, colored by kind (reflexion = accent, request = default,
 * handoff = highlighted, failure = red + dashed). Clicking an arrow selects
 * the underlying flow (onPick(seq)) — the existing detail pane then shows the
 * dissected layers, exactly like clicking a packet row.
 *
 * Pure display over the model (I4): no clock, no I/O; the layout is a pure
 * function of the diagram. Theme tokens only (R10/R16: no raw colors). A
 * capture without participants renders nothing (null) — the panel hides.
 */

import { useMemo, type JSX } from "react";
import type { WireFlow } from "../../types/platform";
import { buildSequence, toMermaidSequence, type SequenceDiagram, type SequenceMsg } from "./wireSequence";
import { downloadFile } from "./proxyExport";

/* Layout constants (SVG user units). Compact so ~30 messages stay readable
   without scrolling; the container scrolls vertically beyond that. */
const COL_W = 150;
const ROW_H = 34;
const TOP_H = 44;
const PAD_X = 24;
const LIFELINE_TOP = TOP_H - 12;

/** Shorten a lifeline label the way Wireshark truncates columns. */
function label(id: string): string {
  return id.length > 18 ? `${id.slice(0, 17)}…` : id;
}

function shortLabel(msg: SequenceMsg): string {
  const base = msg.label.length > 30 ? `${msg.label.slice(0, 29)}…` : msg.label;
  const tok =
    msg.tokens !== null && (msg.tokens.input !== null || msg.tokens.output !== null)
      ? ` · ${msg.tokens.input ?? "?"}/${msg.tokens.output ?? "?"} tok`
      : "";
  return `${base}${tok}`;
}

/** Data-* attributes per message kind: the CSS drives color via tokens. */
function kindAttr(kind: SequenceMsg["kind"]): string {
  return kind; // think | request | handoff | tool_invoke
}

export default function WireSequenceView({
  flows,
  onPick,
  selectedSeq,
}: {
  flows: WireFlow[];
  /** Select the flow an arrow anchors on (the parent's detail pane). */
  onPick: (seq: number) => void;
  /** Currently selected flow (highlight its arrow). */
  selectedSeq: number | null;
}): JSX.Element | null {
  const diagram: SequenceDiagram = useMemo(() => buildSequence(flows), [flows]);
  if (diagram.participants.length === 0 || diagram.messages.length === 0) {
    return null;
  }

  const colIndex = new Map<string, number>();
  diagram.participants.forEach((p, i) => colIndex.set(p.id, i));
  const width = Math.max(diagram.participants.length * COL_W + PAD_X * 2, 320);
  const height = TOP_H + diagram.messages.length * ROW_H + 12;

  const xOf = (id: string): number => {
    const i = colIndex.get(id) ?? 0;
    return PAD_X + i * COL_W + COL_W / 2;
  };

  return (
    <div className="wire-seq" data-testid="wire-sequence">
      <div className="wire-seq-head">
        <span>
          Sequence — {diagram.participants.length} participant(s), {diagram.messages.length}{" "}
          message(s) — cliquer une fleche pour ouvrir le flux
        </span>
        {/* Shareable text snapshot of the CURRENT view (Mermaid renders in
            docs, tickets, MR descriptions). Same buffer, static form. */}
        <button
          type="button"
          className="proxy-export"
          data-testid="wire-seq-mermaid"
          onClick={() =>
            downloadFile(
              toMermaidSequence(diagram),
              "sequence.mmd",
              "text/plain;charset=utf-8",
            )
          }
        >
          Copier Mermaid
        </button>
      </div>
      <div className="wire-seq-scroll">
        <svg
          width={width}
          height={height}
          role="img"
          aria-label="Diagramme de sequence des echanges agents-serveurs"
          data-testid="wire-sequence-svg"
        >
          {/* Lifelines: vertical dashed line per participant + header box. */}
          {diagram.participants.map((p, i) => {
            const x = PAD_X + i * COL_W + COL_W / 2;
            return (
              <g key={p.id} data-testid={`wire-seq-participant-${p.id}`}>
                <line
                  x1={x}
                  y1={LIFELINE_TOP}
                  x2={x}
                  y2={height - 8}
                  className="wire-seq-lifeline"
                  data-kind={p.kind}
                />
                <rect
                  x={x - COL_W / 2 + 8}
                  y={6}
                  width={COL_W - 16}
                  height={24}
                  rx={5}
                  className="wire-seq-head-box"
                  data-kind={p.kind}
                />
                <text x={x} y={22} textAnchor="middle" className="wire-seq-head-text">
                  {label(p.id)}
                </text>
              </g>
            );
          })}

          {/* Messages: one arrow per flow, in capture order. */}
          {diagram.messages.map((m, row) => {
            const y = TOP_H + row * ROW_H;
            const x1 = xOf(m.from);
            const x2 = xOf(m.to);
            const dx = x2 > x1 ? -8 : 8; // leave room for the arrowhead
            const selected = m.seq === selectedSeq;
            const left = Math.min(x1, x2);
            return (
              <g
                key={m.seq}
                data-testid={`wire-seq-msg-${m.seq}`}
                data-kind={kindAttr(m.kind)}
                className={selected ? "wire-seq-msg wire-seq-msg-selected" : "wire-seq-msg"}
              >
                <title>
                  #{m.seq} {m.from} -&gt; {m.to} [{m.status}]
                </title>
                <line
                  x1={x1}
                  y1={y}
                  x2={x2 + dx}
                  y2={y}
                  className="wire-seq-arrow"
                  data-kind={kindAttr(m.kind)}
                  data-ok={m.ok}
                  markerEnd="url(#wire-seq-arrowhead)"
                />
                <text
                  x={(x1 + x2) / 2}
                  y={y - 5}
                  textAnchor="middle"
                  className="wire-seq-msg-label"
                  data-kind={kindAttr(m.kind)}
                >
                  {shortLabel(m)}
                </text>
                {/* Invisible wide hitbox: the whole row is clickable. */}
                <rect
                  x={left}
                  y={y - ROW_H / 2}
                  width={Math.abs(x2 - x1) || COL_W}
                  height={ROW_H}
                  fill="transparent"
                  onClick={() => onPick(m.seq)}
                />
                {selected && (
                  <rect
                    x={left}
                    y={y - ROW_H / 2 + 2}
                    width={Math.abs(x2 - x1) || COL_W}
                    height={ROW_H - 4}
                    className="wire-seq-selected-box"
                    pointerEvents="none"
                  />
                )}
              </g>
            );
          })}

          {/* Arrowhead marker (defined once, referenced by every arrow). */}
          <defs>
            <marker
              id="wire-seq-arrowhead"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="4"
              orient="auto"
            >
              <path d="M0,0 L8,4 L0,8 z" className="wire-seq-arrowhead" />
            </marker>
          </defs>
        </svg>
      </div>
    </div>
  );
}
