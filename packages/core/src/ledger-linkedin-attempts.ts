import { Database } from "bun:sqlite";
import { LEDGER_BUSY_TIMEOUT_MS } from "./ledger-admin.ts";
import { linkedInFailure } from "./linkedin-error.ts";

/**
 * Send attempts per LinkedIn idempotency key. OneShot never sends twice
 * under one key: a retry of a failed job replays that failure (invite,
 * withdraw) or answers 409 `duplicate_request` (message, reply). A send that
 * failed is tried again under a new key, `<base>:r<n>`; one that may have
 * gone out keeps its key, so a retry can only find the original.
 */

/** The key of attempt `attempt` of a send whose first key is `base`. */
export function linkedInSendKeyAt(base: string, attempt: number): string {
  return attempt > 0 ? `${base}:r${attempt}` : base;
}

/** The first key of the send a key belongs to: `<base>:r<n>` → `<base>`. */
export function linkedInSendBaseKey(key: string): string {
  return key.replace(/:r[1-9]\d*$/, "");
}

/**
 * Whether an error proves a LinkedIn send's job ended failed, so nothing
 * went out: a failed job (JobError), never `send_unverified` (it may have
 * gone out), a 429 (OneShot may have delivered it), a pending job, or a
 * transport or local error.
 */
export function isFailedLinkedInSend(err: unknown): boolean {
  const e = (err ?? {}) as { name?: unknown; statusCode?: unknown; jobError?: unknown };
  if (e.name !== "JobError" || e.statusCode === 429) return false;
  // The code decides; an older answer with no code names it in `jobError`.
  const { code } = linkedInFailure(err);
  if (code) return code !== "send_unverified";
  return !/(?<![a-z_])send_unverified(?![a-z_])/.test(
    typeof e.jobError === "string" ? e.jobError : "",
  );
}

/** What a dispatched send was: a first message to a profile, or a reply into a conversation. */
export type LinkedInDispatchOperation =
  | { kind: "message"; profile: string }
  | { kind: "reply"; conversationId: string };

export interface LinkedInDispatch {
  sender: { workspace: string; accountId: string };
  /** Null when it was not recorded (an older ledger) or cannot be read: it cannot be repeated. */
  operation: LinkedInDispatchOperation | null;
  /** The reservation's id. Null on an older ledger's dispatch, which is never released. */
  token: string | null;
  /** Absent when the submitted text was not recorded under this exact key. */
  text?: string;
}

/** A reservation as the process that submits its send finds it: the ledger file and the row. */
export interface LinkedInDispatchTicket {
  ledger: string;
  key: string;
  token: string;
}

/**
 * admitDispatch from whichever process submits the send, synced to disk so
 * no crash after the request leaves the reservation looking unsubmitted.
 */
