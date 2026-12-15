/**
 * WireTopologyView — the live network map (SVG) over the captured flows.
 *
 * A radial layout around the busiest agent: the agents on the inner ring,
 * their targets (servers) and brains (LLM) on the outer ring, edge thickness
 * = volume, dashed red = failures, amber = inter-agent handoff edge. Clicking
 * an edge narrows the parent panel to that pair (host + instance clauses the
 * display filter already supports). Clicking a node selects its busiest edge.
 * Read-only, theme tokens only, pure layout over the pure model (I4).
 */

import { useMemo, type JSX } from "react";
import type { WireFlow } from "../../types/platform";
import { buildTopology, type Topology } from "./wireTopology";

/* Radial layout constants (SVG user units). */
const W = 640;
const H = 420;
const CX = W / 2;
const CY = H / 2;
const INNER_R = 110;
const OUTER_R = 185;

function polar(cx: number, cy: number, r: number, angle: number): { x: number; y: number } {
  return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
}

/** Edge stroke width from volume: 1px base, +1 per extra flow, capped. */
function edgeWidth(flows: number): number {
  return Math.min(1 + (flows - 1) * 1.2, 5);
}

export default function WireTopologyView({
  flows,
  onPickEdge,
}: {
  flows: WireFlow[];
  /** Narrow the parent panel to this edge's pair (host + instance clauses). */
  onPickEdge: (host: string | null, instanceId: string | null) => void;
}): JSX.Element | null {
  const topo: Topology = useMemo(() => buildTopology(flows), [flows]);
  if (topo.nodes.length === 0) return null;

  const agents = topo.nodes.filter((n) => n.kind === "agent");
  const others = topo.nodes.filter((n) => n.kind !== "agent");
  const hub = agents[0] ?? topo.nodes[0];
  const spokes = [...agents.slice(1), ...others];

  const pos = new Map<string, { x: number; y: number }>();
  pos.set(hub.id, { x: CX, y: CY });
  spokes.forEach((n, i) => {
    const angle = (2 * Math.PI * i) / Math.max(spokes.length, 1) - Math.PI / 2;
    const ring = n.kind === "agent" ? INNER_R : OUTER_R;
    pos.set(n.id, polar(CX, CY, ring, angle));
  });

  return (
    <div className="wire-topo" data-testid="wire-topology">
      <div className="wire-seq-head">
        Topologie reseau — {topo.nodes.length} nœud(s), {topo.edges.length} lien(s) — epaisseur
        = volume, pointille rouge = echec, ambre = handoff — cliquer un lien filtre la liste
      </div>
      <div className="wire-topo-scroll">
        <svg
          width={W}
          height={H}
          role="img"
          aria-label="Carte reseau des echanges agents-serveurs"
          data-testid="wire-topology-svg"
        >
          <defs>
            <marker
              id="wire-topo-arrowhead"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="4"
              orient="auto"
            >
              <path d="M0,0 L8,4 L0,8 z" className="wire-topo-arrowhead" />
            </marker>
          </defs>

          {/* Edges (behind the nodes). */}
          {topo.edges.map((e) => {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (a === undefined || b === undefined) return null;
            return (
              <g
                key={`${e.from}->${e.to}`}
                data-testid={`wire-topo-edge-${e.from}-${e.to}`}
                onClick={() => onPickEdge(e.host, e.instanceId)}
              >
                <title>
                  {e.from} -&gt; {e.to} : {e.flows} flux{e.fails > 0 ? `, ${e.fails} echec(s)` : ""}
                  {e.handoff ? " (handoff)" : ""}
                </title>
                <line
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  className="wire-topo-edge"
                  data-handoff={e.handoff}
                  data-failed={e.fails > 0}
                  strokeWidth={edgeWidth(e.flows)}
                  markerEnd="url(#wire-topo-arrowhead)"
                />
                {e.flows > 1 && (
                  <text
                    x={(a.x + b.x) / 2}
                    y={(a.y + b.y) / 2 - 4}
                    textAnchor="middle"
                    className="wire-topo-edge-count"
                  >
                    {e.flows}
                  </text>
                )}
              </g>
            );
          })}

          {/* Nodes on top. */}
          {topo.nodes.map((n) => {
            const p = pos.get(n.id);
            if (p === undefined) return null;
            return (
              <g key={n.id} data-testid={`wire-topo-node-${n.id}`}>
                <title>
                  {n.id} : {n.flows} flux{n.fails > 0 ? `, ${n.fails} echec(s)` : ""}
                </title>
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={n.id === hub.id ? 26 : 20}
                  className="wire-topo-node"
                  data-kind={n.kind}
                  data-failed={n.fails > 0}
                />
                <text x={p.x} y={p.y + 4} textAnchor="middle" className="wire-topo-node-text">
                  {n.id.length > 14 ? `${n.id.slice(0, 13)}…` : n.id}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
