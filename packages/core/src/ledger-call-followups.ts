/**
 * The follow-up email of a logged call (`call_followups`): one per call. Every
 * write is one statement that names the revision it read and refuses a row
 * being sent or already sent, so two writers never both win. What may be
 * drafted and sent is decided in plays (`_call-followup.ts`).
 */
import type { Database } from "bun:sqlite";

/** A follow-up as stored. */
export interface CallFollowupRow {
  callId: number;
  /** The draft as plays wrote it; null when it does not parse. */
  draft: Record<string, unknown> | null;
  /** The version key of the offer it was written from; null for none. */
  offerKey: string | null;
  /** Fingerprint of the confirmed notes it was written from. */
  contextKey: string;
  revision: number;
  createdAt: string;
  sendStartedAt: string | null;
  sentAt: string | null;
  messageRef: string | null;
}

interface Row {
  call_id: number;
  draft_json: string;
  offer_key: string | null;
  context_key: string;
  revision: number;
  created_at: string;
  send_started_at: string | null;
  sent_at: string | null;
  message_ref: string | null;
}

function toRow(row: Row): CallFollowupRow {
  let draft: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(row.draft_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      draft = parsed as Record<string, unknown>;
  } catch {
    // Left null: the reader treats it as a draft to write again.
  }
  return {
    callId: row.call_id,
    draft,
    offerKey: row.offer_key,
    contextKey: row.context_key,
    revision: row.revision,
    createdAt: row.created_at,
    sendStartedAt: row.send_started_at,
    sentAt: row.sent_at,
    messageRef: row.message_ref,
  };
}

/** A row that may still change: the revision read, not being sent, not sent. */
const OPEN = "call_id = ? AND revision = ? AND sent_at IS NULL AND send_started_at IS NULL";

export class CallFollowupStore {
  constructor(private readonly db: Database) {}

  get(callId: number): CallFollowupRow | null {
    const row = this.db
      .query<Row, [number]>("SELECT * FROM call_followups WHERE call_id = ?")
      .get(callId);
    return row ? toRow(row) : null;
  }

  /**
   * Store a newly written draft. `read: null` writes the call's first one and
   * loses to any that exists; a revision replaces that revision only. Returns
   * the new revision, or null when nothing was written.
   */
  write(input: {
    callId: number;
    draft: Record<string, unknown>;
    offerKey: string | null;
    contextKey: string;
    read: number | null;
    at: string;
  }): number | null {
    const json = JSON.stringify(input.draft);
    if (input.read == null) {
      const inserted = this.db
        .prepare(
          `INSERT INTO call_followups(call_id, draft_json, offer_key, context_key, revision, created_at)
           VALUES(?, ?, ?, ?, 1, ?) ON CONFLICT(call_id) DO NOTHING`,
        )
        .run(input.callId, json, input.offerKey, input.contextKey, input.at);
      return inserted.changes > 0 ? 1 : null;
    }
    const row = this.db
      .query<{ revision: number }, [string, string | null, string, string, number, number]>(
        `UPDATE call_followups
            SET draft_json = ?, offer_key = ?, context_key = ?, created_at = ?,
                revision = revision + 1
          WHERE ${OPEN} RETURNING revision`,
      )
      .get(json, input.offerKey, input.contextKey, input.at, input.callId, input.read);
    return row?.revision ?? null;
  }

  /** Save an edit of the draft's text: what it was written from stays. Null when refused. */
  edit(input: { callId: number; draft: Record<string, unknown>; read: number }): number | null {
    const row = this.db
      .query<{ revision: number }, [string, number, number]>(
        `UPDATE call_followups SET draft_json = ?, revision = revision + 1
          WHERE ${OPEN} RETURNING revision`,
      )
      .get(JSON.stringify(input.draft), input.callId, input.read);
    return row?.revision ?? null;
  }

  /**
   * Take the send of this revision. False when another send holds it, it was
   * sent, or it changed. A claim started before `staleBefore` is a stopped
   * sender's and is taken over; without it only a free row is claimed.
   */
  claimSend(input: {
    callId: number;
    revision: number;
    at: string;
    staleBefore?: string;
  }): boolean {
    return (
      this.db
        .prepare(
          `UPDATE call_followups SET send_started_at = ?
            WHERE call_id = ? AND revision = ? AND sent_at IS NULL
              AND (send_started_at IS NULL OR send_started_at < ?)`,
        )
        .run(input.at, input.callId, input.revision, input.staleBefore ?? "").changes > 0
    );
  }

  /** Give back a claim whose send certainly did not go out. Only the claim taken at `at`. */
  releaseSend(input: { callId: number; at: string }): void {
    this.db
      .prepare(
        `UPDATE call_followups SET send_started_at = NULL
          WHERE call_id = ? AND send_started_at = ? AND sent_at IS NULL`,
      )
      .run(input.callId, input.at);
  }

  /** Record the accepted send of the claim taken at `at`. False when that claim no longer holds the row. */
  markSent(input: { callId: number; at: string; sentAt: string; messageRef: string }): boolean {
    return (
      this.db
        .prepare(
          `UPDATE call_followups SET sent_at = ?, message_ref = ?
            WHERE call_id = ? AND send_started_at = ? AND sent_at IS NULL`,
        )
        .run(input.sentAt, input.messageRef, input.callId, input.at).changes > 0
    );
  }
}
