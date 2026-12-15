/**
 * WireFlowDetail -- the right-pane dissected view of ONE selected wire flow
 * (extracted from WirePanel to keep that file under the 800-line guard).
 *
 * A definition list of everything the platform knows about the exchange:
 * the L8 semantic decode (WireLlmDetail), the L3/L4-TLS-HTTP-timing layers
 * (WireLayersView), the follow-turn deep-link (session+instance clauses),
 * copy-as-curl, the request line/status/latency/content-type, and both
 * bodies (pretty-print toggle + truncation markers). Pure display: every
 * callback is owned by the parent, no state, no fetch.
 */

import type { JSX } from "react";
import { byteLen } from "./proxyExport";
import { wireFlowToCurl } from "./curl";
import { instanceId as flowInstanceId, sessionId as flowSessionId } from "./wireLayers";
import { explainFlow, explainFlowText } from "./wireExplain";
import type { WireFlow } from "../../types/platform";
import WireLayersView from "./WireLayersView";
import WireLlmDetail from "./WireLlmDetail";
import type { LlmExchange } from "./wireLlmDecode";

/** Reading-order tag colors (theme tokens only, no raw palette). */
const _TAG_COLOR: Record<string, string> = {
  acteur: "var(--color-accent)",
  decision: "var(--badge-amber-fg, var(--color-text-muted))",
  transfert: "var(--badge-red-fg, var(--color-text-muted))",
  reseau: "var(--color-text-muted)",
};

/** Render a body for display: pretty-print valid JSON when requested, else raw.
 *  Pure (no clock, no I/O); non-JSON falls back to the raw text. */
function renderBody(body: string, pretty: boolean): string {
  if (!pretty) return body;
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body; // not JSON -> raw
  }
}

const WIRE_TRUNCATION_MARKER = "...[truncated]"; // appended by wire.py _clamp_body

/** One body section: sized, truncation-flagged, pretty-printable. */
function BodySection({
  label,
  body,
  pretty,
  testid,
}: {
  label: string;
  body: string;
  pretty: boolean;
  testid: string;
}): JSX.Element {
  return (
    <>
      <dt>
        {label}
        <span className="proxy-wire-size">
          {" "}
          {byteLen(body)} o
          {body.endsWith(WIRE_TRUNCATION_MARKER) && <span data-testid={`${testid}-truncated`}> (tronque)</span>}
        </span>
      </dt>
      <dd>
        <pre className="proxy-wire-body">{renderBody(body, pretty) || "(vide)"}</pre>
      </dd>
    </>
  );
}

export default function WireFlowDetail({
  flow,
  llm,
  pretty,
  onTogglePretty,
  onFollowTurn,
}: {
  flow: WireFlow;
  /** The L8 decode of the flow (null when it is not an LLM call). */
  llm: LlmExchange | null;
  /** Pretty-print JSON bodies instead of raw. */
  pretty: boolean;
  onTogglePretty: () => void;
  /** Follow this flow's agent turn (session + instance URL clauses). */
  onFollowTurn: (session: string | null, instance: string | null) => void;
}): JSX.Element {
  const sid = flowSessionId(flow);
  const iid = flowInstanceId(flow);
  return (
    <dl className="proxy-wire-kv" data-testid="wire-detail">
      {llm !== null && (
        <>
          <dt>LLM</dt>
          <dd>
            <WireLlmDetail llm={llm} />
          </dd>
        </>
      )}
      <dt>lecture</dt>
      <dd>
        {/* Deterministic plain-language reading of the dissected layers
            (wireExplain.ts, I4-safe: display/report only, never an input of
            the judge). The copy button hands the text to a report. */}
        <div className="wire-explain" data-testid="wire-explain">
          {explainFlow(flow).map((line, i) => (
            <p key={i} className="wire-explain-line">
              <span className="wire-explain-tag" style={{ color: _TAG_COLOR[line.tag] }}>
                {line.tag}
              </span>{" "}
              {line.text}
            </p>
          ))}
        </div>
        <button
          type="button"
          className="proxy-export"
          data-testid="wire-explain-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(explainFlowText(flow));
          }}
        >
          Copier le resume
        </button>
      </dd>
      <dt>reseau</dt>
      <dd>
        <WireLayersView flow={flow} />
      </dd>
      {(sid !== null || iid !== null) && (
        <>
          <dt>suivre</dt>
          <dd>
            <button
              type="button"
              className="proxy-export"
              data-testid="wire-follow-turn"
              onClick={() => onFollowTurn(sid, iid)}
            >
              Suivre ce tour d'agent
            </button>
          </dd>
        </>
      )}
      <dt>replay</dt>
      <dd>
        <button
          type="button"
          className="proxy-export"
          data-testid="wire-copy-curl"
          onClick={() => {
            void navigator.clipboard?.writeText(
              // Rebuilt here to keep the parent lean; same bytes as before.
              wireFlowToCurl(flow),
            );
          }}
        >
          Copy curl
        </button>
      </dd>
      <dt>requete</dt>
      <dd>
        {flow.method} {flow.scheme}://{flow.host}:{flow.port}
        {flow.path}
      </dd>
      <dt>statut</dt>
      <dd>{flow.status_code}</dd>
      {flow.duration_ms != null && (
        <>
          <dt>latence</dt>
          <dd data-testid="wire-duration">{flow.duration_ms} ms</dd>
        </>
      )}
      <dt>content-type</dt>
      <dd>{flow.content_type || "-"}</dd>
      <dt>affichage</dt>
      <dd>
        <button
          type="button"
          className="proxy-export"
          data-testid="wire-pretty-toggle"
          onClick={onTogglePretty}
        >
          {pretty ? "Brut" : "Pretty"}
        </button>
      </dd>
      <BodySection label="corps requete" body={flow.request_body} pretty={pretty} testid="wire-req" />
      <BodySection label="corps reponse" body={flow.response_body} pretty={pretty} testid="wire-resp" />
    </dl>
  );
}
