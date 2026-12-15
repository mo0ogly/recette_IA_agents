/**
 * WireLlmDetail -- the L8 semantic decode block of the selected flow
 * (extracted from WirePanel to keep that file under the 800-line guard).
 *
 * Shows what the model was told and what it decided: provider + model, the
 * prompt messages, the tools offered vs invoked, the answer, the token usage
 * and the stop reason. Pure display over the already-computed LlmExchange
 * (decodeLlmFlow, unit-tested) -- no state, no fetch, no side effects.
 */

import type { JSX } from "react";
import type { LlmExchange } from "./wireLlmDecode";

export default function WireLlmDetail({ llm }: { llm: LlmExchange }): JSX.Element {
  return (
    <div className="proxy-wire-llm" data-testid="wire-llm-decode">
      <div className="proxy-wire-llm-head">
        {llm.provider}
        {llm.model !== null ? " (" + llm.model + ")" : ""}
      </div>
      {llm.messages.length > 0 && (
        <ol className="proxy-wire-llm-msgs">
          {llm.messages.map((m, i) => (
            <li key={i}>
              <span className="proxy-wire-llm-role">{m.role}</span>
              <span className="proxy-wire-llm-text">{m.text}</span>
            </li>
          ))}
        </ol>
      )}
      {llm.tools.length > 0 && (
        <div data-testid="wire-llm-tools">tools offerts: {llm.tools.join(", ")}</div>
      )}
      {llm.toolCalls.length > 0 && (
        <div data-testid="wire-llm-toolcalls">tools appeles: {llm.toolCalls.join(", ")}</div>
      )}
      {llm.responseText !== null && (
        <div className="proxy-wire-llm-answer" data-testid="wire-llm-answer">
          reponse: {llm.responseText}
        </div>
      )}
      {(llm.usage !== null || llm.stop !== null) && (
        <div className="proxy-wire-llm-meta">
          {llm.usage !== null && (
            <span>
              tokens: {llm.usage.input ?? "?"} {"->"} {llm.usage.output ?? "?"}
            </span>
          )}
          {llm.stop !== null && <span> stop: {llm.stop}</span>}
        </div>
      )}
    </div>
  );
}