export function admitLinkedInDispatch(ticket: LinkedInDispatchTicket): boolean {
  const db = new Database(ticket.ledger, { readwrite: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${LEDGER_BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA synchronous = FULL");
    return new LinkedInSendAttemptStore(db).admitDispatch(ticket.key, ticket.token);
  } finally {
    db.close();
  }
}

export class LinkedInSendAttemptStore {
  constructor(private readonly db: Database) {}

  /** Failed attempts recorded so far under `base`. */
  attempt(base: string): number {
    const row = this.db
      .query<{ attempt: number }, [string]>(
        "SELECT attempt FROM linkedin_send_attempts WHERE base_key = ?",
      )
      .get(base);
    return row?.attempt ?? 0;
  }

  /** The key the next send under `base` uses. */
  key(base: string): string {
    return linkedInSendKeyAt(base, this.attempt(base));
  }

  /**
   * Reserve `key` for a connection and what it sends, before the send. A
   * retry under the same key repeats that operation on that connection,
   * never another: OneShot's one-send-per-key holds per wallet. Null when
   * `key` is already reserved or no longer the send's current key.
   */
  noteDispatch(
    key: string,
    sender: { workspace: string; accountId: string },
    operation: LinkedInDispatchOperation,
    text: string | null = null,
  ): string | null {
    const token = crypto.randomUUID();
    const done = this.db
      .prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, sender_reserved_key, sender_workspace,
           sender_account_id, sender_kind, sender_conversation_id, sender_profile, sender_token, sender_text,
           sender_text_key, sender_write, updated_at)
         VALUES(?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(base_key) DO UPDATE SET sender_reserved_key = excluded.sender_reserved_key,
           sender_workspace = excluded.sender_workspace,
           sender_account_id = excluded.sender_account_id, sender_kind = excluded.sender_kind,
           sender_conversation_id = excluded.sender_conversation_id,
           sender_profile = excluded.sender_profile, sender_token = excluded.sender_token,
           sender_text = excluded.sender_text, sender_text_key = excluded.sender_text_key,
           sender_admitted_at = NULL, updated_at = excluded.updated_at,
           sender_write = COALESCE(linkedin_send_attempts.sender_write, 0) + 1
         WHERE linkedin_send_attempts.sender_reserved_key IS NOT excluded.sender_reserved_key
           AND excluded.sender_reserved_key = linkedin_send_attempts.base_key ||
             CASE WHEN linkedin_send_attempts.attempt > 0
               THEN ':r' || linkedin_send_attempts.attempt ELSE '' END`,
      )
      .run(
        linkedInSendBaseKey(key),
        key,
        sender.workspace,
        sender.accountId,
        operation.kind,
        operation.kind === "reply" ? operation.conversationId : null,
        operation.kind === "message" ? operation.profile : null,
        token,
        text,
        key,
      );
    return done.changes > 0 ? token : null;
  }

  /**
   * Immediately before a send under the reservation is submitted: from here
   * on it may have reached OneShot, and the reservation is never released.
   * False when it was released or replaced: submit nothing. One write, as
   * releaseDispatch is, so a send is admitted or released, never both.
   */
  admitDispatch(key: string, token: string): boolean {
    const done = this.db
      .prepare(
        `UPDATE linkedin_send_attempts
         SET sender_admitted_at = COALESCE(sender_admitted_at, datetime('now')),
           sender_write = COALESCE(sender_write, 0) + 1
         WHERE base_key = ? AND sender_reserved_key = ? AND sender_token = ?`,
      )
      .run(linkedInSendBaseKey(key), key, token);
    return done.changes > 0;
  }

  /**
   * Give up the reservation, only while no send under it was admitted: the
   * proof that nothing reached OneShot. True when it was released.
   */
  releaseDispatch(key: string, token: string | null): boolean {
    if (!token) return false;
    const done = this.db
      .prepare(
        `UPDATE linkedin_send_attempts SET sender_reserved_key = NULL, sender_workspace = NULL,
           sender_account_id = NULL, sender_kind = NULL, sender_conversation_id = NULL,
           sender_profile = NULL, sender_token = NULL, sender_text = NULL, sender_text_key = NULL,
           sender_write = COALESCE(sender_write, 0) + 1, updated_at = datetime('now')
         WHERE base_key = ? AND sender_reserved_key = ? AND sender_token = ?
           AND sender_admitted_at IS NULL`,
      )
      .run(linkedInSendBaseKey(key), key, token);
    return done.changes > 0;
  }

  /** Dispatch time retained across unresolved retries under this exact key. */
  dispatchStartedAt(key: string): string | null {
    return (
      this.db
        .query<{ updated_at: string }, [string, string]>(
          "SELECT updated_at FROM linkedin_send_attempts WHERE base_key=? AND sender_reserved_key=?",
        )
        .get(linkedInSendBaseKey(key), key)?.updated_at ?? null
    );
  }

  /** The dispatch recorded under exactly `key` (noteDispatch), or null. */
  dispatch(key: string): LinkedInDispatch | null {
    const row = this.db
      .query<
        {
          sender_reserved_key: string | null;
          sender_workspace: string | null;
          sender_account_id: string | null;
          sender_kind: string | null;
          sender_conversation_id: string | null;
          sender_profile: string | null;
          sender_token: string | null;
          sender_text: string | null;
          sender_text_key: string | null;
        },
        [string]
      >(
        `SELECT sender_reserved_key, sender_workspace, sender_account_id, sender_kind,
           sender_conversation_id, sender_profile, sender_token, sender_text, sender_text_key
         FROM linkedin_send_attempts WHERE base_key = ?`,
      )
      .get(linkedInSendBaseKey(key));
    if (row?.sender_reserved_key !== key || !row.sender_workspace || !row.sender_account_id)
      return null;
    const operation: LinkedInDispatchOperation | null =
      row.sender_kind === "message" && row.sender_profile
        ? { kind: "message", profile: row.sender_profile }
        : row.sender_kind === "reply" && row.sender_conversation_id
          ? { kind: "reply", conversationId: row.sender_conversation_id }
          : null;
    return {
      sender: { workspace: row.sender_workspace, accountId: row.sender_account_id },
      operation,
      token: row.sender_token,
      ...(row.sender_text_key === key && row.sender_text !== null ? { text: row.sender_text } : {}),
    };
  }

  /** The connection a send under exactly `key` went to (noteDispatch), or null. */
  dispatchSender(key: string): { workspace: string; accountId: string } | null {
    return this.dispatch(key)?.sender ?? null;
  }

  /**
   * After a send under `key` threw: when the error proves its job failed
   * (`isFailedLinkedInSend`), the next send uses a new key. True when it moved.
   */
  noteFailed(key: string, err: unknown): boolean {
    if (!isFailedLinkedInSend(err)) return false;
    const code = (err as { code?: unknown }).code;
    return this.markFailed(key, typeof code === "string" ? code : null);
  }

  /**
   * The job sent under `key` failed (the caller holds the proof): the next
   * send uses a new key. Only the current key moves on, so a failure read
   * twice (the click and the sweep) counts once. True when it moved.
   */
  markFailed(key: string, code: string | null): boolean {
    const base = linkedInSendBaseKey(key);
    const attempt = this.attempt(base);
    if (linkedInSendKeyAt(base, attempt) !== key) return false;
    const done = this.db
      .prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, last_code, updated_at)
         VALUES(?, ?, ?, datetime('now'))
         ON CONFLICT(base_key) DO UPDATE SET attempt = excluded.attempt,
           sender_text = NULL, sender_text_key = NULL, last_code = excluded.last_code, updated_at = excluded.updated_at
         WHERE linkedin_send_attempts.attempt = ?`,
      )
      .run(base, attempt + 1, code ? code.slice(0, 80) : null, attempt);
    return done.changes > 0;
  }
}
