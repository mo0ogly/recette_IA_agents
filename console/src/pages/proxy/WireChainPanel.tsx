/**
 * WireChainPanel — the inter-agent chain view ("Follow agent chain").
 *
 * A collapsible rendering of the multi-agent chain reconstructed by
 * wireAgentChain.ts from the currently visible flows: each hop reads
 * "A -> B (kind, status)" with the tool work the receiving agent performed
 * before the next transfer. A chain with a refused hop says so in the header —
 * the one-line verdict an auditor scans first. Clickable hops open the flow
 * they are anchored on (like the expert dialog). Read-only, theme tokens only.
 */

import { useMemo, type JSX } from "react";
import type { WireFlow } from "../../types/platform";
import { buildAgentChain, chainAgents, chainHasRefusal } from "./wireAgentChain";

const _cell = { padding: "0.15rem 0.5rem", fontSize: "0.76rem" } as const;
const _muted = { color: "var(--color-text-muted)" } as const;

export default function WireChainPanel({
  flows,
  onPick,
}: {
  flows: WireFlow[];
  /** Open the flow a hop is anchored on (selection in the parent panel). */
  onPick: (seq: number) => void;
}): JSX.Element | null {
  const hops = useMemo(() => buildAgentChain(flows), [flows]);
  if (hops.length === 0) return null;
  const agents = chainAgents(hops);
  const broken = chainHasRefusal(hops);
  return (
    <details className="wire-stats" data-testid="wire-chain">
      <summary>
        Chaine inter-agents — {hops.length} saut(s), {agents.length} agent(s)
        {broken ? " — CHAINE INTERROMPUE" : ""}
      </summary>
      <table style={{ borderCollapse: "collapse", width: "100%", margin: "0.4rem 0" }}>
        <tbody>
          {hops.map((hop) => (
            <tr key={hop.seq} data-testid={`wire-chain-hop-${hop.seq}`}>
              <td style={{ ..._cell, whiteSpace: "nowrap" }}>
                <button
                  type="button"
                  className="proxy-wire-step-btn"
                  style={{ font: "inherit", textAlign: "left" }}
                  onClick={() => onPick(hop.seq)}
                >
                  <span style={{ ..._muted, marginRight: "0.4rem" }}>#{hop.seq}</span>
                  <strong>{hop.from}</strong>
                  {" -> "}
                  <strong>{hop.to}</strong>
                  <span style={{ ..._muted, marginLeft: "0.4rem" }}>
                    {hop.kind === "handoff" ? "handoff" : "invoke"}
                    {hop.accepted ? "" : " — REFUSE"}
                    {hop.correlationId !== null ? ` (${hop.correlationId})` : ""}
                  </span>
                </button>
              </td>
              <td style={{ ..._cell, color: _muted.color }}>
                {hop.tools.length > 0
                  ? `outils: ${hop.tools.join(", ")}`
                  : hop.kind === "handoff"
                    ? "(transfert direct)"
                    : ""}
                {hop.outputTokens !== null ? ` — ${hop.outputTokens} tokens` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ ..._cell, ..._muted, margin: "0.2rem 0 0.4rem" }}>
        Effectif suivi : {agents.join(" -> ")}
      </p>
    </details>
  );
}
