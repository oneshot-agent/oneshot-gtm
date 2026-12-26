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
  /** When the last send given up as unconfirmed began: the draft says so until it is sent. */
  unconfirmedAt: string | null;
  /** A send found the mailbox can't reply in the thread: the next draft is a new email. */
  noThread: boolean;
  /** As the claim found it: the mailbox writes its keyed send record before it sends. */
  sendKeyed: boolean;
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
  unconfirmed_at: string | null;
  no_thread: number;
  send_keyed: number | null;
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
    unconfirmedAt: row.unconfirmed_at,
    noThread: row.no_thread === 1,
    sendKeyed: row.send_keyed === 1,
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
   * Take the send of this revision. False when a send holds it, it was sent,
   * or it changed. A claim is never taken over: only `releaseSend` frees it.
   */
  claimSend(input: { callId: number; revision: number; at: string; keyed: boolean }): boolean {
    return (
      this.db
        .prepare(`UPDATE call_followups SET send_started_at = ?, send_keyed = ? WHERE ${OPEN}`)
        .run(input.at, input.keyed ? 1 : 0, input.callId, input.revision).changes > 0
    );
  }

  /** A send of this call's follow-up was started and is not settled: the call it states must not change. */
  sendHeld(callId: number): boolean {
    const row = this.get(callId);
    return !!row?.sendStartedAt && !row.sentAt;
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

  /** Remember that the mailbox can't reply in the thread this draft was written for. */
  markNoThread(callId: number): void {
    this.db.prepare("UPDATE call_followups SET no_thread = 1 WHERE call_id = ?").run(callId);
  }

  /**
   * Give up a claim whose send was never confirmed: the draft is open again,
   * and the row remembers that send (`unconfirmedAt`).
   */
  releaseUnconfirmed(input: { callId: number; at: string }): void {
    this.db
      .prepare(
        `UPDATE call_followups SET unconfirmed_at = send_started_at, send_started_at = NULL
          WHERE call_id = ? AND send_started_at = ? AND sent_at IS NULL`,
      )
      .run(input.callId, input.at);
  }

  /**
   * Record an accepted send that began at `at`, keeping `draft` as the email
   * that went out, whoever holds the row by now: the email exists. False
   * when the follow-up was already recorded as sent.
   */
  markSent(input: {
    callId: number;
    at: string;
    sentAt: string;
    draft: Record<string, unknown>;
  }): boolean {
    return (
      this.db
        .prepare(
          `UPDATE call_followups
              SET sent_at = ?, draft_json = ?, send_started_at = COALESCE(send_started_at, ?)
            WHERE call_id = ? AND sent_at IS NULL`,
        )
        .run(input.sentAt, JSON.stringify(input.draft), input.at, input.callId).changes > 0
    );
  }
}
