import type { Database } from "bun:sqlite";
import type { MailboxHealthView } from "@oneshot-gtm/shared-types";
import type { EmailIdentity } from "./types.ts";
import { createHash } from "node:crypto";
import type { ReplyKind } from "./reply-classify.ts";
import { addColumnIfMissing } from "./ledger-schema.ts";
import type { ParsedBounce } from "./gmail.ts";

export interface MailboxMessage {
  id: string;
  identityId: string;
  threadKey: string;
  messageId: string | null;
  references: string[];
  gmailThreadId: string | null;
  from: string;
  to: string[];
  replyTo: string | null;
  subject: string;
  body: string;
  at: string;
  direction: "inbound" | "outbound";
  kind: ReplyKind;
  autoSubmitted: string | null;
  prospectId: number | null;
  bounces?: ParsedBounce[];
}

export type MailboxHealth = MailboxHealthView & { credentialsUnresolved?: boolean };

export interface MailboxCheckpoint {
  uidValidity: string;
  lastUid: number;
  /** Initial scan includes the workspace's earliest email outreach. */
  since: string;
  complete: boolean;
}

/** Produce the stable, non-reversible key used in workspace mailbox IDs. */
export const mailboxHash = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 32);

/**
 * Which threads to read: every one, a single one, or the threads whose inbound mail is matched
 * to a prospect plus the named ones and those stored or changed since a time.
 */
export type MailboxThreadScope =
  | "all"
  | { only: string }
  | { keys?: string[]; storedSince?: string };

