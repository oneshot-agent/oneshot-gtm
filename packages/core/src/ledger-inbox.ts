import type { Database } from "bun:sqlite";
import type { AutoReplySuccessor } from "./auto-reply.ts";
import type { ReplyKind } from "./reply-classify.ts";
import type { InboxReplyIntentDetails, InboxReplyRecord } from "./types.ts";

/**
 * Ledger-native inbox storage: mutable drafts, append-only sent replies, archive
 * state, inbound replies, classifications, and triage claims. Ledger delegates to
 * InboxStore. Provider mailbox messages live in mailbox-store.ts.
 */

/**
 * Keep reply keys consistent with prospect, bounce, and sender assignment keys
 * in Ledger: trim and lowercase.
 */
function canonEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Sentinel written into `inbox_replies.intent` by `claimInboxReplyForTriage`
 * to atomically mark "a caller is triaging this row right now" without
 * committing to a real category yet. Never a valid `TriageCategory` /
 * `ReplyIntent` value, and never read back as a classification: every reader
 * of `intent` (`listInboxReplyIntents`, the /inbox route, `POSITIVE_REPLY_INTENTS`
 * checks) only sees it during the brief window between the claim and the
 * winner's `setInboxReplyIntent` call overwriting it with the real result (or
 * NULL on failure): same transaction-scoped visibility any other in-flight
 * write has.
 */
export const INBOX_REPLY_TRIAGE_PENDING = "__triage_pending__";

/** How many ids one `IN (...)` statement binds: well under SQLite's variable limit. */
const IN_CHUNK = 400;

/**
 * The claim sentinel is bookkeeping, not a classification: every reader of
 * `intent` gets NULL back for it (#559), so the column's `ReplyIntent | null`
 * contract holds even during the window a triage call is in flight.
 */
function publicIntent(intent: string | null): string | null {
  return intent === INBOX_REPLY_TRIAGE_PENDING ? null : intent;
}

/** `inbox_replies.successor_json` read back; anything malformed reads as none. */
export function parseSuccessor(json: string | null | undefined): AutoReplySuccessor | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    if (!v || typeof v !== "object") return null;
    const out: AutoReplySuccessor = {};
    if (typeof v["name"] === "string" && v["name"]) out.name = v["name"];
    if (typeof v["email"] === "string" && v["email"]) out.email = v["email"];
    if (typeof v["queueId"] === "number" && Number.isInteger(v["queueId"]))
      out.queueId = v["queueId"];
    return out.name || out.email ? out : null;
  } catch {
    return null;
  }
}

export class InboxStore {
  constructor(private readonly db: Database) {}

