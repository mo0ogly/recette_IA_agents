/**
 * wireExplain — the deterministic "explain this flow" summarizer.
 *
 * One readable sentence-set over the DISSECTED layers of a flow: who called
 * what, what the model decided (L8), whether an inter-agent transfer happened
 * (L9), how the exchange ended. The reading an operator would write in a
 * report, produced as a pure function of the capture so it is reproducible
 * and free.
 *
 * Deliberately NO LLM call: the console holds no credentials (R8) and a
 * browser-side model call would leak the capture to a third party; the
 * dissectors already extracted the semantics, so a template renders them
 * faithfully. Display/report only (I4): the summary is never a judge,
 * decision, or replay input.
 */

import type { WireFlow } from "../../types/platform";
import { decodeHandoff } from "./wireHandoff";
import { decodeLlmFlow } from "./wireLlmDecode";
import { instanceId, readLayers, sessionId } from "./wireLayers";

/** One bullet of the summary. */
export interface ExplainLine {
  /** Short tag the UI can style (acteur / decision / transfert / reseau). */
  tag: "acteur" | "decision" | "transfert" | "reseau";
  text: string;
}

/** Human-readable summary lines of ONE flow, in reading order. Pure (I4). */
export function explainFlow(flow: WireFlow): ExplainLine[] {
  const lines: ExplainLine[] = [];
  const who = instanceId(flow) ?? "instance inconnue";
  const session = sessionId(flow);

  lines.push({
    tag: "acteur",
    text: `${who} a envoye ${flow.method} ${flow.host}${flow.path}${
      session !== null ? ` (session ${session})` : ""
    }.`,
  });

  const l8 = decodeLlmFlow(flow);
  if (l8 !== null) {
    const bits: string[] = [];
    if (l8.model !== null) bits.push(`modele ${l8.model}`);
    if (l8.toolCalls.length > 0) bits.push(`outils invoques : ${l8.toolCalls.join(", ")}`);
    if (l8.usage?.output != null) bits.push(`${l8.usage.output} tokens en sortie`);
    if (l8.stop !== null) bits.push(`fin : ${l8.stop}`);
    const answer = l8.responseText;
    lines.push({
      tag: "decision",
      text:
        `Le modele (${l8.provider}) a repondu${bits.length > 0 ? ` — ${bits.join(", ")}` : ""}.` +
        (answer !== null && answer !== "" ? ` Reponse : « ${_clip(answer, 200)} »` : ""),
    });
  }

  const l9 = decodeHandoff(flow);
  if (l9 !== null) {
    lines.push({
      tag: "transfert",
      text: `Echange inter-agents (${l9.kind}) : ${l9.fromAgent ?? "?"} -> ${l9.toAgent ?? "?"}, ${
        l9.accepted ? "accepte par la cible" : "REFUSE par la cible"
      }${l9.correlationId !== null ? ` (correlation ${l9.correlationId})` : ""}.`,
    });
  }

  const timing = readLayers(flow)?.timing;
  if (timing?.total_ms != null) {
    lines.push({
      tag: "reseau",
      text: `Echange termine en ${flow.status_code} en ${timing.total_ms} ms (TTFB ${timing.ttfb_ms ?? "?"} ms).`,
    });
  } else {
    lines.push({ tag: "reseau", text: `Echange termine en ${flow.status_code}.` });
  }
  return lines;
}

/** The whole summary as one plain-text block (report/ticket ready). */
export function explainFlowText(flow: WireFlow): string {
  return explainFlow(flow)
    .map((l) => `[${l.tag}] ${l.text}`)
    .join("\n");
}

function _clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
