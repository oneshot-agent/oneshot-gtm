import type { ReplyIntent } from "@oneshot-gtm/shared-types";

/**
 * Replies that ask for nothing: a pleasantry or acceptance ("Definitely",
 * "happy to connect", "🙌") and a reaction LinkedIn stores as text ("Ada
 * reacted 👍"). Both are replies; they only change what the options say.
 * Text rules only, with no word lists, so they hold in any language the
 * person writes in.
 */

const EMOJI = String.raw`(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3)`;
/** The provider's text for a reaction: the reactor's name, "reacted", then the emoji alone. */
const REACTION = new RegExp(String.raw`^(\S.{0,79}?)\s+reacted\s*(${EMOJI}+)$`, "u");

/**
 * A reaction stored as a message. With the sender's name known, the text must
 * name them, so a person who writes "the team reacted 👍" is read as words.
 */
export function isLinkedInReaction(text: string, senderName?: string | null): boolean {
  const match = REACTION.exec(text.trim());
  if (!match) return false;
  const name = senderName?.trim().toLowerCase();
  if (!name) return true;
  const who = match[1]!.trim().toLowerCase();
  return name === who || name.startsWith(`${who} `);
}

const QUESTION = /[?？؟]/;
/** A link, address, handle or number: something they handed over to act on. */
const PAYLOAD = /https?:\/\/|www\.|@|\d|\b[\p{L}\d-]+\.[a-z]{2,}\b/iu;
const MAX_WORDS = 8;
const MAX_LETTERS = 60;

/** A short message with no question, link or number in it: emoji-only counts. */
export function isAcknowledgementText(text: string): boolean {
  const t = text.trim();
  if (!t || QUESTION.test(t) || PAYLOAD.test(t)) return false;
  const words = t
    .replace(/[^\p{L}\p{M}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  return words.length <= MAX_WORDS && words.join("").length <= MAX_LETTERS;
}

/**
 * Labels a pleasantry can carry. The classifier reads "Definitely" after a
 * connection note as `interested`; any label naming a request (a meeting, a
 * question, an intro) or a refusal means there is something to answer.
 */
const ACKNOWLEDGEMENT_INTENTS: ReadonlySet<ReplyIntent> = new Set(["interested", "other"]);
/** Past this many earlier messages from them, the conversation is under way. */
const MAX_EARLIER_INBOUND = 2;

export interface AcknowledgementTurn {
  direction: "inbound" | "outbound";
  body: string;
  human?: boolean;
  deleted?: boolean;
}

const theirs = (m: AcknowledgementTurn) => m.direction === "inbound" && m.human !== false;

/**
 * Their newest messages, when together they are a pleasantry that asks for
 * nothing: everything they sent since your last message, short, unlabelled or
 * labelled as one, early in the conversation, and not an answer to a question
 * you asked. Null otherwise.
 */
export function acknowledgementReply(
  messages: readonly AcknowledgementTurn[],
  intent: string | null | undefined,
): { text: string } | null {
  if (intent && !ACKNOWLEDGEMENT_INTENTS.has(intent as ReplyIntent)) return null;
  const live = messages.filter((m) => !m.deleted);
  const lastOut = live.findLastIndex((m) => m.direction === "outbound");
  const latest = live.slice(lastOut + 1).filter(theirs);
  if (latest.length === 0) return null;
  if (lastOut >= 0 && QUESTION.test(live[lastOut]!.body)) return null;
  if (live.slice(0, Math.max(lastOut, 0)).filter(theirs).length > MAX_EARLIER_INBOUND) return null;
  const text = latest.map((m) => m.body.trim()).join("\n");
  const words = latest
    .filter((m) => !isLinkedInReaction(m.body))
    .map((m) => m.body.trim())
    .join("\n");
  return !words || isAcknowledgementText(words) ? { text } : null;
}