  /**
   * Save (or overwrite) the single in-progress draft for an inbox thread.
   * Backs the /inbox composer's debounced auto-save so a refresh or navigation
   * away no longer discards the draft. Keyed by thread_key (see `inboxThreadKey`
   * in shared-types): Gmail thread_id, else the email id.
   *
   * `status` is recomputed by the CALLER on every save from the body's own
   * lint state (issue #480's `commits-terms` flag). Never trust a
   * client-sent value, so the caller passes the freshly-computed verdict.
   * `steer` is deliberately NOT part of this statement: an ordinary autosave
   * must never clobber a standing founder instruction. Use
   * `setInboxDraftSteer` for that.
   */
  upsertInboxDraft(input: {
    member?: string | null;
    threadKey: string;
    inboundEmailId: string;
    toEmail: string;
    subject: string;
    identityId: string | null;
    body: string;
    status?: "needs_decision" | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO inbox_drafts(thread_key, inbound_email_id, to_email, subject, identity_id, body, status, updated_at, edited_by)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_key) DO UPDATE SET
           inbound_email_id = excluded.inbound_email_id,
           to_email = excluded.to_email,
           subject = excluded.subject,
           identity_id = excluded.identity_id,
           body = excluded.body,
           status = excluded.status,
           updated_at = excluded.updated_at,
           edited_by = excluded.edited_by`,
      )
      .run(
        input.threadKey,
        input.inboundEmailId,
        input.toEmail,
        input.subject,
        input.identityId,
        input.body,
        input.status ?? null,
        new Date().toISOString(),
        input.member ?? null,
      );
  }

  /**
   * Persist the founder's standing redraft instruction for a thread (issue
   * #480's steer box). A no-op if the thread has no draft row yet (the
   * steer route always upserts a draft first, so this is only ever called
   * after that succeeds).
   */
  setInboxDraftSteer(threadKey: string, steer: string | null): void {
    this.db.prepare(`UPDATE inbox_drafts SET steer = ? WHERE thread_key = ?`).run(steer, threadKey);
  }

  /**
   * Persist a server-generated draft body (round-1 correction, #480's steer
   * flow): `steerRoute` computes a redraft and returned it to the client
   * without ever writing it back to `inbox_drafts`, so the debounced
   * autosave (which only fires on a body DIFF) never saw a change and the
   * redraft was lost on refresh/collapse. Mirrors `saveDraftRoute`'s body
   * write but leaves `steer` and every other column untouched. The standing
   * steer instruction is set separately via `setInboxDraftSteer` and must
   * survive this call.
   */
  setInboxDraftBody(threadKey: string, body: string, status: "needs_decision" | null): void {
    this.db
      .prepare(`UPDATE inbox_drafts SET body = ?, status = ?, updated_at = ? WHERE thread_key = ?`)
      .run(body, status, new Date().toISOString(), threadKey);
  }

  clearInboxDraft(threadKey: string): void {
    this.db.prepare(`DELETE FROM inbox_drafts WHERE thread_key = ?`).run(threadKey);
  }

  /**
   * Record a reply that was actually sent (append to history) and clear the
   * thread's draft in one transaction. History is append-only because we let
   * the founder reply again on the same thread.
   */
  recordInboxSent(input: {
    threadKey: string;
    toEmail: string;
    subject: string;
    body: string;
    identityId: string | null;
    requestId: string | null;
  }): void {
    this.db.transaction(() => {
      if (
        input.requestId &&
        this.db
          .query("SELECT 1 FROM inbox_sent WHERE request_id=? AND identity_id IS ? LIMIT 1")
          .get(input.requestId, input.identityId)
      )
        return;
      this.db
        .prepare(
          `INSERT INTO inbox_sent(thread_key, to_email, subject, body, identity_id, request_id, sent_at)
           VALUES(?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.threadKey,
          input.toEmail,
          input.subject,
          input.body,
          input.identityId,
          input.requestId,
          new Date().toISOString(),
        );
      this.db.prepare(`DELETE FROM inbox_drafts WHERE thread_key = ?`).run(input.threadKey);
    })();
  }

  /**
   * Bulk-read persisted reply state for the inbox list route: the saved draft
   * (if any) plus the sent history per thread. Mirrors the `byEmail` map the
   * list route builds for cadence context: one read, indexed by thread_key.
   */
  getInboxThreads(): Map<
    string,
    {
      draftBody: string | null;
      sent: { body: string; sentAt: string }[];
      steer: string | null;
      status: "needs_decision" | null;
    }
  > {
    const map = new Map<
      string,
      {
        draftBody: string | null;
        sent: { body: string; sentAt: string }[];
        steer: string | null;
        status: "needs_decision" | null;
      }
    >();
    const ensure = (key: string) => {
      let entry = map.get(key);
      if (!entry) {
        entry = { draftBody: null, sent: [], steer: null, status: null };
        map.set(key, entry);
      }
      return entry;
    };
    const drafts = this.db
      .query(`SELECT thread_key AS k, body AS b, steer AS s, status AS st FROM inbox_drafts`)
      .all() as Array<{ k: string; b: string; s: string | null; st: string | null }>;
    for (const d of drafts) {
      const entry = ensure(d.k);
      entry.draftBody = d.b;
      entry.steer = d.s;
      entry.status = d.st === "needs_decision" ? "needs_decision" : null;
    }
    const sent = this.db
      .query(`SELECT thread_key AS k, body AS b, sent_at AS t FROM inbox_sent ORDER BY sent_at ASC`)
      .all() as Array<{ k: string; b: string; t: string }>;
    for (const s of sent) ensure(s.k).sent.push({ body: s.b, sentAt: s.t });
    return map;
  }

  /**
   * Emails of every prospect with a recorded reply. The target list for the
   * inbox's known-replier fetch, so a reply is never lost to the live window.
   */
  listRepliedProspectEmails(): string[] {
    const rows = this.db
      .query(
        `SELECT DISTINCT p.email FROM sequence_events se
         JOIN prospects p ON p.id = se.prospect_id
         WHERE se.status = 'replied' AND p.email IS NOT NULL AND p.email != ''`,
      )
      .all() as Array<{ email: string }>;
    return rows.map((r) => r.email);
  }

  listInboxArchives(): Map<number, string> {
    const rows = this.db
      .query("SELECT prospect_id, archived_at FROM inbox_archives")
      .all() as Array<{ prospect_id: number; archived_at: string }>;
    return new Map(rows.map((r) => [r.prospect_id, r.archived_at]));
  }

  /** Compare the caller's visible replies under the same write lock as archiving. */
  archiveInboxConversation(
    prospectId: number,
    observedReplyIds: string[],
  ): "archived" | "stale" | "missing" {
    return this.db
      .transaction(() => {
        const current = this.listInboxRepliesForProspect(prospectId).map((r) => r.id);
        if (!current.length) return "missing" as const;
        const observed = new Set(observedReplyIds);
        if (observed.size !== current.length || current.some((id) => !observed.has(id)))
          return "stale" as const;
        this.db
          .query(
            "INSERT INTO inbox_archives(prospect_id, archived_at) VALUES (?, ?) ON CONFLICT(prospect_id) DO UPDATE SET archived_at=excluded.archived_at",
          )
          .run(prospectId, new Date().toISOString());
        return "archived" as const;
      })
      .immediate();
  }

  restoreInboxConversation(prospectId: number): void {
    this.db.query("DELETE FROM inbox_archives WHERE prospect_id=?").run(prospectId);
  }

  /**
   * Persist one inbound reply (full body) keyed by provider email id.
   * INSERT OR IGNORE: re-sweeps and double captures are no-ops. Returns true
   * when this call stored a NEW reply.
   */
  recordInboxReply(row: {
    id: string;
    threadKey: string;
    prospectId: number;
    playName?: string | null;
    fromEmail: string;
    subject?: string | null;
    body: string;
    receivedAt: string;
    sourceIdentityId?: string | null;
    threadId?: string | null;
    messageId?: string | null;
    kind?: ReplyKind | null;
  }): boolean {
    return this.db
      .transaction(() => {
        const res = this.db
          .query(
            `INSERT OR IGNORE INTO inbox_replies
           (id, thread_key, prospect_id, play_name, from_email, subject, body,
            received_at, source_identity_id, thread_id, message_id, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            row.id,
            row.threadKey,
            row.prospectId,
            row.playName ?? null,
            canonEmail(row.fromEmail),
            row.subject ?? null,
            row.body,
            row.receivedAt,
            row.sourceIdentityId ?? null,
            row.threadId ?? null,
            row.messageId ?? null,
            row.kind ?? null,
          );
        if (res.changes > 0) this.restoreInboxConversation(row.prospectId);
        else if (row.kind === "auto_permanent") {
          // A reply stored as a plain autoresponder before the classifier
          // learned its phrasing: a re-read escalates it, so the address is
          // suppressed. Never the other way round.
          this.db
            .query(
              "UPDATE inbox_replies SET kind = 'auto_permanent' WHERE id = ? AND kind = 'auto'",
            )
            .run(row.id);
        }
        return res.changes > 0;
      })
      .immediate();
  }

  /**
   * Store what an automatic reply says (auto-reply.ts). `escalate` turns an
   * `auto` row into `auto_permanent`, so a "left the company" notice the
   * rules missed suppresses the address like one they caught.
   */
  setInboxReplyAutoClassification(
    id: string,
    input: {
      reason: string;
      returnDate: string | null;
      successor: AutoReplySuccessor | null;
      escalate?: boolean;
    },
  ): void {
    this.db
      .query(
        `UPDATE inbox_replies SET auto_reason = ?, return_date = ?, successor_json = ?,
           auto_classified_at = ?,
           kind = CASE WHEN ? = 1 AND kind = 'auto' THEN 'auto_permanent' ELSE kind END
         WHERE id = ?`,
      )
      .run(
        input.reason,
        input.returnDate,
        input.successor ? JSON.stringify(input.successor) : null,
        new Date().toISOString(),
        input.escalate ? 1 : 0,
        id,
      );
  }

  /** The stored reading of an automatic reply; null when the row is missing or was never read. */
  getInboxReplyAutoClassification(id: string): {
    reason: string;
    returnDate: string | null;
    successor: AutoReplySuccessor | null;
  } | null {
    const row = this.db
      .query(
        `SELECT auto_reason, return_date, successor_json FROM inbox_replies
          WHERE id = ? AND auto_classified_at IS NOT NULL`,
      )
      .get(id) as {
      auto_reason: string | null;
      return_date: string | null;
      successor_json: string | null;
    } | null;
    if (!row?.auto_reason) return null;
    return {
      reason: row.auto_reason,
      returnDate: row.return_date,
      successor: parseSuccessor(row.successor_json),
    };
  }

  /** The stored readings of automatic replies by id; ids never read are absent. */
  listInboxReplyAutoClassifications(
    ids: readonly string[],
  ): Map<
    string,
    { reason: string; returnDate: string | null; successor: AutoReplySuccessor | null }
  > {
    const out = new Map<
      string,
      { reason: string; returnDate: string | null; successor: AutoReplySuccessor | null }
    >();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const rows = this.db
        .query(
          `SELECT id, auto_reason, return_date, successor_json FROM inbox_replies
            WHERE id IN (${part.map(() => "?").join(",")}) AND auto_reason IS NOT NULL`,
        )
        .all(...part) as Array<{
        id: string;
        auto_reason: string;
        return_date: string | null;
        successor_json: string | null;
      }>;
      for (const r of rows) {
        out.set(r.id, {
          reason: r.auto_reason,
          returnDate: r.return_date,
          successor: parseSuccessor(r.successor_json),
        });
      }
    }
    return out;
  }

  /** Automatic replies (`auto` / `auto_permanent`) received since `sinceIso`, oldest first. */
  listAutoRepliesSince(sinceIso: string): InboxReplyRecord[] {
    return this.db
      .query(
        `SELECT * FROM inbox_replies
          WHERE kind IN ('auto', 'auto_permanent')
            AND julianday(received_at) >= julianday(?)
          ORDER BY received_at ASC`,
      )
      .all(sinceIso) as InboxReplyRecord[];
  }

  /**
   * Set the sentiment/intent classification on an already-persisted reply
   * (issue #480). The triage call runs AFTER recordInboxReply so a triage
   * failure never loses the reply itself. `id IS` a no-op UPDATE if the row
   * somehow isn't there (e.g. a race), which is the correct behaviour: never
   * throw out of a best-effort classification path.
   */
  setInboxReplyIntent(
    id: string,
    intent: string | null,
    intentReason: string | null,
    details?: InboxReplyIntentDetails,
  ): void {
    if (!details || intent == null) {
      // A release (intent NULL) or a legacy caller: clear the details too so a
      // stale confidence never outlives the label it described. On a release,
      // intent_classified_at keeps the attempt time so the retry sweep can
      // back off a reply that keeps failing.
      this.db
        .prepare(
          `UPDATE inbox_replies SET intent = ?, intent_reason = ?, intent_confidence = NULL,
             intent_probs = NULL, intent_classifier = NULL, intent_cost_micros = NULL,
             intent_classified_at = ?, intent_review = 0
           WHERE id = ?`,
        )
        .run(intent, intentReason, new Date().toISOString(), id);
      return;
    }
    this.db
      .prepare(
        `UPDATE inbox_replies SET intent = ?, intent_reason = ?, intent_confidence = ?,
           intent_probs = ?, intent_classifier = ?, intent_cost_micros = ?,
           intent_classified_at = ?, intent_review = ?
         WHERE id = ?`,
      )
      .run(
        intent,
        intentReason,
        details.confidence ?? null,
        details.probabilities ? JSON.stringify(details.probabilities) : null,
        details.classifier ?? null,
        details.costMicros ?? null,
        new Date().toISOString(),
        details.review ? 1 : 0,
        id,
      );
  }

  /**
   * Atomically claim a persisted reply for triage (issue #558 round-1
   * correction). Two overlapping `pollInboxReplies()` calls (realistically:
   * the server's background scheduler tick and a manually-run `cadence
   * advance` CLI invocation) can both observe the same freshly-inserted row
   * with `intent` still NULL while the first call's `triageEmails()` await is
   * in flight. A bare re-check of the nullable `intent` column can't tell
   * "nobody has started triaging this yet" from "I already looked a moment
   * ago", so both callers would re-trigger the paid triage call and race on
   * the write-back. This flips `intent` from NULL to `INBOX_REPLY_TRIAGE_PENDING`
   * in the SAME statement that checks it's still NULL: SQLite serializes
   * writers, so only one caller's UPDATE can match a given row, and its
   * `changes` count is the claim. The winner must call `setInboxReplyIntent`
   * (real result) or release the claim (`setInboxReplyIntent(id, null, null)`
   * on failure) so a later poll can retry; the loser must skip triage
   * entirely for this row this poll.
   */
  claimInboxReplyForTriage(id: string): boolean {
    const res = this.db
      .prepare(`UPDATE inbox_replies SET intent = ? WHERE id = ? AND intent IS NULL`)
      .run(INBOX_REPLY_TRIAGE_PENDING, id);
    return res.changes > 0;
  }

  /**
   * Round-2 correction (#663, F-1): what a caller that just LOST
   * `claimInboxReplyForTriage` must read back before deciding whether it's
   * safe to run ordinary-reply bookkeeping for this row. Losing the claim
   * means one of two very different things: (a) an earlier poll already
   * fully triaged this row, and its real classification (including
   * `unsubscribe`) is sitting in the column right now, or (b) a
   * concurrently-running caller's `triageEmails()` await is still in
   * flight and hasn't written the real result back yet. Unlike
   * `listInboxReplyIntents` (which folds the pending sentinel into `null`
   * for UI/API readers: #559, an intentional simplification for display),
   * this distinguishes the two: `pending: true` tells the caller a result
   * is still unresolved so it must not guess "not unsubscribe" and fall
   * through to billing-relevant bookkeeping, while `pending: false` hands
   * back the real (possibly still-null, e.g. a previously *failed* triage)
   * classification to use exactly like a winning triage's own result.
   */
  peekInboxReplyIntent(id: string): { pending: boolean; intent: string | null } {
    const row = this.db.query(`SELECT intent FROM inbox_replies WHERE id = ?`).get(id) as
      | { intent: string | null }
      | undefined;
    const raw = row?.intent ?? null;
    return raw === INBOX_REPLY_TRIAGE_PENDING
      ? { pending: true, intent: null }
      : { pending: false, intent: raw };
  }

  /**
   * Cold-boot recovery for `claimInboxReplyForTriage` (round-2 correction,
   * #558): every other claim-marker in this ledger split (claimCadenceSendingMarker/
   * sweepStaleCadenceSends, claimQueueSendingMarker/sweepStaleQueueSends,
   * claimRunningTrigger/sweepStaleRunningTriggers, all ledger.ts) has a
   * paired sweep so a crash between the claim UPDATE and the try/catch's
   * release doesn't strand the marker forever. This one didn't: a process
   * death mid-triage left `intent = '__triage_pending__'` permanently on the
   * row. It could never be re-claimed (the claim UPDATE only matches
   * `intent IS NULL`) or classified again, and the non-`ReplyIntent` sentinel
   * was exposed to every reader of `intent` (`listInboxReplyIntents`, the
   * /inbox route). Unlike the other markers, the claim here has no
   * `started_at` column to age against. It's held only for the duration of
   * one in-process `await triageEmails(...)`, which cannot survive past that
   * process's death, so there's no `maxAgeMs`: cold boot (called once, like
   * the other sweeps, from apps/server/src/bin.ts) is the only moment a
   * stranded claim can be told apart from one a live process still holds.
   * Returns the number of rows reset so the caller can log it.
   *
   * Known trade-off: a claim held by a live `intel backfill-intent` CLI
   * process at the instant the server boots is cleared too, and the next
   * poll may re-claim that row. The cost is one duplicated triage call
   * (cents) whose result is the same category: last writer wins, no data
   * is lost. Telling the two apart would need a claim timestamp column and
   * an age-gated sweep; not worth a schema change for that window.
   */
  sweepStaleInboxReplyTriage(): number {
    const res = this.db
      .prepare(`UPDATE inbox_replies SET intent = NULL WHERE intent = ?`)
      .run(INBOX_REPLY_TRIAGE_PENDING);
    return res.changes;
  }

  /**
   * Bulk intent lookup for a set of provider email ids. The /inbox route's
   * badge needs the persisted (LLM-classified) intent per visible reply
   * without an N+1 query. Empty input short-circuits (SQLite's `IN ()` is
   * invalid syntax, not just slow).
   */
  listInboxReplyIntents(ids: string[]): Map<
    string,
    {
      intent: string | null;
      intentReason: string | null;
      intentConfidence: number | null;
      intentReview: boolean;
      intentClassifier: string | null;
    }
  > {
    if (ids.length === 0) return new Map();
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT id, intent, intent_reason AS intentReason, intent_confidence AS intentConfidence,
                intent_review AS intentReview, intent_classifier AS intentClassifier
         FROM inbox_replies
         WHERE id IN (${placeholders})`,
      )
      .all(...ids) as Array<{
      id: string;
      intent: string | null;
      intentReason: string | null;
      intentConfidence: number | null;
      intentReview: number | null;
      intentClassifier: string | null;
    }>;
    return new Map(
      rows.map((r) => [
        r.id,
        {
          intent: publicIntent(r.intent),
          intentReason: r.intentReason,
          intentConfidence: r.intentConfidence ?? null,
          intentReview: r.intentReview === 1,
          intentClassifier: r.intentClassifier ?? null,
        },
      ]),
    );
  }

  /** All persisted inbound replies for one prospect, oldest first. */
  /**
   * Recent human replies on one play carrying one of the given intents
   * (#813): the objections a campaign-angle suggestion reads. Automated and
   * opt-out replies never qualify, whatever their label.
   */
  listRepliesByIntentForPlay(
    playName: string,
    intents: readonly string[],
    limit = 20,
  ): InboxReplyRecord[] {
    if (intents.length === 0) return [];
    return this.db
      .query(
        `SELECT * FROM inbox_replies
          WHERE play_name = ? AND COALESCE(kind, 'human') = 'human'
            AND intent IN (${intents.map(() => "?").join(",")})
          ORDER BY received_at DESC LIMIT ?`,
      )
      .all(playName, ...intents, Math.max(1, Math.floor(limit))) as InboxReplyRecord[];
  }

  listInboxRepliesForProspect(prospectId: number): InboxReplyRecord[] {
    const rows = this.db
      .query(`SELECT * FROM inbox_replies WHERE prospect_id = ? ORDER BY received_at ASC, id ASC`)
      .all(prospectId) as InboxReplyRecord[];
    for (const r of rows) if (r.intent === INBOX_REPLY_TRIAGE_PENDING) r.intent = null;
    return rows;
  }

  /**
   * Bulk variant of listInboxRepliesForProspect (#935): every persisted
   * reply of every listed prospect, one `IN (...)` read per chunk of ids,
   * Map keyed by prospect id, the same (received_at ASC, id ASC) order per
   * prospect and the same pending-triage normalization. A prospect with no
   * reply has no entry.
   */
  listInboxRepliesForProspects(prospectIds: readonly number[]): Map<number, InboxReplyRecord[]> {
    const map = new Map<number, InboxReplyRecord[]>();
    for (let i = 0; i < prospectIds.length; i += IN_CHUNK) {
      const part = prospectIds.slice(i, i + IN_CHUNK);
      const rows = this.db
        .query(
          `SELECT * FROM inbox_replies
            WHERE prospect_id IN (${part.map(() => "?").join(",")})
            ORDER BY prospect_id ASC, received_at ASC, id ASC`,
        )
        .all(...part) as InboxReplyRecord[];
      for (const r of rows) {
        if (r.intent === INBOX_REPLY_TRIAGE_PENDING) r.intent = null;
        let list = map.get(r.prospect_id);
        if (!list) {
          list = [];
          map.set(r.prospect_id, list);
        }
        list.push(r);
      }
    }
    return map;
  }

  /** Provider ids of every persisted reply: dedupe set for capture passes. */
  listInboxReplyIds(): Set<string> {
    const rows = this.db.query(`SELECT id FROM inbox_replies`).all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Every persisted HUMAN reply with no intent classification yet (issue
   * #480). The backfill target for `oneshot-gtm intel backfill-intent` and
   * for any pre-#480 install's existing history. `COALESCE(kind,'human')`
   * mirrors the same predicate `listSentOutcomeRows` uses: pre-v23 rows with
   * a NULL kind read as human everywhere.
   */
  listUntriagedHumanReplies(limit = 200, sinceIso?: string): InboxReplyRecord[] {
    return this.db
      .query(
        `SELECT * FROM inbox_replies
         WHERE COALESCE(kind, 'human') = 'human' AND intent IS NULL AND received_at >= ?
         ORDER BY received_at ASC
         LIMIT ?`,
      )
      .all(sinceIso ?? "", limit) as InboxReplyRecord[];
  }

  /**
   * Untriaged human replies the live poll can no longer reach: received
   * between `sinceIso` and `beforeIso` (the poll window's lower edge), still
   * NULL because the classify call failed. Older history is left to the
   * operator's `backfill-intent`. A failed attempt stamps
   * `intent_classified_at` on release, so rows attempted after `retryBeforeIso`
   * wait, and never-tried rows go first: a reply that always fails cannot hold
   * the batch. Bounded, for the scheduler's retry sweep.
   */
  listStaleUntriagedHumanReplies(opts: {
    beforeIso: string;
    sinceIso: string;
    retryBeforeIso: string;
    limit?: number;
  }): InboxReplyRecord[] {
    return this.db
      .query(
        `SELECT * FROM inbox_replies
         WHERE COALESCE(kind, 'human') = 'human' AND intent IS NULL
           AND received_at < ? AND received_at >= ?
           AND (intent_classified_at IS NULL OR intent_classified_at < ?)
         ORDER BY COALESCE(intent_classified_at, '') ASC, received_at ASC
         LIMIT ?`,
      )
      .all(
        opts.beforeIso,
        opts.sinceIso,
        opts.retryBeforeIso,
        opts.limit ?? 25,
      ) as InboxReplyRecord[];
  }

  /**
   * Every human reply (labelled or not, never one mid-triage), oldest first,
   * optionally since `sinceIso`. The target of `intel backfill-intent
   * --reclassify`.
   */
  listHumanRepliesForReclassify(
    opts: { sinceIso?: string; limit?: number } = {},
  ): InboxReplyRecord[] {
    const args: unknown[] = [INBOX_REPLY_TRIAGE_PENDING];
    let where = `COALESCE(kind, 'human') = 'human' AND (intent IS NULL OR intent != ?)`;
    if (opts.sinceIso) {
      where += ` AND received_at >= ?`;
      args.push(opts.sinceIso);
    }
    args.push(opts.limit ?? 1000);
    return this.db
      .query(`SELECT * FROM inbox_replies WHERE ${where} ORDER BY received_at ASC LIMIT ?`)
      .all(...(args as string[])) as InboxReplyRecord[];
  }

  /** Prospects that have at least one persisted reply, most recent activity first. */
  listProspectIdsWithReplies(): number[] {
    const rows = this.db
      .query(
        `SELECT prospect_id, MAX(received_at) AS last FROM inbox_replies
         GROUP BY prospect_id ORDER BY last DESC`,
      )
      .all() as Array<{ prospect_id: number }>;
    return rows.map((r) => r.prospect_id);
  }
}
