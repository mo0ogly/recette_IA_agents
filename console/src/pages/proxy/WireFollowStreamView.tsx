/**
 * WireFollowStreamView — the continuous transcript of a followed conversation
 * (the Follow-TCP-Stream reading of the capture).
 *
 * Renders the pure model (wireFollowStream.ts) as stacked, color-coded blocks:
 * the LLM's reasoning (accent), the server's answers (default), inter-agent
 * transfers (amber, REFUSE in red). Each block is clickable — it selects the
 * anchor flow so the existing detail pane shows the dissected layers. Scope:
 * the followed session (and optionally instance) when set, else the whole
 * visible buffer. Read-only, theme tokens only.
 */

import { useMemo, type JSX } from "react";
import type { WireFlow } from "../../types/platform";
import { buildFollowStream, scopeForStream } from "./wireFollowStream";

export default function WireFollowStreamView({
  flows,
  sessionId,
  instanceId,
  onPick,
  selectedSeq,
}: {
  flows: WireFlow[];
  /** Followed session (URL clause); null = whole buffer. */
  sessionId: string | null;
  /** Followed instance inside the session; null = whole session. */
  instanceId: string | null;
  /** Select the flow a block anchors on (detail pane). */
  onPick: (seq: number) => void;
  selectedSeq: number | null;
}): JSX.Element | null {
  const scoped = useMemo(
    () => scopeForStream(flows, sessionId, instanceId),
    [flows, sessionId, instanceId],
  );
  const stream = useMemo(() => buildFollowStream(scoped), [scoped]);
  if (stream.blocks.length === 0) return null;

  return (
    <div className="wire-follow" data-testid="wire-follow-stream">
      <div className="wire-seq-head">
        Follow stream{stream.sessionId !== null ? ` — session ${stream.sessionId}` : ""} —{" "}
        {stream.blocks.length} bloc(s), lecture continue — cliquer un bloc ouvre le flux
      </div>
      <div className="wire-follow-body">
        {stream.blocks.map((b) => (
          <button
            key={b.seq}
            type="button"
            className="wire-follow-block"
            data-speaker={b.speaker}
            data-failed={b.failed}
            data-selected={b.seq === selectedSeq}
            data-testid={`wire-follow-block-${b.seq}`}
            onClick={() => onPick(b.seq)}
          >
            <span className="wire-follow-head">
              <span className="wire-follow-who">#{b.seq} {b.who}</span>
              <span className="wire-follow-title">{b.title}</span>
              {b.tokens !== null && (b.tokens.input !== null || b.tokens.output !== null) && (
                <span className="wire-follow-tokens">
                  {b.tokens.input ?? "?"}/{b.tokens.output ?? "?"} tok
                </span>
              )}
            </span>
            <pre className="wire-follow-text">{b.body}</pre>
          </button>
        ))}
      </div>
    </div>
  );
}