/** Workspace-local storage. No credentials and no global/shared database. */
export class MailboxStore {
  /** Initialize the workspace-local mailbox tables and compatibility columns. */
  constructor(private db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mailbox_messages (
        id TEXT PRIMARY KEY, identity_id TEXT NOT NULL, thread_key TEXT NOT NULL,
        message_id TEXT, prospect_id INTEGER, direction TEXT NOT NULL,
        at TEXT NOT NULL, data TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS mailbox_messages_thread ON mailbox_messages(thread_key, at);
      CREATE INDEX IF NOT EXISTS mailbox_messages_rfc ON mailbox_messages(identity_id, message_id);
      CREATE TABLE IF NOT EXISTS mailbox_references (
        identity_id TEXT NOT NULL, reference_id TEXT NOT NULL, message_id TEXT NOT NULL,
        PRIMARY KEY(identity_id, reference_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS mailbox_threads (
        thread_key TEXT PRIMARY KEY, archived_at TEXT, history_complete INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS mailbox_state (key TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
    addColumnIfMissing(db, "mailbox_threads", "last_read_at", "TEXT");
    // When stored mail changed without a new message: a new classification, or
    // its history marked complete. `stored_at` stays put, the bounce poll windows on it.
    addColumnIfMissing(db, "mailbox_threads", "changed_at", "TEXT");
    addColumnIfMissing(db, "mailbox_messages", "needs_processing", "INTEGER NOT NULL DEFAULT 1");
    // When this workspace stored the row, as opposed to `at`, the message's own
    // date. The bounce poll windows on this, so a delivery notice imported by a
    // backfill long after it was sent is still read. A row from before the column
    // whose bounces are already classified takes its message date: the unbounded
    // poll that ran until then has read it. One still unclassified takes now, so
    // the next poll classifies it rather than leaving it outside the window.
    addColumnIfMissing(db, "mailbox_messages", "stored_at", "TEXT");
    db.query(
      `UPDATE mailbox_messages SET stored_at=CASE WHEN json_extract(data, '$.bounces') IS NULL
       THEN ? ELSE at END WHERE stored_at IS NULL`,
    ).run(new Date().toISOString());
    db.exec(
      "CREATE INDEX IF NOT EXISTS mailbox_messages_bounce ON mailbox_messages(identity_id, direction, stored_at)",
    );
    // Synced unsubscribes only. The opt-out check (contact-optout.ts) matches
    // them per prospect by id or by `from`, which no full index can serve; this
    // one is a few rows, so each check reads it instead of every message. Its
    // WHERE must stay word for word the check's filter, or the planner skips it.
    db.exec(
      `CREATE INDEX IF NOT EXISTS mailbox_messages_unsubscribe ON mailbox_messages(prospect_id)
       WHERE direction = 'inbound' AND json_extract(data, '$.kind') = 'unsubscribe'`,
    );
    // Matched threads are a small share of a mailbox: most mail has no prospect.
    db.exec(
      `CREATE INDEX IF NOT EXISTS mailbox_messages_matched ON mailbox_messages(thread_key)
       WHERE direction = 'inbound' AND prospect_id IS NOT NULL`,
    );
  }

  /** Look up a persisted mailbox message by its workspace ID. */
  get(id: string): MailboxMessage | null {
    const row = this.db.query("SELECT data FROM mailbox_messages WHERE id=?").get(id) as {
      data: string;
    } | null;
    return row ? JSON.parse(row.data) : null;
  }

  /** Look up a message by mailbox identity and RFC Message-ID. */
  byMessageId(identityId: string, messageId: string): MailboxMessage | null {
    const row = this.db
      .query("SELECT data FROM mailbox_messages WHERE identity_id=? AND message_id=?")
      .get(identityId, messageId) as { data: string } | null;
    return row ? JSON.parse(row.data) : null;
  }

  /** Find the earliest stored message that references an RFC Message-ID. */
  referencing(identityId: string, messageId: string): MailboxMessage | null {
    const row = this.db
      .query(`SELECT m.data FROM mailbox_messages m JOIN mailbox_references r ON r.message_id=m.id
      WHERE r.identity_id=? AND r.reference_id=? ORDER BY m.at,m.id LIMIT 1`)
      .get(identityId, messageId) as { data: string } | null;
    return row ? JSON.parse(row.data) : null;
  }

  /** Persist a message once and update its thread association and state. */
  put(message: MailboxMessage): boolean {
    return this.db
      .transaction(() => {
        const existingMessage = this.get(message.id);
        if (existingMessage) {
          if (existingMessage.bounces == null && message.bounces != null) {
            // Re-stamped: a notice classified late must fall inside the bounce
            // poll's window even when the row was stored long ago.
            this.db
              .query("UPDATE mailbox_messages SET data=?,stored_at=? WHERE id=?")
              .run(
                JSON.stringify({ ...existingMessage, bounces: message.bounces }),
                new Date().toISOString(),
                message.id,
              );
          }
          return false;
        }
        // Inherit an explicit thread association before looking at the latest sender.
        const linked = this.thread(message.threadKey).find((m) => m.prospectId != null);
        if (linked) message = { ...message, prospectId: linked.prospectId };
        const readState = this.db
          .query("SELECT last_read_at FROM mailbox_threads WHERE thread_key=?")
          .get(message.threadKey) as { last_read_at: string | null } | null;
        this.db
          .query(`INSERT INTO mailbox_messages
        (id,identity_id,thread_key,message_id,prospect_id,direction,at,stored_at,data,is_read)
        VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(
            message.id,
            message.identityId,
            message.threadKey,
            message.messageId,
            message.prospectId,
            message.direction,
            message.at,
            new Date().toISOString(),
            JSON.stringify(message),
            message.direction === "outbound" ||
              (readState?.last_read_at && message.at < readState.last_read_at)
              ? 1
              : 0,
          );
        for (const reference of message.references)
          this.db
            .query(
              "INSERT OR IGNORE INTO mailbox_references(identity_id,reference_id,message_id) VALUES(?,?,?)",
            )
            .run(message.identityId, reference, message.id);
        const existing = this.db
          .query("SELECT archived_at FROM mailbox_threads WHERE thread_key=?")
          .get(message.threadKey);
        if (!existing) {
          // Preserve a previous prospect archive only for messages older than it.
          const archive =
            message.prospectId == null
              ? null
              : (this.db
                  .query("SELECT archived_at FROM inbox_archives WHERE prospect_id=?")
                  .get(message.prospectId) as { archived_at: string } | null);
          this.db
            .query("INSERT INTO mailbox_threads(thread_key,archived_at) VALUES(?,?)")
            .run(
              message.threadKey,
              archive && message.at <= archive.archived_at ? archive.archived_at : null,
            );
        } else if (message.direction === "inbound") {
          // Historical backfill must not reopen a conversation already handled later.
          this.db
            .query(
              "UPDATE mailbox_threads SET archived_at=NULL WHERE thread_key=? AND archived_at < ?",
            )
            .run(message.threadKey, message.at);
        }
        return true;
      })
      .immediate();
  }

  /** Return one thread's messages in chronological order. */
  thread(key: string): MailboxMessage[] {
    return (
      this.db
        .query("SELECT data FROM mailbox_messages WHERE thread_key=? ORDER BY at,id")
        .all(key) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }

  /** How many messages one identity has stored, from the identity index. */
  countForIdentity(identityId: string): number {
    return (
      this.db
        .query("SELECT count(*) AS n FROM mailbox_messages WHERE identity_id=?")
        .get(identityId) as { n: number }
    ).n;
  }

  /** Every inbound message of these identities, unordered. */
  inboundFor(identityIds: string[]): MailboxMessage[] {
    if (!identityIds.length) return [];
    return (
      this.db
        .query(
          `SELECT data FROM mailbox_messages WHERE direction='inbound'
           AND identity_id IN (${identityIds.map(() => "?").join(",")})`,
        )
        .all(...identityIds) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }

  /** Every message of the threads in `scope`, unordered. */
  inThreads(scope: MailboxThreadScope): MailboxMessage[] {
    if (scope === "all") return this.all();
    if ("only" in scope) return this.thread(scope.only);
    const rows = this.db
      .query(
        `SELECT data FROM mailbox_messages WHERE thread_key IN (
           SELECT thread_key FROM mailbox_messages WHERE direction='inbound' AND prospect_id IS NOT NULL
           UNION SELECT value FROM json_each(?2)
           UNION SELECT thread_key FROM mailbox_messages
             WHERE rowid IN (SELECT rowid FROM mailbox_messages WHERE stored_at>=?1)
           UNION SELECT thread_key FROM mailbox_threads WHERE changed_at>=?1)`,
      )
      .all(scope.storedSince ?? null, JSON.stringify(scope.keys ?? [])) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data));
  }

  /** Return all stored mailbox messages with the newest first. */
  all(): MailboxMessage[] {
    return (
      this.db.query("SELECT data FROM mailbox_messages ORDER BY at DESC,id").all() as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data));
  }

  /**
   * Read only potential delivery notices, including legacy rows awaiting
   * classification. `since` bounds the rows by when they were stored, not by the
   * message's own date: a backfill imports old notices with an old `at`, and
   * windowing on `at` would skip them for good.
   */
  bounceCandidates(identityIds: string[], since?: string): MailboxMessage[] {
    if (!identityIds.length) return [];
    return (
      this.db
        .query(`SELECT data FROM mailbox_messages WHERE direction='inbound'
      AND identity_id IN (${identityIds.map(() => "?").join(",")})
      AND (? IS NULL OR stored_at >= ?) AND (json_extract(data, '$.bounces') IS NULL
      OR json_array_length(data, '$.bounces') > 0)`)
        .all(...identityIds, since ?? null, since ?? null) as { data: string }[]
    ).map((row) => JSON.parse(row.data));
  }

  /** List inbound messages eligible for an identity's inbox processing window. */
  inbound(identityId: string, since?: string, until?: string): MailboxMessage[] {
    return (
      this.db
        .query(`SELECT m.data FROM mailbox_messages m
      LEFT JOIN inbox_replies r ON r.id=m.id
      WHERE m.identity_id=? AND m.direction='inbound'
      AND (? IS NULL OR m.at >= ? OR (m.prospect_id IS NOT NULL AND (r.id IS NULL OR m.needs_processing=1)))
      AND (? IS NULL OR m.at < ?) ORDER BY m.at DESC,m.id`)
        .all(identityId, since ?? null, since ?? null, until ?? null, until ?? null) as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data));
  }

  health(identity: EmailIdentity): MailboxHealth | null {
    const health = this.state<MailboxHealth>(`health:${identity.id}`);
    if (!health || health.address.toLowerCase() !== identity.address?.toLowerCase()) return null;
    if (
      (health.status === "credentials_missing" || health.credentialsUnresolved) &&
      identity.sendVia !== "smtp"
    )
      return null;
    return health;
  }

  /** Read JSON state associated with an internal mailbox key. */
  state<T>(key: string): T | null {
    const row = this.db.query("SELECT data FROM mailbox_state WHERE key=?").get(key) as {
      data: string;
    } | null;
    return row ? JSON.parse(row.data) : null;
  }

  /** Upsert JSON state associated with an internal mailbox key. */
  setState(key: string, data: unknown): void {
    this.db
      .query(
        "INSERT INTO mailbox_state(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",
      )
      .run(key, JSON.stringify(data));
  }

  /** Read the user-visible state derived for a mailbox thread. */
  threadState(key: string): {
    unread: boolean;
    archivedAt: string | null;
    historyComplete: boolean;
  } {
    const row = this.db
      .query("SELECT archived_at,history_complete FROM mailbox_threads WHERE thread_key=?")
      .get(key) as { archived_at: string | null; history_complete: number } | null;
    const unread = this.db
      .query(
        "SELECT 1 FROM mailbox_messages WHERE thread_key=? AND direction='inbound' AND is_read=0 LIMIT 1",
      )
      .get(key);
    return {
      unread: Boolean(unread),
      archivedAt: row?.archived_at ?? null,
      historyComplete: Boolean(row?.history_complete),
    };
  }

  /** Mark a thread's provider-history import as complete. */
  markHistoryComplete(key: string): void {
    this.db
      .query("UPDATE mailbox_threads SET history_complete=1,changed_at=? WHERE thread_key=?")
      .run(new Date().toISOString(), key);
  }

  /** Snapshot-based mutations never hide or read a newly arrived message. */
  changeState(
    key: string,
    observedIds: string[],
    change: { read?: boolean; archived?: boolean },
  ): void {
    this.db
      .transaction(() => {
        const inbound = this.thread(key).filter((m) => m.direction === "inbound");
        if (!inbound.length) throw new Error("conversation not found");
        const observed = new Set(observedIds);
        if (change.archived && inbound.some((m) => !observed.has(m.id)))
          throw new Error("The conversation changed. Review the new reply before archiving.");
        if (change.read != null) {
          for (const m of inbound)
            if (observed.has(m.id))
              this.db
                .query("UPDATE mailbox_messages SET is_read=? WHERE id=?")
                .run(change.read ? 1 : 0, m.id);
          const cutoff = change.read
            ? (inbound
                .filter((m) => observed.has(m.id))
                .map((m) => m.at)
                .toSorted()
                .at(-1) ?? null)
            : null;
          this.db
            .query("UPDATE mailbox_threads SET last_read_at=? WHERE thread_key=?")
            .run(cutoff, key);
        }
        if (change.archived != null)
          this.db
            .query("UPDATE mailbox_threads SET archived_at=? WHERE thread_key=?")
            .run(change.archived ? new Date().toISOString() : null, key);
      })
      .immediate();
  }

  /** Associate every message in a thread with a workspace prospect. */
  associate(key: string, prospectId: number): void {
    this.db
      .transaction(() => {
        for (const m of this.thread(key)) {
          m.prospectId = prospectId;
          this.db
            .query("UPDATE mailbox_messages SET prospect_id=?,data=?,needs_processing=1 WHERE id=?")
            .run(prospectId, JSON.stringify(m), m.id);
          this.db.query("UPDATE inbox_replies SET prospect_id=? WHERE id=?").run(prospectId, m.id);
        }
      })
      .immediate();
  }

  /** Mark a matched inbound message as processed by cadence polling. */
  acknowledge(id: string, prospectId: number): void {
    this.db
      .query("UPDATE mailbox_messages SET needs_processing=0 WHERE id=? AND prospect_id=?")
      .run(id, prospectId);
  }

  /** Persist an updated reply classification and parsed bounce details. */
  reclassify(message: MailboxMessage, kind: ReplyKind, bounces?: ParsedBounce[]): void {
    if (message.kind === kind && message.bounces != null) return;
    // Bounces attached late re-stamp the row, as in `put`, so the bounce poll's
    // window still covers it however long ago it was stored.
    const lateBounces = message.bounces == null && bounces != null;
    this.db
      .transaction(() => {
        this.db
          .query(
            "UPDATE mailbox_messages SET data=?,needs_processing=CASE WHEN ? THEN 1 ELSE needs_processing END,stored_at=CASE WHEN ? THEN ? ELSE stored_at END WHERE id=?",
          )
          .run(
            JSON.stringify({ ...message, kind, bounces: bounces ?? message.bounces }),
            message.kind !== kind ? 1 : 0,
            lateBounces ? 1 : 0,
            new Date().toISOString(),
            message.id,
          );
        this.db.query("UPDATE inbox_replies SET kind=? WHERE id=?").run(kind, message.id);
        if (message.kind !== kind)
          this.db
            .query("UPDATE mailbox_threads SET changed_at=? WHERE thread_key=?")
            .run(new Date().toISOString(), message.threadKey);
      })
      .immediate();
  }

  /** Return the earliest recorded email outreach timestamp for backfill. */
  oldestOutreach(): string | null {
    const row = this.db
      .query(
        "SELECT min(created_at) AS at FROM sequence_events WHERE channel='email' AND status IN ('sent','delivered','replied')",
      )
      .get() as { at: string | null };
    return row.at
      ? new Date(row.at.replace(" ", "T") + (row.at.endsWith("Z") ? "" : "Z")).toISOString()
      : null;
  }
}
