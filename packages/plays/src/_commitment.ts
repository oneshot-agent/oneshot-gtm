import { commitmentOf } from "@oneshot-gtm/core";
import { loadPrompt } from "@oneshot-gtm/intel";
import { NO_OFFER_PLAYS } from "./_prospect-offer.ts";

/**
 * The rules for a message that carries the founder's `commitment`, and the
 * commitment itself, to append to its system prompt. Empty when none is set,
 * or for a play that sells nothing (`NO_OFFER_PLAYS`): the prompt is then what it was.
 */
export function commitmentRules(cfg: { commitment?: unknown }, playName?: string | null): string {
  const commitment = commitmentOf(cfg);
  if (!commitment || (playName && NO_OFFER_PLAYS.has(playName))) return "";
  return `\n\n${loadPrompt("_commitment").trimEnd()}\n\nCOMMITMENT (the only source of any promise in this message): ${commitment}`;
}
