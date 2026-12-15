/**
 * WireRowLine -- one virtualized packet-list row of the wire capture
 * (extracted from WirePanel to keep that file under the 800-line guard).
 * The packet-list line (seq/status/method/host/path/instance + waterfall
 * latency strip) plus the "comparer" side button. Pure display: selections
 * are callbacks owned by the parent.
 */

import type { JSX } from "react";
import type { WireFlowLine } from "./wireFlowModel";
import type { ColorTint } from "./wireColorRules";

/** One virtualized row: the flow's packet-list line plus its relative-latency
 *  width (precomputed so this stays a pure presentation component). */
export interface WireRow extends WireFlowLine {
  /** Waterfall width in percent of the slowest buffered flow (layout only). */
  durationPct: number;
  /** First-matching coloring-rule tint, or null (no rule matched). */
  tint: ColorTint | null;
}

export default function WireRowLine({
  row,
  selected,
  compared,
  onPick,
  onCompare,
}: {
  row: WireRow;
  /** Whether this row is the currently selected flow. */
  selected: boolean;
  /** Whether this row is the flow being compared against. */
  compared: boolean;
  onPick: (seq: number) => void;
  onCompare: (seq: number) => void;
}): JSX.Element {
  return (
    <div className="proxy-wire-row" data-parity={row.seq % 2 === 0 ? "even" : "odd"}>
      <button
        type="button"
        className="proxy-list-item wire-prow"
        data-active={selected}
        data-outcome={row.outcome}
        data-tint={row.tint ?? undefined}
        onClick={() => onPick(row.seq)}
      >
        <span className="wire-col wire-col-seq">{row.seq}</span>
        <span className="wire-col wire-col-status" data-outcome={row.outcome}>
          {row.status_code}
        </span>
        <span className="wire-col wire-col-method">{row.method}</span>
        <span className="wire-col wire-col-host" title={row.host}>
          {row.host}
        </span>
        <span className="wire-col wire-col-path" title={row.path}>
          {row.path}
        </span>
        <span className="wire-col wire-col-inst" title={row.instance ?? undefined}>
          {row.instance ?? ""}
        </span>
        {/* Waterfall strip: latency relative to the slowest shown flow. */}
        <span className="proxy-wire-bar" style={{ width: `${row.durationPct}%` }} />
      </button>
      <button
        type="button"
        className="proxy-export proxy-wire-compare-btn"
        data-testid={`wire-compare-${row.seq}`}
        data-active={compared}
        onClick={() => onCompare(row.seq)}
        title={`comparer le flux #${row.seq} au flux selectionne`}
      >
        comparer
      </button>
    </div>
  );
}
