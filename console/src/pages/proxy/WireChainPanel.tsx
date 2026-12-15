/**
 * WireChainPanel — the inter-agent chain view ("Follow agent chain").
 *
 * A collapsible rendering of the multi-agent chain reconstructed by
 * wireAgentChain.ts from the currently visible flows, in TWO modes:
 *  - session (default): the per-session follow-stream — adjacency in capture
 *    order; what one request's journey looked like inside its session.
 *  - flotte (fleet): the cross-session thread — each handoff absorbs the tool
 *    work of the RECEIVING AGENT wherever its sessions live, so a chain spanning
 *    two real agents (two session ids) still reads end to end. Each hop shows
 *    the session it was sent from and the sessions the receiver worked in.
 * A chain with a refused hop says so in the header — the one-line verdict an
 * auditor scans first. Clickable hops open the flow they are anchored on.
 * Read-only, theme tokens only.
 */

import { useMemo, useState, type JSX } from "react";
import type { WireFlow } from "../../types/platform";
import { sessionId } from "./wireLayers";
import {
  buildAgentChain,
  buildFleetChain,
  chainAgents,
  chainHasRefusal,
  type ChainHop,
  type FleetHop,
} from "./wireAgentChain";

const _cell = { padding: "0.15rem 0.5rem", fontSize: "0.76rem" } as const;
const _muted = { color: "var(--color-text-muted)" } as const;

function hopCells(hop: ChainHop | FleetHop): { tools: string; tokens: string; sessions: string } {
  const tools = hop.tools.length > 0 ? `outils: ${hop.tools.join(", ")}` : "";
  const tokens = hop.outputTokens !== null ? ` — ${hop.outputTokens} tokens` : "";
  const sessions =
    "sessionFrom" in hop
      ? `de ${hop.sessionFrom ?? "?"}${
          hop.sessionsTo.length > 0 ? ` -> travail en ${hop.sessionsTo.join(", ")}` : ""
        }`
      : "";
  return { tools, tokens, sessions };
}

export default function WireChainPanel({
  flows,
  onPick,
}: {
  flows: WireFlow[];
  /** Open the flow a hop is anchored on (selection in the parent panel). */
  onPick: (seq: number) => void;
}): JSX.Element | null {
  // Fleet mode only pays off when the capture carries handoffs at all; the
  // empty-chain early return below still hides the panel entirely.
  const [mode, setMode] = useState<"session" | "fleet">("session");

  const hops = useMemo(
    () =>
      mode === "fleet"
        ? buildFleetChain(flows, (f) => sessionId(f))
        : buildAgentChain(flows),
    [flows, mode],
  );
  if (hops.length === 0) return null;
  const agents = chainAgents(hops);
  const broken = chainHasRefusal(hops);
  return (
    <details className="wire-stats" data-testid="wire-chain">
      <summary>
        Chaine inter-agents — {hops.length} saut(s), {agents.length} agent(s)
        {broken ? " — CHAINE INTERROMPUE" : ""}
      </summary>
      <div className="wire-chain-modes" role="group" aria-label="Mode de la chaine">
        <button
          type="button"
          data-testid="wire-chain-mode-session"
          data-active={mode === "session"}
          onClick={() => setMode("session")}
        >
          par session
        </button>
        <button
          type="button"
          data-testid="wire-chain-mode-fleet"
          data-active={mode === "fleet"}
          onClick={() => setMode("fleet")}
        >
          flotte (cross-session)
        </button>
      </div>
      <table style={{ borderCollapse: "collapse", width: "100%", margin: "0.4rem 0" }}>
        <tbody>
          {hops.map((hop) => {
            const { tools, tokens, sessions } = hopCells(hop);
            return (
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
                  {tools !== ""
                    ? tools
                    : hop.kind === "handoff"
                      ? "(transfert direct)"
                      : ""}
                  {tokens}
                  {sessions !== "" ? ` — ${sessions}` : ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p style={{ ..._cell, ..._muted, margin: "0.2rem 0 0.4rem" }}>
        Effectif suivi : {agents.join(" -> ")}
      </p>
    </details>
  );
}
