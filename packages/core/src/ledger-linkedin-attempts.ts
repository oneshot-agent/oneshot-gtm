import type { Database } from "bun:sqlite";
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
  | { kind: "message" }
  | { kind: "reply"; conversationId: string };

/** No LinkedIn call lives this long: an older dispatch's request has reached OneShot or never will. */
export const LINKEDIN_DISPATCH_SETTLE_MS = 5 * 60_000;

export interface LinkedInDispatch {
  sender: { workspace: string; accountId: string };
  /** Null when an older ledger recorded the dispatch without it. */
  operation: LinkedInDispatchOperation | null;
  /** Recorded at least LINKEDIN_DISPATCH_SETTLE_MS ago. */
  settled: boolean;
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
   * Before a send under `key` goes out: the connection it goes to and what
   * it sends. A retry under the same key, or a recovery of it, repeats that
   * operation on that connection, never another: OneShot's one-send-per-key
   * holds per wallet, and a different operation is not the send it answers.
   */
  noteDispatch(
    key: string,
    sender: { workspace: string; accountId: string },
    operation: LinkedInDispatchOperation,
  ): void {
    const base = linkedInSendBaseKey(key);
    this.db
      .prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, sender_key, sender_workspace,
           sender_account_id, sender_kind, sender_conversation_id, updated_at)
         VALUES(?, 0, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(base_key) DO UPDATE SET sender_key = excluded.sender_key,
           sender_workspace = excluded.sender_workspace,
           sender_account_id = excluded.sender_account_id, sender_kind = excluded.sender_kind,
           sender_conversation_id = excluded.sender_conversation_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        base,
        key,
        sender.workspace,
        sender.accountId,
        operation.kind,
        operation.kind === "reply" ? operation.conversationId : null,
      );
  }

  /**
   * The send under `key` is known to have gone nowhere (refused before it
   * was submitted, or OneShot has no submission under the key): its
   * connection no longer holds the key.
   */
  releaseDispatch(key: string): void {
    this.db
      .prepare(
        `UPDATE linkedin_send_attempts SET sender_key = NULL, sender_workspace = NULL,
           sender_account_id = NULL, sender_kind = NULL, sender_conversation_id = NULL,
           updated_at = datetime('now')
         WHERE base_key = ? AND sender_key = ?`,
      )
      .run(linkedInSendBaseKey(key), key);
  }

  /** The dispatch recorded under exactly `key` (noteDispatch), or null. */
  dispatch(key: string): LinkedInDispatch | null {
    const row = this.db
      .query<
        {
          sender_key: string | null;
          sender_workspace: string | null;
          sender_account_id: string | null;
          sender_kind: string | null;
          sender_conversation_id: string | null;
          age_ms: number | null;
        },
        [string]
      >(
        `SELECT sender_key, sender_workspace, sender_account_id, sender_kind,
           sender_conversation_id,
           CAST((julianday('now') - julianday(updated_at)) * 86400000 AS INTEGER) AS age_ms
         FROM linkedin_send_attempts WHERE base_key = ?`,
      )
      .get(linkedInSendBaseKey(key));
    if (row?.sender_key !== key || !row.sender_workspace || !row.sender_account_id) return null;
    const operation: LinkedInDispatchOperation | null =
      row.sender_kind === "message"
        ? { kind: "message" }
        : row.sender_kind === "reply" && row.sender_conversation_id
          ? { kind: "reply", conversationId: row.sender_conversation_id }
          : null;
    return {
      sender: { workspace: row.sender_workspace, accountId: row.sender_account_id },
      operation,
      settled: (row.age_ms ?? 0) >= LINKEDIN_DISPATCH_SETTLE_MS,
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
    this.db
      .prepare(
        `INSERT INTO linkedin_send_attempts(base_key, attempt, last_code, updated_at)
         VALUES(?, ?, ?, datetime('now'))
         ON CONFLICT(base_key) DO UPDATE SET attempt = excluded.attempt,
           last_code = excluded.last_code, updated_at = excluded.updated_at`,
      )
      .run(base, attempt + 1, code ? code.slice(0, 80) : null);
    return true;
  }
}
