/**
 * What a revision of a named offer is proposed from (learning kind `offer`).
 * Only what the founder confirmed is read: never a transcript or its
 * suggested summary.
 */
import type { Database } from "bun:sqlite";
import {
  CALL_CONVERSATION_OUTCOMES,
  isNamedOfferRef,
  type CallOutcome,
  type NamedOffer,
  type OfferNoteCount,
} from "@oneshot-gtm/shared-types";
import { namedOfferBodyHash } from "./ledger-named-offers.ts";
import { addNote, topNotes, type Notes } from "./ledger-offer-stats.ts";

/** Conversations with a confirmed note, under one version, before a revision is proposed. */
export const OFFER_REVISION_MIN_CONVERSATIONS = 5;

const NOTES_READ = 12;

export interface OfferRevisionEvidence {
  version: number;
  /** Calls under that version where the caller spoke with the prospect. */
  conversations: number;
  /** Of those, the ones with a confirmed objection, current-process note or next step, oldest first. */
  callIds: number[];
  outcomes: Partial<Record<CallOutcome, number>>;
  objections: OfferNoteCount[];
  currentProcess: OfferNoteCount[];
  nextSteps: OfferNoteCount[];
}

interface Row {
  id: number;
  started_at: string;
  outcome: CallOutcome;
  objection: string | null;
  current_process: string | null;
  next_step: string | null;
  offer_json: string | null;
}

/** The named offer version a call's kept offer was fitted from, read as the results read it. */
function namedIn(json: string | null): unknown {
  try {
    const stored = JSON.parse(json ?? "null") as {
      offer?: unknown;
      named?: unknown;
    } | null;
    return typeof stored?.offer === "string" ? stored.named : null;
  } catch {
    return null;
  }
}

/**
 * The confirmed notes of the conversations held under this named offer's
 * current body. Null when that body has no version yet, so no call can have
 * been made with it. A missed call, a call made with another version or
 * another offer, and anything the founder did not confirm are left out.
 */
export function offerRevisionEvidence(
  db: Database,
  offer: NamedOffer,
): OfferRevisionEvidence | null {
  const version = (
    db
      .query("SELECT version FROM named_offer_versions WHERE offer_id = ? AND body_hash = ?")
      .get(offer.id, namedOfferBodyHash(offer)) as { version: number } | null
  )?.version;
  if (version == null) return null;
  const spoke = CALL_CONVERSATION_OUTCOMES.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT id, started_at, outcome, objection, current_process, next_step, offer_json
         FROM calls WHERE offer_key IS NOT NULL AND outcome IN (${spoke})
        ORDER BY started_at ASC, id ASC`,
    )
    .all(...CALL_CONVERSATION_OUTCOMES) as Row[];
  const evidence: OfferRevisionEvidence = {
    version,
    conversations: 0,
    callIds: [],
    outcomes: {},
    objections: [],
    currentProcess: [],
    nextSteps: [],
  };
  const objections: Notes = new Map();
  const currentProcess: Notes = new Map();
  const nextSteps: Notes = new Map();
  for (const row of rows) {
    const named = namedIn(row.offer_json);
    if (!isNamedOfferRef(named) || named.id !== offer.id || named.version !== version) continue;
    evidence.conversations += 1;
    evidence.outcomes[row.outcome] = (evidence.outcomes[row.outcome] ?? 0) + 1;
    addNote(objections, row.objection, row.started_at);
    addNote(currentProcess, row.current_process, row.started_at);
    addNote(nextSteps, row.next_step, row.started_at);
    if ([row.objection, row.current_process, row.next_step].some((note) => note?.trim()))
      evidence.callIds.push(row.id);
  }
  evidence.objections = topNotes(objections, NOTES_READ);
  evidence.currentProcess = topNotes(currentProcess, NOTES_READ);
  evidence.nextSteps = topNotes(nextSteps, NOTES_READ);
  return evidence;
}
