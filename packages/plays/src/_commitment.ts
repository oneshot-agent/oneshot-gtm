import { commitmentOf } from "@oneshot-gtm/core";
import { loadPrompt } from "@oneshot-gtm/intel";
import { playMakesSequenceOffer } from "./_prospect-offer.ts";

/**
 * The rules for a message that carries the founder's `commitment`, and the
 * commitment itself, to append to its system prompt. Empty when none is set,
 * or for a play that offers nothing on any step (`playMakesSequenceOffer`):
 * the prompt is then what it was. A play that offers only from its follow-ups
 * on carries it from the first email, where the job comes from YOUR EDGE.
 */
export function commitmentRules(
  cfg: { commitment?: unknown; noOfferPlays?: unknown; followUpOfferPlays?: unknown },
  playName?: string | null,
): string {
  const commitment = commitmentOf(cfg);
  if (!commitment || (playName && !playMakesSequenceOffer(playName, cfg))) return "";
  return `\n\n${loadPrompt("_commitment").trimEnd()}\n\nCOMMITMENT (the only source of any promise in this message): ${commitment}`;
}
