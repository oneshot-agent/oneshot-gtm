import type { CallOutcome } from "./calls.ts";

/** The outcomes a follow-up email is offered for: the prospect spoke and did not say no. */
export const CALL_FOLLOWUP_OUTCOMES = [
  "interested",
  "meeting_booked",
  "not_now",
] as const satisfies readonly CallOutcome[];

export function offersCallFollowup(outcome: CallOutcome | null | undefined): boolean {
  return CALL_FOLLOWUP_OUTCOMES.some((o) => o === outcome);
}

/** The follow-up email of one logged call (`call_followups`). */
export interface CallFollowupView {
  callId: number;
  subject: string;
  body: string;
  /** Writing checks the saved text fails; any one holds the send. */
  flags: string[];
  /** Every write names the revision it read; one that read another is refused. */
  revision: number;
  /** When this draft was written (ISO). */
  draftedAt: string;
  /** It goes out as a reply in the prospect's email thread, under that thread's subject. */
  threaded?: true;
  /** Why it is not sent as it stands: the offer or the confirmed notes changed since. */
  stale?: { cause: "offer" | "notes"; reason: string };
  /** A send was started and is not confirmed: in flight, or its outcome is unknown. */
  sendStartedAt?: string;
  sentAt?: string;
}

/** `GET /api/calls/:id/followup`, and the answer of each write. */
export interface CallFollowupResponse {
  followup: CallFollowupView | null;
}

/** `PUT /api/calls/:id/followup` */
export interface SaveCallFollowupRequest {
  revision: number;
  subject: string;
  body: string;
}
