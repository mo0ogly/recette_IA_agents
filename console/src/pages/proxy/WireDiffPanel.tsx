/**
 * WireDiffPanel -- side-by-side pretty-JSON line diff of the selected flow vs
 * a compared one (extracted from WirePanel to keep that file under the
 * 800-line guard). The rows are computed by the parent via `lineDiff` (pure);
 * this component only renders them. Pure display: no state, no fetch.
 */

import type { JSX } from "react";
import type { WireFlow } from "../../types/platform";
import type { DiffRow } from "./diff";

export default function WireDiffPanel({
  selected,
  compareFlow,
  rows,
  onClear,
}: {
  /** The reference flow (left side of the diff header). */
  selected: WireFlow;
  /** The flow being compared against (right side). */
  compareFlow: WireFlow;
  /** Precomputed line-diff rows (parent-owned, deterministic). */
  rows: DiffRow[];
  /** Dismiss the comparison. */
  onClear: () => void;
}): JSX.Element {
  return (
    <div className="proxy-wire-diff" data-testid="wire-diff">
      <div className="proxy-wire-diff-head">
        <span>
          diff: #{selected.seq} vs #{compareFlow.seq}
        </span>
        <button type="button" className="proxy-export" data-testid="wire-diff-clear" onClick={onClear}>
          X
        </button>
      </div>
      <table className="proxy-wire-diff-table">
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="proxy-wire-diff-row" data-kind={row.kind}>
              <td className="proxy-wire-diff-cell" data-side="left">
                {row.left}
              </td>
              <td className="proxy-wire-diff-cell" data-side="right">
                {row.right}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
