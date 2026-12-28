import { Database } from "bun:sqlite";
import { openStateDatabase } from "./sqlite-open.ts";
import { createHash, randomUUID } from "node:crypto";

import { join } from "node:path";
import type {
  ReplyDraftSet,
  ReplySendState,
  ReplyStateRequest,
  ReplyThread,
} from "@oneshot-gtm/shared-types";
import { ReplyLearningStore } from "./reply-learning-store.ts";
import { sharedDir } from "./shared-db.ts";

/** Which conversations `list` returns: by prospect match, or only ones a reply can be drafted for. */
export interface ReplyListFilter {
  matched?: boolean;
  /** Only conversations that can be drafted, active since this ISO time. */
  draftableSince?: string;
}

type Row = {
  scope: string;
  data: string;
  archived_at: string | null;
  snoozed_until: string | null;
  observed: string;
  through_at: string | null;
  drafts: string | null;
  send: string | null;
};
export const replyContextVersion = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const humanReplyIds = (t: ReplyThread): string[] =>
  t.messages.filter((m) => m.direction === "inbound" && m.human && !m.deleted).map((m) => m.id);

/** Durable review state shared by channels. Email keys include the workspace; LinkedIn keys include the wallet/account. */
export class ReplyReviewStore {
  readonly db: Database;
  readonly learning: ReplyLearningStore;
  constructor(path = join(sharedDir(), "reply-review.sqlite")) {
    this.db = openStateDatabase(path, { busyTimeoutMs: 10000 });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS review_threads(key TEXT PRIMARY KEY, scope TEXT NOT NULL, data TEXT NOT NULL,
        archived_at TEXT, snoozed_until TEXT, observed TEXT NOT NULL DEFAULT '[]', through_at TEXT, drafts TEXT, send TEXT);
      CREATE TABLE IF NOT EXISTS review_leases(key TEXT PRIMARY KEY, token TEXT NOT NULL, until_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS review_sends(id TEXT PRIMARY KEY, thread_key TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS review_carries(from_key TEXT PRIMARY KEY, to_key TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_review_threads_scope ON review_threads(scope);
      CREATE INDEX IF NOT EXISTS idx_review_threads_matched ON review_threads(scope)
        WHERE json_extract(data, '$.prospectId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_review_sends_thread_key ON review_sends(thread_key);
    `);
    this.learning = new ReplyLearningStore(this.db);
  }
  close() {
    this.db.close();
  }
  private row(key: string): Row | null {
    return this.db.query<Row, [string]>("SELECT * FROM review_threads WHERE key=?").get(key);
  }
  private hydrate(row: Row, sent: ReplySendState[], now: number): ReplyThread {
    const t = JSON.parse(row.data) as ReplyThread;
    for (const s of sent) {
      if (
        !t.messages.some(
          (m) =>
            m.direction === "outbound" &&
            m.body.trim() === s.body.trim() &&
            Math.abs(Date.parse(m.at) - Date.parse(s.sentAt!)) < 60_000,
        )
      )
        t.messages.push({
          id: `sent:${s.id}`,
          direction: "outbound",
          human: true,
          body: s.body,
          at: s.sentAt!,
        });
    }
    t.messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    t.needsReply = t.messages.findLast((m) => m.human && !m.deleted)?.direction === "inbound";
    t.lastActivityAt = t.messages.at(-1)?.at ?? t.lastActivityAt;
    return {
      ...t,
      archivedAt: row.archived_at,
      snoozedUntil:
        row.snoozed_until && Date.parse(row.snoozed_until) > now ? row.snoozed_until : null,
      drafts: row.drafts ? JSON.parse(row.drafts) : null,
      send: row.send ? JSON.parse(row.send) : null,
    };
  }
  private sentByKeys(keys: readonly string[]): Map<string, ReplySendState[]> {
    const out = new Map<string, ReplySendState[]>();
    const chunk = 400;
    for (let i = 0; i < keys.length; i += chunk) {
      const slice = keys.slice(i, i + chunk);
      const placeholders = slice.map(() => "?").join(",");
      const rows = this.db
        .query<{ thread_key: string; data: string }, string[]>(
          `SELECT thread_key, data FROM review_sends WHERE thread_key IN (${placeholders})`,
        )
        .all(...slice);
      for (const r of rows) {
        const s = JSON.parse(r.data) as ReplySendState;
        if (s.status !== "sent" || !s.sentAt) continue;
        const list = out.get(r.thread_key);
        if (list) list.push(s);
        else out.set(r.thread_key, [s]);
      }
    }
    return out;
  }
  get(key: string, now = Date.now()): ReplyThread | null {
    const row = this.row(key);
    if (!row) return null;
    // A confirmed send is visible immediately, even before the provider's next capture.
    const sent = this.db
      .query<{ data: string }, [string]>("SELECT data FROM review_sends WHERE thread_key=?")
      .all(key)
      .map((r) => JSON.parse(r.data) as ReplySendState)
      .filter((s) => s.status === "sent" && s.sentAt);
    return this.hydrate(row, sent, now);
  }
  getMany(keys: readonly string[], now = Date.now()): Map<string, ReplyThread> {
    const out = new Map<string, ReplyThread>();
    const unique = [...new Set(keys)];
    if (unique.length === 0) return out;
    const rows: Array<Row & { key: string }> = [];
    const chunk = 400;
    for (let i = 0; i < unique.length; i += chunk) {
      const slice = unique.slice(i, i + chunk);
      const placeholders = slice.map(() => "?").join(",");
      rows.push(
        ...this.db
          .query<Row & { key: string }, string[]>(
            `SELECT * FROM review_threads WHERE key IN (${placeholders})`,
          )
          .all(...slice),
      );
    }
    const sends = this.sentByKeys(rows.map((r) => r.key));
    for (const row of rows) {
      out.set(row.key, this.hydrate(row, sends.get(row.key) ?? [], now));
    }
    return out;
  }
  list(scope: string, now = Date.now(), filter: ReplyListFilter = {}): ReplyThread[] {
    const where = ["scope=?"];
    const params = [scope];
    if (filter.matched != null)
      where.push(`json_extract(data, '$.prospectId') IS ${filter.matched ? "NOT " : ""}NULL`);
    if (filter.draftableSince != null) {
      // A date SQLite cannot read is kept: the caller checks each message itself.
      where.push(
        "json_extract(data, '$.canGenerate') AND ifnull(julianday(json_extract(data, '$.lastActivityAt')) >= julianday(?), 1)",
      );
      params.push(filter.draftableSince);
    }
    const rows = this.db
      .query<Row & { key: string }, string[]>(
        `SELECT * FROM review_threads WHERE ${where.join(" AND ")}`,
      )
      .all(...params);
    if (rows.length === 0) return [];
    const sends = this.sentByKeys(rows.map((r) => r.key));
    return rows.map((row) => this.hydrate(row, sends.get(row.key) ?? [], now));
  }
  /** What saving `t` over `old` writes, and whether it brings a hidden conversation back. */
  private change(old: Row | null, scope: string, t: ReplyThread) {
    const inbound = t.messages.filter((m) => m.direction === "inbound" && m.human && !m.deleted);
    const observed: string[] = old?.through_at ? JSON.parse(old.observed) : [];
    const wake =
      !!old?.through_at &&
      inbound.some(
        (m) => Date.parse(m.at) >= Date.parse(old.through_at!) && !observed.includes(m.id),
      );
    const { drafts: _drafts, send: _send, ...snapshot } = t;
    const data = JSON.stringify(snapshot);
    return { data, wake, unchanged: !!old && !wake && old.scope === scope && old.data === data };
  }
  private upsertInTransaction(scope: string, t: ReplyThread) {
    const old = this.row(t.key);
    const { data, wake, unchanged } = this.change(old, scope, t);
    if (unchanged) return;
    this.db
      .query(`INSERT INTO review_threads(key,scope,data,archived_at) VALUES(?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET scope=excluded.scope,data=excluded.data`)
      .run(t.key, scope, data, t.archivedAt);
    if (wake)
      this.db
        .query(
          "UPDATE review_threads SET archived_at=NULL,snoozed_until=NULL,through_at=NULL,observed='[]' WHERE key=?",
        )
        .run(t.key);
    if (!old && t.archivedAt) this.setState(t.key, "archive", humanReplyIds(t));
  }
  upsert(scope: string, t: ReplyThread) {
    this.db
      .transaction(() => {
        this.upsertInTransaction(scope, t);
      })
      .immediate();
  }
  upsertMany(items: ReadonlyArray<{ scope: string; thread: ReplyThread }>) {
    // Most conversations are the same as last time: only the rest take the write lock.
    const changed = items.filter(
      ({ scope, thread }) => !this.change(this.row(thread.key), scope, thread).unchanged,
    );
    if (changed.length === 0) return;
    this.db
      .transaction(() => {
        for (const item of changed) this.upsertInTransaction(item.scope, item.thread);
      })
      .immediate();
  }
  setState(key: string, action: ReplyStateRequest["action"], observed: string[], now = Date.now()) {
    return this.db
      .transaction(() => {
        const t = this.get(key, now);
        if (!t) throw new Error("Conversation not found");
        const human = t.messages.filter((m) => m.direction === "inbound" && m.human && !m.deleted);
        if (
          (action === "archive" || action === "snooze") &&
          human.some((m) => !observed.includes(m.id))
        )
          throw new Error("A new reply arrived. Refresh before hiding this conversation.");
        if (action === "snooze" && t.archivedAt)
          throw new Error("Restore this conversation before snoozing it");
        const archived =
          action === "archive"
            ? new Date(now).toISOString()
            : action === "restore"
              ? null
              : t.archivedAt;
        const until = action === "snooze" ? new Date(now + 5 * 86400_000).toISOString() : null;
        const through =
          human
            .map((m) => m.at)
            .toSorted()
            .at(-1) ?? new Date(now).toISOString();
        this.db
          .query(
            "UPDATE review_threads SET archived_at=?,snoozed_until=?,observed=?,through_at=? WHERE key=?",
          )
          .run(
            archived,
            until,
            JSON.stringify(observed),
            action === "archive" || action === "snooze" ? through : null,
            key,
          );
        return this.get(key, now)!;
      })
      .immediate();
  }
  saveDrafts(key: string, next: ReplyDraftSet, expectedRevision: number | null): ReplyDraftSet {
    return this.db
      .transaction(() => {
        const t = this.get(key);
        if (!t) throw new Error("Conversation not found");
        if (t.send && ["pending", "uncertain"].includes(t.send.status))
          throw new Error("A reply is still being sent");
        if ((t.drafts?.revision ?? null) !== expectedRevision)
          throw new Error("Draft changed in another window. Reload before saving.");
        const saved = {
          ...this.learning.validateDraft(t, next),
          revision: (expectedRevision ?? 0) + 1,
        };
        this.db
          .query("UPDATE review_threads SET drafts=? WHERE key=?")
          .run(JSON.stringify(saved), key);
        return saved;
      })
      .immediate();
  }
  /**
   * Gives a conversation the hidden copy's drafts and archive or snooze, once
   * per copy, each only when it has none of its own. `replies` are its human
   * replies with the hidden copy's message each copies: copies of replies the
   * archive or snooze saw count as seen, and any other from before it keeps it
   * from carrying. An unsaved conversation starts from the hidden copy's
   * snapshot until its own listing saves it.
   */
  carryOver(
    fromKey: string,
    toKey: string,
    replies: () => { id: string; at: string; heldId: string | null }[],
  ) {
    const done = this.db.query("SELECT 1 FROM review_carries WHERE from_key=?");
    if (done.get(fromKey)) return;
    this.db
      .transaction(() => {
        if (
          !this.db.query("INSERT OR IGNORE INTO review_carries VALUES(?,?)").run(fromKey, toKey)
            .changes
        )
          return;
        const from = this.row(fromKey);
        if (!from) return;
        this.db
          .query(
            "INSERT INTO review_threads(key,scope,data) SELECT ?,scope,json_set(data,'$.key',?) FROM review_threads WHERE key=? ON CONFLICT(key) DO NOTHING",
          )
          .run(toKey, toKey, fromKey);
        const to = this.row(toKey)!;
        if (!to.drafts && from.drafts)
          this.db.query("UPDATE review_threads SET drafts=? WHERE key=?").run(from.drafts, toKey);
        const snoozed = from.snoozed_until && Date.parse(from.snoozed_until) > Date.now();
        if (
          (from.archived_at || snoozed) &&
          !to.archived_at &&
          !to.snoozed_until &&
          !to.through_at
        ) {
          const through = from.through_at ?? from.archived_at ?? from.snoozed_until!;
          const covered = new Set(JSON.parse(from.observed) as string[]);
          const all = replies();
          const seen = all.filter((m) => m.heldId && covered.has(m.heldId));
          if (all.some((m) => !seen.includes(m) && Date.parse(m.at) <= Date.parse(through))) return;
          this.db
            .query(
              "UPDATE review_threads SET archived_at=?,snoozed_until=?,observed=?,through_at=? WHERE key=?",
            )
            .run(
              from.archived_at,
              snoozed ? from.snoozed_until : null,
              JSON.stringify(seen.map((m) => m.id)),
              through,
              toKey,
            );
        }
      })
      .immediate();
  }
  claim(key: string, duration = 240_000): string | null {
    const token = randomUUID();
    const r = this.db
      .query(
        `INSERT INTO review_leases VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET token=excluded.token,until_ms=excluded.until_ms WHERE until_ms<?`,
      )
      .run(key, token, Date.now() + duration, Date.now());
    return r.changes ? token : null;
  }
  /** Whether an unexpired lease holds `key`. */
  held(key: string): boolean {
    return !!this.db
      .query<{ one: number }, [string, number]>(
        "SELECT 1 AS one FROM review_leases WHERE key=? AND until_ms>=?",
      )
      .get(key, Date.now());
  }
  release(key: string, token: string) {
    this.db.query("DELETE FROM review_leases WHERE key=? AND token=?").run(key, token);
  }
  beginSend(key: string, send: ReplySendState, revision: number): ReplySendState {
    return this.db
      .transaction(() => {
        const t = this.get(key);
        if (!t?.drafts) throw new Error("Save the draft before sending");
        if (t.send?.id === send.id) return t.send;
        if (t.send && ["pending", "uncertain"].includes(t.send.status))
          throw new Error("The previous send is still pending. Check its status first.");
        if (t.drafts.revision !== revision || t.drafts.id !== send.generationId)
          throw new Error("Draft changed. Review it before sending.");
        this.db
          .query("UPDATE review_threads SET send=? WHERE key=?")
          .run(JSON.stringify(send), key);
        this.db
          .query("INSERT INTO review_sends VALUES(?,?,?)")
          .run(send.id, key, JSON.stringify(send));
        this.learning.snapshot(t, send);
        return send;
      })
      .immediate();
  }
  /** Save a send's new state and return the one now stored: a confirmed send is final. */
  updateSend(key: string, send: ReplySendState): ReplySendState {
    return this.db
      .transaction(() => {
        const t = this.get(key);
        if (t?.send?.id !== send.id) return send;
        if (t.send.status === "sent") return t.send;
        this.db
          .query("UPDATE review_threads SET send=? WHERE key=?")
          .run(JSON.stringify(send), key);
        this.db
          .query("UPDATE review_sends SET data=? WHERE id=?")
          .run(JSON.stringify(send), send.id);
        this.learning.confirm(key, send);
        if (send.status === "sent" && t.drafts?.id === send.generationId) {
          const empty = {
            ...t.drafts,
            revision: t.drafts.revision + 1,
            edits: { direct: "", technical: "", warm: "" },
          };
          this.db
            .query("UPDATE review_threads SET drafts=? WHERE key=?")
            .run(JSON.stringify(empty), key);
        }
        return send;
      })
      .immediate();
  }
}
let singleton: ReplyReviewStore | undefined;
export function getReplyReviewStore(): ReplyReviewStore {
  return (singleton ??= new ReplyReviewStore());
}
