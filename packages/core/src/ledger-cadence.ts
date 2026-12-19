import type { Database } from "bun:sqlite";
import {
  CADENCE_MAILBOX_CREDENTIALS_MISSING,
  LINKEDIN_SEND_PENDING,
  type CadenceEndReason,
} from "@oneshot-gtm/shared-types";
import { contactAllowedClause } from "./contact-optout.ts";
import {
  draftVersionAngle,
  draftWriterOf,
  type DraftDiscardReason,
  type DraftVersionStore,
} from "./ledger-drafts.ts";
import { QueueStore } from "./ledger-queue.ts";
import { toSqliteUtc } from "./time.ts";
import type { CadencePlanStep, ChannelEventRecord, SequenceEventRecord } from "./types.ts";

/**
 * Cadence persistence and transactions over a raw Database handle, including
 * reply attribution, stopping live email/LinkedIn cadences, and direct-mail
 * cadence plans. Ledger delegates its cadence methods here.
 */

/** Sentinel stored in `cadence_state.credentials_wait_identity` for a pool-wide wait (any mailbox clears it). */
export const CADENCE_WAIT_ANY_MAILBOX = "*";

/** A `cadence_state` row joined with the prospect details needed by cadence surfaces. */
export interface CadenceWithProspect {
  prospect_id: number;
  play_name: string;
  /** Channel the cadence runs on (channels.ts); 'email' unless enrolled from a LinkedIn touch. */
  channel: string;
  current_step: number;
  status: string;
  enrolled_at: string;
  next_due_at: string | null;
  last_polled_at: string | null;
  stop_reason: string | null;
  stop_note: string | null;
  stopped_at: string | null;
  next_step_draft_json: string | null;
  next_step_drafted_at: string | null;
  /**
   * ISO timestamp when a fire-and-forget send was claimed for this cadence.
   * Null = no send in flight. Survives server restart so the UI's "sending"
   * spinner doesn't get stranded by a `bun --watch` reload mid-SDK-call.
   */
  sending_started_at: string | null;
  /** Last send-failure message (truncated); cleared on any forward progress.
   *  Non-null = the most recent send attempt failed and nothing has succeeded
   *  since: drives the "send failed · retrying" row indicator. */
  last_send_error: string | null;
  /** ISO timestamp of `last_send_error`. */
  last_send_error_at: string | null;
  /** Mailbox identity owning a credentials-missing wait, `*` for pool-wide, or null when unset. */
  credentials_wait_identity?: string | null;
  /**
   * The offer the sequence carries, as JSON (`CadenceOfferJson`): written at
   * enrollment, changed only by `setCadenceOffer`, kept when the cadence
   * ends. Null while the sequence has none.
   */
  offer_json: string | null;
  /** The queue row the sequence started from; null when it started from none. */
  queue_id: number | null;
  /** An out-of-office holds the next step until this time (ISO); past = no hold. */
  held_until?: string | null;
  /** 'out-of-office' for a hold; 'left-company' / 'blocked' for a stop an auto-reply or a policy bounce made. */
  hold_reason?: string | null;
  /** The first day back the out-of-office gave (YYYY-MM-DD), when it gave one. */
  return_date?: string | null;
  prospect_email: string | null;
  prospect_name: string | null;
  prospect_company: string | null;
  prospect_title: string | null;
  prospect_linkedin_url: string | null;
  reply_channel: "email" | "linkedin" | null;
  replied_at: string | null;
}

/**
 * Subject as a thread key: reply/forward prefixes stripped (en/de/fr/es/sv/
 * pt/nl variants, repeated), case-folded, whitespace collapsed. Empty → null.
 */
function normalizeSubject(subject: string | null | undefined): string | null {
  if (!subject) return null;
  let s = subject.trim();
  // Each `\s*` is reachable by exactly one path, so a run of spaces can't be
  // split between two of them (CodeQL: polynomial backtracking).
  const prefix = /^(?:re|fw|fwd|aw|wg|sv|vs|rv|enc|tr|antw)(?:\s*\[\d+\])?\s*:\s*/i;
  while (prefix.test(s)) s = s.replace(prefix, "");
  s = s.replace(/\s+/g, " ").trim().toLowerCase();
  return s.length > 0 ? s : null;
}

/**
 * A cadence's offer as `cadence_state.offer_json` stores it. `offer` is the
 * whole offer (a plays `ProspectOffer`), or only `{offer, steps}` for an
 * intro whose send record kept nothing else. `origin` is `intro` when the
 * first message carried it (what was sent is fixed), `derived` when it was
 * written or chosen for the sequence later.
 *
 * `skip`, only while there is no offer (`offer` null): the offer writer's
 * refusal for the sequence (a plays `OfferSkip`: its why and the hash of the
 * input it read), written by `setCadenceOfferSkip`. Any offer
 * `setCadenceOffer` writes drops it.
 *
 * `close`: the offer the LinkedIn close makes after an emailed sequence, one
 * the emails did not (a plays `ProspectOffer`), written by
 * `setCadenceCloseOffer`. `closeSkip`: the writer found none to make (its
 * why and the product hash it read). `setCadenceOffer` keeps both, except a
 * close the new offer's text matches.
 */
export interface CadenceOfferJson {
  offer: Record<string, unknown> | null;
  candidates: unknown[];
  origin: "intro" | "derived";
  skip?: Record<string, unknown>;
  close?: Record<string, unknown>;
  closeSkip?: Record<string, unknown>;
}

/**
 * Enroll a prospect in a play's cadence. `offer` and `queueId` are stamped
 * on a new cadence; a re-enrolment keeps the ones it already has.
 */
export function enrollCadence(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    nextDueAt: string;
    channel?: string;
    offer?: CadenceOfferJson | null;
    queueId?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO cadence_state(prospect_id, play_name, current_step, status, next_due_at, channel,
                               offer_json, queue_id)
     VALUES(?, ?, 0, 'active', ?, ?, ?, ?)
     ON CONFLICT(prospect_id, play_name) DO UPDATE SET
       status = 'active',
       next_due_at = excluded.next_due_at,
       channel = excluded.channel,
       last_polled_at = NULL,
       stop_reason = NULL,
       stop_note = NULL,
       stopped_at = NULL,
       last_send_error = NULL,
       last_send_error_at = NULL,
       credentials_wait_identity = NULL,
       -- A sequence that ended (left, blocked) starts over without its old
       -- badge; a live one keeps an out-of-office hold.
       held_until = CASE WHEN cadence_state.status = 'active' THEN cadence_state.held_until END,
       hold_reason = CASE WHEN cadence_state.status = 'active' THEN cadence_state.hold_reason END,
       return_date = CASE WHEN cadence_state.status = 'active' THEN cadence_state.return_date END,
       offer_json = CASE
         WHEN json_valid(cadence_state.offer_json)
              AND json_type(cadence_state.offer_json, '$.offer') = 'object'
           THEN cadence_state.offer_json
         ELSE COALESCE(excluded.offer_json, cadence_state.offer_json)
       END,
       queue_id = COALESCE(cadence_state.queue_id, excluded.queue_id)
     WHERE cadence_state.status != 'stopped'`,
  ).run(
    input.prospectId,
    input.playName,
    input.nextDueAt,
    input.channel ?? "email",
    input.offer ? JSON.stringify(input.offer) : null,
    input.queueId ?? null,
  );
}

/**
 * Change the offer an active cadence carries, in one statement that lands
 * only while no send holds the cadence (`sending_started_at`), the same
 * guard `discardCadenceDraft` keeps. `offer` replaces the stored offer
 * whole; with `merge`, it is a JSON merge patch onto it (an approval stamp;
 * null deletes a key) and needs one stored. `candidates` absent keeps the
 * stored list, `origin` absent keeps the stored origin (`derived` when there
 * is none). `expect` is compare-and-set on the stored offer's keys (key →
 * scalar, null: absent), e.g. an approval bound to the offer the founder
 * read. The stored `close` and `closeSkip` are kept, except a close whose
 * text the new offer has. A write that changes what a draft restates
 * (`cadenceOfferKey`) drops the stored preview, its open versions closed as
 * `regenerate`; an approval stamp keeps it. False when nothing was written.
 */
export function setCadenceOffer(
  db: Database,
  drafts: DraftVersionStore,
  input: {
    prospectId: number;
    playName: string;
    offer: Record<string, unknown>;
    candidates?: unknown[];
    origin?: CadenceOfferJson["origin"];
    merge?: boolean;
    expect?: Record<string, string | null>;
  },
): boolean {
  const guards = Object.entries(input.expect ?? {});
  for (const [key] of guards) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`unsafe offer key: ${key}`);
  }
  const offerSql = input.merge
    ? "json_patch(json_extract(offer_json, '$.offer'), json(?))"
    : "json(?)";
  // A merge that leaves the text alone keeps any close: it differs by construction.
  const newText = typeof input.offer["offer"] === "string" ? input.offer["offer"] : null;
  const write = db.prepare(
    // The rebuilt object carries `close` and `closeSkip` over; json_remove then
    // drops each one absent (a null json_set wrote) or, for `close`, the one
    // the new offer now makes. '$.__kept' matches nothing.
    `UPDATE cadence_state
          SET offer_json = json_remove(
                json_set(
                  json_object(
                    'offer', ${offerSql},
                    'candidates', COALESCE(json(?), json(json_extract(offer_json, '$.candidates')), json('[]')),
                    'origin', COALESCE(?, json_extract(offer_json, '$.origin'), 'derived')),
                  '$.close', json(json_extract(offer_json, '$.close')),
                  '$.closeSkip', json(json_extract(offer_json, '$.closeSkip'))),
                CASE WHEN json_type(offer_json, '$.close') = 'object'
                          AND json_extract(offer_json, '$.close.offer') IS NOT ?
                     THEN '$.__kept' ELSE '$.close' END,
                CASE WHEN json_type(offer_json, '$.closeSkip') = 'object'
                     THEN '$.__kept' ELSE '$.closeSkip' END)
        WHERE prospect_id = ? AND play_name = ? AND status = 'active'
          AND sending_started_at IS NULL
          AND (offer_json IS NULL OR json_valid(offer_json))${
            input.merge ? "\n          AND json_type(offer_json, '$.offer') = 'object'" : ""
          }${guards.map(() => "\n          AND json_extract(offer_json, ?) IS ?").join("")}`,
  );
  const args = [
    JSON.stringify(input.offer),
    input.candidates ? JSON.stringify(input.candidates) : null,
    input.origin ?? null,
    newText,
    input.prospectId,
    input.playName,
    ...guards.flatMap(([key, value]) => [`$.offer.${key}`, value]),
  ];
  return db
    .transaction(() => {
      const before = cadenceOfferKey(db, input);
      if (write.run(...args).changes !== 1) return false;
      if (cadenceOfferKey(db, input) === before) return true;
      // The stored preview restates the offer this write replaced. No send
      // holds the row (the write's own guard), so none is shipping it.
      db.prepare(
        `UPDATE cadence_state
            SET next_step_draft_json = NULL, next_step_drafted_at = NULL
          WHERE prospect_id = ? AND play_name = ?`,
      ).run(input.prospectId, input.playName);
      drafts.closeAllForCadence(input.prospectId, input.playName, "discarded", "regenerate");
      return true;
    })
    .immediate();
}

/**
 * What a draft restates of a cadence's stored offer (text, steps, return) as
 * one comparable string; judge labels, approval stamps and the close are not
 * part of it. Null when there is no such cadence.
 */
export function cadenceOfferKey(
  db: Database,
  input: { prospectId: number; playName: string },
): string | null {
  const row = db
    .query(
      `SELECT json_array(json_extract(o, '$.offer.offer'), json_extract(o, '$.offer.steps'),
                         json_extract(o, '$.offer.return')) AS k
         FROM (SELECT CASE WHEN json_valid(offer_json) THEN offer_json END AS o
                 FROM cadence_state WHERE prospect_id = ? AND play_name = ?)`,
    )
    .get(input.prospectId, input.playName) as { k: string } | null;
  return row?.k ?? null;
}

/** `cadenceOfferKey` as it reads while `offer` is the stored offer, built by the same JSON functions. */
export function cadenceOfferKeyOf(db: Database, offer: Record<string, unknown>): string {
  const row = db
    .query(
      `SELECT json_array(json_extract(o, '$.offer'), json_extract(o, '$.steps'),
                         json_extract(o, '$.return')) AS k
         FROM (SELECT json(?) AS o)`,
    )
    .get(JSON.stringify(offer)) as { k: string };
  return row.k;
}

/**
 * Keep the offer the LinkedIn close makes (`close`), or the writer's finding
 * that there is none (`closeSkip`), on an active cadence that has an offer.
 * One of the two stands: writing either drops the other. Bound to
 * `activeOffer`, the active offer's text it was chosen against: an offer
 * changed meanwhile refuses it, and so does a close of that same text. Not
 * guarded on a send in flight: the close is written by the step being sent.
 * False when nothing was written.
 */
export function setCadenceCloseOffer(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    activeOffer: string;
    close?: Record<string, unknown>;
    closeSkip?: Record<string, unknown>;
  },
): boolean {
  const [key, drop, value] = input.close
    ? (["$.close", "$.closeSkip", input.close] as const)
    : input.closeSkip
      ? (["$.closeSkip", "$.close", input.closeSkip] as const)
      : [null, null, null];
  if (!key) return false;
  const closeText = typeof input.close?.["offer"] === "string" ? input.close["offer"] : null;
  if (closeText === input.activeOffer) return false;
  const r = db
    .prepare(
      `UPDATE cadence_state
          SET offer_json = json_set(json_remove(offer_json, ?), ?, json(?))
        WHERE prospect_id = ? AND play_name = ? AND status = 'active'
          AND json_valid(offer_json)
          AND json_type(offer_json, '$.offer') = 'object'
          AND json_extract(offer_json, '$.offer.offer') IS ?`,
    )
    .run(drop, key, JSON.stringify(value), input.prospectId, input.playName, input.activeOffer);
  return r.changes === 1;
}

/**
 * Keep the offer writer's refusal on an active cadence that has no offer, in
 * one statement guarded as `setCadenceOffer` is (active, no send holding
 * it), and only while `offer_json` holds no offer: a skip never stands
 * beside one. A cadence with no `offer_json` gets `{offer: null,
 * candidates: [], origin: 'derived', skip}`. With `replacing` (the stored
 * offer's text), a derived offer of that text is deleted with its
 * candidates and the skip takes its place: a weak offer written for the
 * sequence that a rewrite could not replace. Never the intro's own offer.
 * False when nothing was written.
 */
export function setCadenceOfferSkip(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    skip: Record<string, unknown>;
    replacing?: string;
  },
): boolean {
  if (input.replacing !== undefined) {
    const r = db
      .prepare(
        `UPDATE cadence_state
            SET offer_json = json_object('offer', json('null'), 'candidates', json('[]'),
                                         'origin', 'derived', 'skip', json(?))
          WHERE prospect_id = ? AND play_name = ? AND status = 'active'
            AND sending_started_at IS NULL
            AND json_valid(offer_json)
            AND json_extract(offer_json, '$.origin') IS NOT 'intro'
            AND json_extract(offer_json, '$.offer.offer') IS ?`,
      )
      .run(JSON.stringify(input.skip), input.prospectId, input.playName, input.replacing);
    return r.changes === 1;
  }
  const r = db
    .prepare(
      `UPDATE cadence_state
          SET offer_json = json_set(
                COALESCE(offer_json,
                         json_object('offer', json('null'), 'candidates', json('[]'), 'origin', 'derived')),
                '$.skip', json(?))
        WHERE prospect_id = ? AND play_name = ? AND status = 'active'
          AND sending_started_at IS NULL
          AND (offer_json IS NULL
               OR (json_valid(offer_json) AND json_type(offer_json, '$.offer') IS NOT 'object'))`,
    )
    .run(JSON.stringify(input.skip), input.prospectId, input.playName);
  return r.changes === 1;
}

/**
 * The queue row a cadence started from (`queue_id`), with its payload and
 * source. A cadence with no link falls back to the newest SENT row of the
 * play whose `$.email` is the prospect's address. Null when there is none
 * or its payload won't parse.
 */
export function cadenceQueueRow(
  db: Database,
  prospectId: number,
  playName: string,
): { id: number; payload: Record<string, unknown>; source: string } | null {
  const linked = db
    .query(
      `SELECT c.queue_id AS queue_id, p.email AS email, q.id AS id,
              q.payload_json AS payload_json, q.source AS source
         FROM cadence_state c
         JOIN prospects p ON p.id = c.prospect_id
         LEFT JOIN target_queue q ON q.id = c.queue_id
        WHERE c.prospect_id = ? AND c.play_name = ?`,
    )
    .get(prospectId, playName) as {
    queue_id: number | null;
    email: string | null;
    id: number | null;
    payload_json: string | null;
    source: string | null;
  } | null;
  if (linked?.queue_id != null) {
    if (linked.id == null || linked.payload_json == null) return null;
    try {
      const parsed: unknown = JSON.parse(linked.payload_json);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { id: linked.id, payload: parsed as Record<string, unknown>, source: linked.source ?? "" }
        : null;
    } catch {
      return null;
    }
  }
  const email = linked
    ? linked.email
    : (
        db.query("SELECT email FROM prospects WHERE id = ?").get(prospectId) as {
          email: string | null;
        } | null
      )?.email;
  if (!email?.trim()) return null;
  return new QueueStore(db).latestSentQueueRow(playName, email);
}

/** How many ids one `IN (...)` statement binds: well under SQLite's variable limit. */
const IN_CHUNK = 400;

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += IN_CHUNK) out.push(items.slice(i, i + IN_CHUNK));
  return out;
}

/** The parts of a cadence a queue row shows: its status and the offer it carries. */
export type QueueRowCadence = Pick<
  CadenceWithProspect,
  "prospect_id" | "play_name" | "status" | "offer_json" | "queue_id"
>;

/**
 * The cadence each queue row started, for a page of rows at once: the one
 * linked to the row (`queue_id`), else the cadence of the row's prospect on
 * its play (there is one per prospect and play). Keyed by queue row id; a
 * row with neither is absent. One statement per 400 rows.
 */
export function cadencesForQueueRows(
  db: Database,
  rows: ReadonlyArray<{ id: number; prospect_id: number | null; play_name: string }>,
): Map<number, QueueRowCadence> {
  const out = new Map<number, QueueRowCadence>();
  // An unlinked cadence goes to a row only when that row is the only one of
  // its prospect and play asked about; with several, which one started it is
  // unknown. Counted over every row, not per chunk.
  const rowsPerPair = new Map<string, number>();
  for (const r of rows) {
    if (r.prospect_id == null) continue;
    const key = `${r.prospect_id}|${r.play_name}`;
    rowsPerPair.set(key, (rowsPerPair.get(key) ?? 0) + 1);
  }
  for (const part of chunks(rows)) {
    const ids = part.map((r) => r.id);
    const prospectIds = [
      ...new Set(part.flatMap((r) => (r.prospect_id != null ? [r.prospect_id] : []))),
    ];
    const found = db
      .query(
        `SELECT prospect_id, play_name, status, offer_json, queue_id
           FROM cadence_state
          WHERE queue_id IN (${ids.map(() => "?").join(",")})${
            prospectIds.length > 0
              ? ` OR prospect_id IN (${prospectIds.map(() => "?").join(",")})`
              : ""
          }`,
      )
      .all(...ids, ...prospectIds) as QueueRowCadence[];
    const byQueue = new Map<number, QueueRowCadence>();
    const byPair = new Map<string, QueueRowCadence>();
    for (const c of found) {
      // A linked cadence belongs to its own row only; the prospect + play
      // fallback is for cadences that never got a link.
      if (c.queue_id != null) byQueue.set(c.queue_id, c);
      else byPair.set(`${c.prospect_id}|${c.play_name}`, c);
    }
    for (const r of part) {
      const key = r.prospect_id != null ? `${r.prospect_id}|${r.play_name}` : null;
      const c =
        byQueue.get(r.id) ??
        (key != null && rowsPerPair.get(key) === 1 ? byPair.get(key) : undefined);
      if (c) out.set(r.id, c);
    }
  }
  return out;
}

/**
 * The saved plan of each cadence's current enrolment (`getCadencePlan` for a
 * page of cadences), keyed `prospect_id|play_name`. A cadence with no plan
 * saved is absent. One statement per 400 prospects.
 */
export function cadencePlansFor(
  db: Database,
  cadences: ReadonlyArray<Pick<CadenceWithProspect, "prospect_id" | "play_name" | "enrolled_at">>,
): Map<string, CadencePlanStep[]> {
  const out = new Map<string, CadencePlanStep[]>();
  const wanted = new Map<string, string>();
  for (const c of cadences) wanted.set(`${c.prospect_id}|${c.play_name}`, c.enrolled_at);
  const prospectIds = [...new Set(cadences.map((c) => c.prospect_id))];
  for (const part of chunks(prospectIds)) {
    const rows = db
      .query(
        `SELECT prospect_id, play_name, enrollment, steps FROM cadence_plans
          WHERE prospect_id IN (${part.map(() => "?").join(",")})`,
      )
      .all(...part) as Array<{
      prospect_id: number;
      play_name: string;
      enrollment: string;
      steps: string;
    }>;
    for (const row of rows) {
      const key = `${row.prospect_id}|${row.play_name}`;
      if (wanted.get(key) !== row.enrollment) continue;
      out.set(key, JSON.parse(row.steps) as CadencePlanStep[]);
    }
  }
  return out;
}

/**
 * Move an active cadence's due time without advancing it. The LinkedIn
 * step waiting for an invite to be accepted checks again later instead of
 * being retried on every run.
 */
export function postponeCadence(
  db: Database,
  input: { prospectId: number; playName: string; nextDueAt: string },
): boolean {
  return (
    db
      .prepare(
        `UPDATE cadence_state SET next_due_at = ?
         WHERE prospect_id = ? AND play_name = ? AND status = 'active'`,
      )
      .run(input.nextDueAt, input.prospectId, input.playName).changes > 0
  );
}

/**
 * Hold an active cadence until `until` (an out-of-office): `next_due_at` and
 * `held_until` only ever move later, never earlier, so a second, shorter
 * notice cannot pull a step forward. `returnDate` is the date the reply gave.
 */
export function holdCadence(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    until: string;
    reason: string;
    returnDate?: string | null;
  },
): boolean {
  return (
    db
      .prepare(
        `UPDATE cadence_state SET
           next_due_at = CASE WHEN next_due_at IS NULL OR julianday(next_due_at) < julianday(?1)
                              THEN ?1 ELSE next_due_at END,
           return_date = CASE WHEN held_until IS NULL OR julianday(held_until) <= julianday(?1)
                              THEN ?4 ELSE return_date END,
           held_until = CASE WHEN held_until IS NULL OR julianday(held_until) < julianday(?1)
                             THEN ?1 ELSE held_until END,
           hold_reason = ?5
         WHERE prospect_id = ?2 AND play_name = ?3 AND status = 'active'`,
      )
      .run(input.until, input.prospectId, input.playName, input.returnDate ?? null, input.reason)
      .changes > 0
  );
}

/** Why an automatic reply or bounce stopped a cadence ('left-company' | 'blocked'). */
export function setCadenceHoldReason(
  db: Database,
  input: { prospectId: number; playName: string; reason: string },
): void {
  db.prepare(
    "UPDATE cadence_state SET hold_reason = ? WHERE prospect_id = ? AND play_name = ?",
  ).run(input.reason, input.prospectId, input.playName);
}

export function listActiveCadences(
  db: Database,
  opts: { dueByIso?: string } = {},
): CadenceWithProspect[] {
  const where: string[] = ["c.status = 'active'"];
  const args: unknown[] = [];
  if (opts.dueByIso) {
    where.push("(c.next_due_at IS NULL OR c.next_due_at <= ?)");
    args.push(opts.dueByIso);
  }
  const sql = `
    SELECT c.*, p.email AS prospect_email, p.name AS prospect_name, p.company AS prospect_company,
           p.title AS prospect_title, p.linkedin_url AS prospect_linkedin_url,
           (SELECT channel FROM (
              SELECT 'email' AS channel, received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL
              SELECT channel, occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS reply_channel,
           (SELECT at FROM (
              SELECT received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL
              SELECT occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS replied_at
    FROM cadence_state c
    JOIN prospects p ON p.id = c.prospect_id
    WHERE ${where.join(" AND ")}
    ORDER BY c.next_due_at ASC NULLS LAST
  `;
  return db.query(sql).all(...(args as never[])) as never;
}

export function listAllCadences(db: Database): CadenceWithProspect[] {
  const sql = `
    SELECT c.*, p.email AS prospect_email, p.name AS prospect_name, p.company AS prospect_company,
           p.title AS prospect_title, p.linkedin_url AS prospect_linkedin_url,
           (SELECT channel FROM (
              SELECT 'email' AS channel, received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL SELECT channel, occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS reply_channel,
           (SELECT at FROM (
              SELECT received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL SELECT occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS replied_at
    FROM cadence_state c
    JOIN prospects p ON p.id = c.prospect_id
    ORDER BY c.status ASC, c.next_due_at ASC NULLS LAST
  `;
  return db.query(sql).all() as never;
}

/**
 * Single cadence (joined with its prospect) by (prospect_id, play_name). An
 * index seek on the `cadence_state` PRIMARY KEY. Replaces the O(n)
 * `listAllCadences().find(...)` scan callers used to do per row.
 */
export function getCadence(
  db: Database,
  prospectId: number,
  playName: string,
): CadenceWithProspect | null {
  const sql = `
    SELECT c.*, p.email AS prospect_email, p.name AS prospect_name, p.company AS prospect_company,
           p.title AS prospect_title, p.linkedin_url AS prospect_linkedin_url,
           (SELECT channel FROM (
              SELECT 'email' AS channel, received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL SELECT channel, occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS reply_channel,
           (SELECT at FROM (
              SELECT received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL SELECT occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS replied_at
    FROM cadence_state c
    JOIN prospects p ON p.id = c.prospect_id
    WHERE c.prospect_id = ? AND c.play_name = ?
  `;
  return (db.query(sql).get(prospectId, playName) as CadenceWithProspect) ?? null;
}

/** All cadences for one prospect: index seek on cadence_state.prospect_id (PK prefix). */
export function listCadencesForProspect(db: Database, prospectId: number): CadenceWithProspect[] {
  const sql = `
    SELECT c.*, p.email AS prospect_email, p.name AS prospect_name, p.company AS prospect_company,
           p.title AS prospect_title, p.linkedin_url AS prospect_linkedin_url,
           (SELECT channel FROM (
              SELECT 'email' AS channel, received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL SELECT channel, occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS reply_channel,
           (SELECT at FROM (
              SELECT received_at AS at FROM inbox_replies WHERE prospect_id = p.id AND coalesce(kind,'human') = 'human'
              UNION ALL SELECT occurred_at AS at FROM channel_events WHERE prospect_id = p.id AND event_type = 'reply'
            ) ORDER BY at DESC LIMIT 1) AS replied_at
    FROM cadence_state c
    JOIN prospects p ON p.id = c.prospect_id
    WHERE c.prospect_id = ?
    ORDER BY c.status ASC, c.next_due_at ASC NULLS LAST
  `;
  return db.query(sql).all(prospectId) as never;
}

export function advanceCadence(
  db: Database,
  drafts: DraftVersionStore,
  input: {
    prospectId: number;
    playName: string;
    newStep: number;
    nextDueAt: string | null;
  },
): void {
  // Also clear any persisted next-step draft AND the sending marker. The
  // draft was for the OLD next step (stale after advance), and a successful
  // advance means the in-flight send for this row is done. /cadences will
  // surface a fresh "no preview yet" state.
  // A successful advance also clears any prior send-failure marker (the send
  // that just advanced us obviously succeeded).
  db.transaction(() => {
    // A preview that predates versioning is still the draft being sent:
    // seed it before the clear below erases the envelope.
    seedCadenceDraftVersion(db, drafts, input.prospectId, input.playName);
    db.prepare(
      `UPDATE cadence_state
       SET current_step = ?, next_due_at = ?, last_polled_at = datetime('now'),
           next_step_draft_json = NULL, next_step_drafted_at = NULL,
           sending_started_at = NULL,
           last_send_error = NULL, last_send_error_at = NULL,
           credentials_wait_identity = NULL
       WHERE prospect_id = ? AND play_name = ?`,
    ).run(input.newStep, input.nextDueAt, input.prospectId, input.playName);
    // The step just advanced past is the one the open draft was for, and
    // every cadence send is founder-reviewed. It was sent.
    drafts.close(
      { prospectId: input.prospectId, playName: input.playName, stepIndex: input.newStep },
      "sent",
    );
    // IMMEDIATE: the seed reads the stored preview before the clear.
  }).immediate();
}

/**
 * Slot + identity for a cadence's next-step draft versions, seeding a
 * version from the stored preview when the slot has none (ledger-drafts.ts
 * `seedFromStored`). Null when the cadence is gone.
 */
function seedCadenceDraftVersion(
  db: Database,
  drafts: DraftVersionStore,
  prospectId: number,
  playName: string,
): {
  slot: { prospectId: number; playName: string; stepIndex: number };
  playName: string;
  prospectKey: string;
  stepIndex: number;
} | null {
  const row = db
    .query(
      `SELECT c.current_step AS current_step, c.next_step_draft_json AS stored, p.email AS email
         FROM cadence_state c JOIN prospects p ON p.id = c.prospect_id
        WHERE c.prospect_id = ? AND c.play_name = ?`,
    )
    .get(prospectId, playName) as {
    current_step: number;
    stored: string | null;
    email: string | null;
  } | null;
  if (!row) return null;
  const stepIndex = row.current_step + 1;
  const key = {
    slot: { prospectId, playName, stepIndex },
    playName,
    prospectKey: row.email?.trim().toLowerCase() || `prospect:${prospectId}`,
    stepIndex,
  };
  drafts.seedFromStored({ ...key, stored: row.stored });
  return key;
}

/**
 * Record the last cadence send FAILURE so /cadences can show the row is
 * blocked upstream (vs. waiting on the founder). Cleared by advanceCadence /
 * setCadenceStatus on any forward progress. No-op if the row is gone.
 */
export function recordCadenceSendError(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    error: string;
    /** Mailbox owning a credentials-missing wait (`null` = pool-wide; omitted = legacy fallback). */
    waitIdentityId?: string | null;
  },
): void {
  const error = input.error.slice(0, 200);
  const waitIdentity =
    error === CADENCE_MAILBOX_CREDENTIALS_MISSING && input.waitIdentityId !== undefined
      ? (input.waitIdentityId ?? CADENCE_WAIT_ANY_MAILBOX)
      : null;
  db.prepare(
    `UPDATE cadence_state
     SET last_send_error = ?, last_send_error_at = datetime('now'),
         credentials_wait_identity = ?
     WHERE prospect_id = ? AND play_name = ?`,
  ).run(error, waitIdentity, input.prospectId, input.playName);
}

/**
 * Clear a cadence's send-failure marker, only while it still reads
 * `onlyIf` when that is given: the LinkedIn sweep clears its own "outcome
 * pending" note without erasing a newer failure.
 */
export function clearCadenceSendError(
  db: Database,
  input: { prospectId: number; playName: string; onlyIf?: string },
): void {
  db.prepare(
    `UPDATE cadence_state
     SET last_send_error = NULL, last_send_error_at = NULL, credentials_wait_identity = NULL
     WHERE prospect_id = ? AND play_name = ? AND (? IS NULL OR last_send_error = ?)`,
  ).run(input.prospectId, input.playName, input.onlyIf ?? null, input.onlyIf ?? null);
}

/** Sender identity recorded on step 0's receipt for a cadence, or null when absent. */
export function introSenderIdentityForCadence(
  db: Database,
  prospectId: number,
  playName: string,
): string | null {
  const row = db
    .query(
      `SELECT r.sender_identity AS sender_identity
       FROM sequence_events se
       JOIN receipts r ON r.id = se.receipt_id
       WHERE se.prospect_id = ? AND se.play_name = ? AND se.step_index = 0
         AND r.sender_identity IS NOT NULL
       ORDER BY se.id DESC
       LIMIT 1`,
    )
    .get(prospectId, playName) as { sender_identity: string | null } | null;
  return row?.sender_identity ?? null;
}

export interface WaitingCredentialsFilter {
  missingIdentityIds: ReadonlySet<string>;
  allIdentitiesMissing: boolean;
}

/** Active cadences currently waiting because their thread's mailbox is missing direct credentials. */
export function countCadencesWaitingForMailboxCredentials(
  db: Database,
  liveFilter?: WaitingCredentialsFilter,
): number {
  if (!liveFilter) {
    const row = db
      .query(
        `SELECT COUNT(*) AS n FROM cadence_state
         WHERE status = 'active' AND last_send_error = ?`,
      )
      .get(CADENCE_MAILBOX_CREDENTIALS_MISSING) as { n: number } | null;
    return row?.n ?? 0;
  }
  if (liveFilter.missingIdentityIds.size === 0) return 0;
  const rows = db
    .query(
      `SELECT
         sa.identity_id AS assigned_identity,
         cs.credentials_wait_identity AS wait_identity,
         (
           SELECT r.sender_identity
           FROM sequence_events se
           JOIN receipts r ON r.id = se.receipt_id
           WHERE se.prospect_id = cs.prospect_id
             AND se.play_name = cs.play_name
             AND se.step_index = 0
             AND r.sender_identity IS NOT NULL
           ORDER BY se.id DESC
           LIMIT 1
         ) AS intro_identity
       FROM cadence_state cs
       LEFT JOIN prospects p ON p.id = cs.prospect_id
       LEFT JOIN sender_assignments sa ON p.email IS NOT NULL AND lower(trim(p.email)) = sa.email
       WHERE cs.status = 'active' AND cs.last_send_error = ?`,
    )
    .all(CADENCE_MAILBOX_CREDENTIALS_MISSING) as Array<{
    assigned_identity: string | null;
    wait_identity: string | null;
    intro_identity: string | null;
  }>;
  let count = 0;
  for (const r of rows) {
    if (r.assigned_identity) {
      if (liveFilter.missingIdentityIds.has(r.assigned_identity)) count++;
    } else if (r.wait_identity === CADENCE_WAIT_ANY_MAILBOX) {
      if (liveFilter.allIdentitiesMissing) count++;
    } else if (r.wait_identity) {
      if (liveFilter.missingIdentityIds.has(r.wait_identity)) count++;
    } else if (r.intro_identity) {
      if (liveFilter.missingIdentityIds.has(r.intro_identity)) count++;
    } else if (liveFilter.allIdentitiesMissing) {
      count++;
    }
  }
  return count;
}

/**
 * Clear the missing-credentials wait state on active cadences bound to a
 * now-connected mailbox. A wait is bound the way execution and readers resolve it:
 * pinned sender, else the recorded hold identity (`*` = any mailbox), else the
 * legacy latest-intro fallback or any mailbox.
 */
export function clearMailboxCredentialsWaiting(db: Database, identityId: string): void {
  db.prepare(
    `UPDATE cadence_state
     SET last_send_error = NULL, last_send_error_at = NULL, credentials_wait_identity = NULL
     WHERE status = 'active'
       AND last_send_error = ?
       AND COALESCE(
         (
           SELECT sa.identity_id FROM prospects p
           JOIN sender_assignments sa ON lower(trim(p.email)) = sa.email
           WHERE p.id = cadence_state.prospect_id
         ),
         CASE
           WHEN credentials_wait_identity = ? THEN ?
           ELSE credentials_wait_identity
         END,
         (
           SELECT r.sender_identity FROM sequence_events se
           JOIN receipts r ON r.id = se.receipt_id
           WHERE se.prospect_id = cadence_state.prospect_id
             AND se.play_name = cadence_state.play_name
             AND se.step_index = 0
             AND r.sender_identity IS NOT NULL
           ORDER BY se.id DESC
           LIMIT 1
         ),
         ?
       ) = ?`,
  ).run(
    CADENCE_MAILBOX_CREDENTIALS_MISSING,
    CADENCE_WAIT_ANY_MAILBOX,
    identityId,
    identityId,
    identityId,
  );
}

export function setCadenceStatus(
  db: Database,
  drafts: DraftVersionStore,
  input: {
    prospectId: number;
    playName: string;
    status: "active" | "replied" | "breakup" | "completed" | "bounced" | "off-icp" | "unsubscribed";
  },
): void {
  // Non-active terminal states clear the persisted draft AND any send
  // marker. A replied / breakup / completed / bounced cadence shouldn't have
  // a sendable preview hanging around or a stuck "sending" flag. A reply /
  // breakup / completion / bounce also clears any stale send-failure marker
  // (for a bounce that marker is actively misleading: it reads as
  // "retrying", but a dead address will never accept a retry).
  db.prepare(
    `UPDATE cadence_state
     SET status = ?,
         next_step_draft_json = CASE WHEN ? = 'active' THEN next_step_draft_json ELSE NULL END,
         next_step_drafted_at = CASE WHEN ? = 'active' THEN next_step_drafted_at ELSE NULL END,
         sending_started_at = CASE WHEN ? = 'active' THEN sending_started_at ELSE NULL END,
         last_send_error = CASE WHEN ? = 'active' THEN last_send_error ELSE NULL END,
         last_send_error_at = CASE WHEN ? = 'active' THEN last_send_error_at ELSE NULL END,
         credentials_wait_identity = CASE WHEN ? = 'active' THEN credentials_wait_identity ELSE NULL END
     WHERE prospect_id = ? AND play_name = ?`,
  ).run(
    input.status,
    input.status,
    input.status,
    input.status,
    input.status,
    input.status,
    input.status,
    input.prospectId,
    input.playName,
  );
  // `breakup` is stamped only after the breakup step was sent (reviewed,
  // like every cadence send); every other terminal state abandons whatever
  // preview was open: no judgment on the draft was made.
  if (input.status === "breakup") {
    drafts.closeAllForCadence(input.prospectId, input.playName, "sent");
  } else if (input.status !== "active") {
    drafts.closeAllForCadence(input.prospectId, input.playName, "discarded", "abandoned");
  }
}

export function stopCadence(
  db: Database,
  drafts: DraftVersionStore,
  input: {
    prospectId: number;
    playName: string;
    /** A founder's stop reason, or `invite_timeout` when the connection request went unaccepted. */
    reason: Exclude<CadenceEndReason, "invite_expired">;
    note?: string;
    /**
     * The caller is the send worker that holds this cadence's sending marker
     * (claimCadenceSendingMarker) and has decided the cadence is over: a
     * terminal invitation, a meeting already held. Without this a stop is
     * refused while the marker is set, which is right for a Stop click racing
     * a send and wrong for the worker itself, whose refusal nobody reads.
     */
    holdingSendingMarker?: boolean;
  },
): boolean {
  let changed = false;
  db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE cadence_state
         SET status = 'stopped', stop_reason = ?, stop_note = ?, stopped_at = datetime('now'),
             next_due_at = NULL,
             next_step_draft_json = NULL, next_step_drafted_at = NULL,
             sending_started_at = NULL, last_send_error = NULL, last_send_error_at = NULL,
             credentials_wait_identity = NULL
         WHERE prospect_id = ? AND play_name = ? AND status = 'active'
           AND (sending_started_at IS NULL OR ? = 1)`,
      )
      .run(
        input.reason,
        input.note?.trim() || null,
        input.prospectId,
        input.playName,
        input.holdingSendingMarker ? 1 : 0,
      );
    changed = result.changes > 0;
    if (changed) {
      new QueueStore(db).expireBreakupReviveQueue(input.prospectId, "cadence stopped");
      drafts.closeAllForCadence(input.prospectId, input.playName, "discarded", "abandoned");
    }
  })();
  return changed;
}

/** The step id of the connection request an email cadence continues with onto LinkedIn. */
export const CONTINUATION_INVITE_STEP_ID = "linkedin:invite";

/**
 * Complete every active cadence whose next step is its LinkedIn connection
 * request (`linkedin:invite` in the saved plan), not yet sent, and due since
 * before `before`: stop reason `invite_expired`. A request that could not go
 * out in time (the invite share kept it waiting) is dropped rather than sent
 * late. One statement; a cadence mid-send, or whose invite's outcome is still
 * pending, is left alone. Returns the cadences it completed.
 */
export function expireUnsentLinkedInInvites(
  db: Database,
  drafts: DraftVersionStore,
  input: { before: Date; note: string },
): Array<{ prospect_id: number; play_name: string }> {
  return db.transaction(() => {
    const rows = db
      .query(
        `UPDATE cadence_state
            SET status = 'completed', stop_reason = 'invite_expired', stop_note = ?,
                stopped_at = datetime('now'), next_due_at = NULL,
                next_step_draft_json = NULL, next_step_drafted_at = NULL,
                last_send_error = NULL, last_send_error_at = NULL,
                credentials_wait_identity = NULL
          WHERE status = 'active' AND sending_started_at IS NULL
            AND next_due_at IS NOT NULL AND julianday(next_due_at) < julianday(?)
            AND last_send_error IS NOT ?
            AND EXISTS (
              SELECT 1 FROM cadence_plans cp
               WHERE cp.prospect_id = cadence_state.prospect_id
                 AND cp.play_name = cadence_state.play_name
                 AND cp.enrollment = cadence_state.enrolled_at
                 AND json_valid(cp.steps)
                 AND json_extract(cp.steps, '$[' || cadence_state.current_step || '].id') = ?
            )
            AND NOT EXISTS (
              SELECT 1 FROM sequence_events se
               WHERE se.prospect_id = cadence_state.prospect_id
                 AND se.play_name = cadence_state.play_name
                 AND se.step_index = cadence_state.current_step + 1
                 AND se.status IN ('sent','delivered','replied')
            )
          RETURNING prospect_id, play_name`,
      )
      .all(
        input.note,
        input.before.toISOString(),
        LINKEDIN_SEND_PENDING,
        CONTINUATION_INVITE_STEP_ID,
      ) as Array<{ prospect_id: number; play_name: string }>;
    for (const r of rows) {
      drafts.closeAllForCadence(r.prospect_id, r.play_name, "discarded", "abandoned");
    }
    return rows;
  })();
}

export function setCadenceDraft(
  db: Database,
  drafts: DraftVersionStore,
  input: {
    prospectId: number;
    playName: string;
    draft: {
      subject: string;
      body: string;
      flags: string[];
      payload: unknown;
      /** The config the preview was written under (`draftConfigKey` in plays). */
      configKey?: string;
    };
    /** Why the preview being replaced was discarded (ledger-drafts.ts); default `redraft`. */
    discardReason?: DraftDiscardReason;
    /**
     * The step and enrolment the preview was written for. A preview takes a
     * paid completion of several seconds, and the cadence may move on in that
     * time (a send, a logged call, a stop and re-enrol): then nothing is
     * stored, so a draft never lands on the step after the one it was for.
     * `stepId` is the plan step it was written for: a settings change can
     * replace the step at the same index of a saved plan. `offerKey` is the
     * offer it restates (`cadenceOfferKeyOf` the value drafted from): an offer
     * replaced since refuses it.
     */
    expect?: {
      currentStep: number;
      enrolledAt: string;
      stepId?: string;
      offerKey?: string | null;
    };
  },
): boolean {
  const draftedAtIso = new Date().toISOString();
  const json = JSON.stringify({ ...input.draft, draftedAt: draftedAtIso });
  return db
    .transaction(() => {
      if (input.expect) {
        const now = db
          .query(
            `SELECT current_step, enrolled_at, status FROM cadence_state
            WHERE prospect_id = ? AND play_name = ?`,
          )
          .get(input.prospectId, input.playName) as {
          current_step: number;
          enrolled_at: string;
          status: string;
        } | null;
        if (
          !now ||
          now.status !== "active" ||
          now.current_step !== input.expect.currentStep ||
          now.enrolled_at !== input.expect.enrolledAt
        )
          return false;
        if (input.expect.stepId !== undefined) {
          const plan = db
            .query(
              "SELECT steps FROM cadence_plans WHERE prospect_id=? AND play_name=? AND enrollment=?",
            )
            .get(input.prospectId, input.playName, now.enrolled_at) as { steps: string } | null;
          const planned = plan ? (JSON.parse(plan.steps) as CadencePlanStep[]) : null;
          if (planned && planned[now.current_step]?.id !== input.expect.stepId) return false;
        }
        if (
          input.expect.offerKey !== undefined &&
          cadenceOfferKey(db, input) !== input.expect.offerKey
        )
          return false;
      }
      // Seed from the preview this write replaces (a draft that predates
      // versioning) before the UPDATE erases it.
      const key = seedCadenceDraftVersion(db, drafts, input.prospectId, input.playName);
      db.prepare(
        `UPDATE cadence_state
       SET next_step_draft_json = ?, next_step_drafted_at = ?
       WHERE prospect_id = ? AND play_name = ?`,
      ).run(json, draftedAtIso, input.prospectId, input.playName);
      if (!key) return true;
      const payload = input.draft.payload as {
        kind?: unknown;
        angle?: unknown;
        voiceKey?: unknown;
        learningKey?: unknown;
        writer?: unknown;
      } | null;
      const voiceKey =
        payload && typeof payload === "object" && typeof payload.voiceKey === "string"
          ? payload.voiceKey
          : null;
      const learningKey =
        payload && typeof payload === "object" && typeof payload.learningKey === "string"
          ? payload.learningKey
          : null;
      // A LinkedIn message, connection request or known-connection skip is a
      // previewed non-email cadence draft; its version must not read as an email draft.
      // A call brief is the founder's notes for a call, not an email draft either.
      const channel =
        payload &&
        typeof payload === "object" &&
        (payload.kind === "linkedin_message" ||
          payload.kind === "linkedin_invite" ||
          payload.kind === "linkedin_connected")
          ? "linkedin"
          : payload && typeof payload === "object" && payload.kind === "call"
            ? "call"
            : undefined;
      drafts.open({
        ...key,
        subject: input.draft.subject,
        body: input.draft.body,
        flags: input.draft.flags,
        angle: draftVersionAngle(payload && typeof payload === "object" ? payload.angle : null),
        voiceKey,
        learningKey,
        // A templated LinkedIn step says so: its text is the workspace's copy, not founder style.
        writer: draftWriterOf(payload && typeof payload === "object" ? payload.writer : null),
        ...(channel ? { channel } : {}),
        ...(input.discardReason ? { discardReason: input.discardReason } : {}),
      });
      return true;
      // IMMEDIATE: the seed reads the stored preview before the UPDATE.
    })
    .immediate();
}

export function getCadenceDraft(
  db: Database,
  input: { prospectId: number; playName: string },
): {
  subject: string;
  body: string;
  flags: string[];
  payload: unknown;
  draftedAt: string;
  configKey?: string;
} | null {
  const row = db
    .query(
      `SELECT next_step_draft_json AS j FROM cadence_state
       WHERE prospect_id = ? AND play_name = ?`,
    )
    .get(input.prospectId, input.playName) as { j: string | null } | null;
  if (!row?.j) return null;
  try {
    return JSON.parse(row.j) as {
      subject: string;
      body: string;
      flags: string[];
      payload: unknown;
      draftedAt: string;
      configKey?: string;
    };
  } catch {
    return null;
  }
}

export function clearCadenceDraft(
  db: Database,
  drafts: DraftVersionStore,
  input: { prospectId: number; playName: string },
): void {
  db.prepare(
    `UPDATE cadence_state
     SET next_step_draft_json = NULL, next_step_drafted_at = NULL
     WHERE prospect_id = ? AND play_name = ?`,
  ).run(input.prospectId, input.playName);
  drafts.closeAllForCadence(input.prospectId, input.playName, "discarded", "abandoned");
}

/**
 * Drop an active cadence's stored next-step preview because what it was
 * written from changed (the sequence's offer), closing its open versions
 * with `reason`. Never while a send holds the row: that send ships the
 * preview it read. False when nothing matched: no such active cadence, or
 * a send in flight.
 */
export function discardCadenceDraft(
  db: Database,
  drafts: DraftVersionStore,
  input: { prospectId: number; playName: string; reason: DraftDiscardReason },
): boolean {
  return db
    .transaction(() => {
      const res = db
        .prepare(
          `UPDATE cadence_state
           SET next_step_draft_json = NULL, next_step_drafted_at = NULL
           WHERE prospect_id = ? AND play_name = ? AND status = 'active'
             AND sending_started_at IS NULL`,
        )
        .run(input.prospectId, input.playName);
      if (res.changes === 0) return false;
      drafts.closeAllForCadence(input.prospectId, input.playName, "discarded", input.reason);
      return true;
    })
    .immediate();
}

/**
 * Sweep stale `sending_started_at` markers (any non-null value when
 * `staleAgeMs` is 0, for cold-boot recovery). A matching sequence_event means
 * the send went out: clear the marker only; no event means it was stranded:
 * clear the marker but keep the draft. Returns swept rows; takes `now` +
 * `maxAgeMs` as args so tests don't fake the clock.
 */
export function sweepStaleCadenceSends(
  db: Database,
  input: { now: Date; maxAgeMs: number },
): Array<{
  prospectId: number;
  playName: string;
  startedAt: string;
  ageMs: number;
  actuallySent: boolean;
}> {
  const cutoffMs = input.now.getTime() - input.maxAgeMs;
  const rows = db
    .query(
      `SELECT prospect_id, play_name, current_step, sending_started_at
       FROM cadence_state
       WHERE sending_started_at IS NOT NULL`,
    )
    .all() as Array<{
    prospect_id: number;
    play_name: string;
    current_step: number;
    sending_started_at: string;
  }>;
  const swept: Array<{
    prospectId: number;
    playName: string;
    startedAt: string;
    ageMs: number;
    actuallySent: boolean;
  }> = [];
  const checkEvent = db.prepare(
    `SELECT 1 FROM sequence_events
     WHERE prospect_id = ? AND play_name = ? AND step_index = ?
       AND status IN ('sent','delivered','replied')
     LIMIT 1`,
  );
  const clear = db.prepare(
    `UPDATE cadence_state
     SET sending_started_at = NULL
     WHERE prospect_id = ? AND play_name = ?`,
  );
  for (const row of rows) {
    const startedMs = new Date(row.sending_started_at).getTime();
    if (Number.isFinite(startedMs) && startedMs > cutoffMs) continue; // still fresh
    const ageMs = Number.isFinite(startedMs) ? input.now.getTime() - startedMs : -1;
    // The in-flight step's step_index is `current_step + 1` (= nextIndex in the
    // engine): the marker is claimed while current_step still holds the OLD
    // value, and `recordSequenceEvent` writes at nextIndex. So "did the
    // in-flight send land?" checks current_step + 1. We also check current_step
    // to cover the race where advanceCadence already ran (current_step moved to
    // the sent step) but the marker hadn't been cleared yet.
    const sentInflight = checkEvent.get(row.prospect_id, row.play_name, row.current_step + 1);
    const sentAfterAdvance = checkEvent.get(row.prospect_id, row.play_name, row.current_step);
    const actuallySent = sentInflight != null || sentAfterAdvance != null;
    clear.run(row.prospect_id, row.play_name);
    swept.push({
      prospectId: row.prospect_id,
      playName: row.play_name,
      startedAt: row.sending_started_at,
      ageMs,
      actuallySent,
    });
  }
  return swept;
}

export function recordLinkedInReply(
  db: Database,
  drafts: DraftVersionStore,
  input: {
    prospectId: number;
    accountKey?: string;
    source: string;
    externalEventId: string;
    occurredAt: string;
    /** The message text, when the channel supplies one. Feeds the composer. */
    body?: string | null;
    /** The reply's label (REPLY_INTENTS), when the inbox store already has one. */
    intent?: string | null;
    /** The label fell under the classifier's confidence floor. */
    intentReview?: boolean;
  },
): {
  duplicate: boolean;
  prospectId: number;
  cadencesStopped: number;
  inFlightSends: number;
} {
  return db.transaction(() => {
    const existing = db
      .query(`SELECT * FROM channel_events WHERE source = ? AND external_event_id = ?`)
      .get(input.source, input.externalEventId) as
      | (ChannelEventRecord & { intent: string | null })
      | null;
    // Replay must suppress newly enrolled cadences even when the event already exists.
    const prospectId = existing?.prospect_id ?? input.prospectId;
    const intent = input.intent ?? null;
    const review = intent ? (input.intentReview ? 1 : 0) : null;
    if (!existing) {
      db.prepare(`INSERT INTO channel_events
        (source, external_event_id, prospect_id, channel, event_type, occurred_at, body,
         intent, intent_review)
        VALUES (?, ?, ?, 'linkedin', 'reply', ?, ?, ?, ?)`).run(
        input.source,
        input.externalEventId,
        prospectId,
        input.occurredAt,
        input.body?.trim() || null,
        intent,
        review,
      );
    } else if (intent && existing.intent == null) {
      // A label that landed after this row was written (every sync replays
      // delivery): fill it in. A row that has a label keeps it.
      db.prepare(
        `UPDATE channel_events SET intent = ?, intent_review = ? WHERE id = ? AND intent IS NULL`,
      ).run(intent, review, existing.id);
    }
    const suppressed = suppressCadencesForReply(db, drafts, prospectId, input.accountKey);
    // Analytics: the reply is credited to the LinkedIn message it answers, as
    // an email reply is to the email (markLatestStepReplied).
    const credited = latestLinkedInMessagePlayForProspect(db, prospectId);
    if (credited) {
      markLatestStepReplied(db, {
        prospectId,
        playName: credited,
        repliedAt: input.occurredAt,
        channel: "linkedin",
      });
    }
    return { duplicate: !!existing, prospectId, ...suppressed };
  })();
}

/**
 * Label recorded LinkedIn replies after the fact: the shared inbox store
 * labels a message once, possibly after it was delivered here. Returns the
 * prospects whose row it labelled.
 */
export function setLinkedInReplyIntent(
  db: Database,
  input: {
    source: string;
    externalEventId: string;
    intent: string;
    intentReview?: boolean;
    /** Only this prospect's row. */
    prospectId?: number;
  },
): number[] {
  return (
    db
      .query(
        `UPDATE channel_events SET intent = ?, intent_review = ?
          WHERE source = ? AND external_event_id = ? AND (? IS NULL OR prospect_id = ?)
          RETURNING prospect_id`,
      )
      .all(
        input.intent,
        input.intentReview ? 1 : 0,
        input.source,
        input.externalEventId,
        input.prospectId ?? null,
        input.prospectId ?? null,
      ) as Array<{ prospect_id: number }>
  ).map((r) => r.prospect_id);
}

/**
 * Label one recorded reply by its row id: a reply imported from another tool
 * has no OneShot event id to find it by. Returns whether a row was labelled.
 */
export function setChannelEventIntent(
  db: Database,
  input: { id: number; prospectId: number; intent: string; intentReview?: boolean },
): boolean {
  return (
    db
      .query(
        `UPDATE channel_events SET intent = ?, intent_review = ? WHERE id = ? AND prospect_id = ?`,
      )
      .run(input.intent, input.intentReview ? 1 : 0, input.id, input.prospectId).changes > 0
  );
}

/**
 * A LinkedIn opt-out without a reply row: an `opt_out` event, not a reply, so it
 * counts in no reply stats yet blocks contact like an unsubscribe label.
 */
export function recordLinkedInOptOut(
  db: Database,
  input: {
    prospectId: number;
    externalEventId: string;
    occurredAt: string;
    source?: "operator" | "oneshot-linkedin";
  },
): boolean {
  db.prepare(
    `INSERT INTO channel_events
       (source, external_event_id, prospect_id, channel, event_type, occurred_at, intent, intent_review)
     VALUES (?, ?, ?, 'linkedin', 'opt_out', ?, 'unsubscribe', 0)
     ON CONFLICT(source, external_event_id) DO UPDATE SET intent = 'unsubscribe'`,
  ).run(
    input.source ?? "oneshot-linkedin",
    input.externalEventId,
    input.prospectId,
    input.occurredAt,
  );
  return true;
}

/** Suppression is independent of inbox ownership and never creates or removes reply history. */
export function suppressCadencesForReply(
  db: Database,
  drafts: DraftVersionStore,
  prospectId: number,
  accountKey?: string,
): {
  cadencesStopped: number;
  inFlightSends: number;
} {
  return db
    .transaction(() => {
      if (accountKey) {
        db.exec(`CREATE TABLE IF NOT EXISTS linkedin_cadence_stops(
        id INTEGER PRIMARY KEY, account_key TEXT NOT NULL, prospect_id INTEGER NOT NULL,
        play_name TEXT NOT NULL, stopped_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
        db.query(`INSERT INTO linkedin_cadence_stops(account_key,prospect_id,play_name)
        SELECT ?,prospect_id,play_name FROM cadence_state WHERE prospect_id=? AND status IN ('active','paused')`).run(
          accountKey,
          prospectId,
        );
      }
      const live = db
        .query(
          `SELECT sending_started_at FROM cadence_state
         WHERE prospect_id = ? AND status IN ('active','paused')`,
        )
        .all(prospectId) as Array<{ sending_started_at: string | null }>;
      db.prepare(
        `UPDATE cadence_state
       SET status = 'replied', next_due_at = NULL,
           next_step_draft_json = NULL, next_step_drafted_at = NULL,
           last_send_error = NULL, last_send_error_at = NULL,
           credentials_wait_identity = NULL
       WHERE prospect_id = ? AND status IN ('active','paused')`,
      ).run(prospectId);
      drafts.closeAllForProspect(prospectId, "discarded", "abandoned");
      new QueueStore(db).expireBreakupReviveQueue(prospectId, "prospect replied");
      return {
        cadencesStopped: live.length,
        inFlightSends: live.filter((row) => row.sending_started_at != null).length,
      };
    })
    .immediate();
}

/** Stop future work on one live cadence without hiding a send already handed to a provider. */
function markCadenceReplied(
  db: Database,
  drafts: DraftVersionStore,
  prospectId: number,
  playName: string,
): void {
  db.prepare(
    `UPDATE cadence_state
     SET status = 'replied', next_due_at = NULL,
         next_step_draft_json = NULL, next_step_drafted_at = NULL,
         last_send_error = NULL, last_send_error_at = NULL,
         credentials_wait_identity = NULL
     WHERE prospect_id = ? AND play_name = ? AND status IN ('active','paused')`,
  ).run(prospectId, playName);
  drafts.closeAllForCadence(prospectId, playName, "discarded", "abandoned");
}

/**
 * Mark the latest sent step `replied`. A state transition of the existing
 * step, NOT a new event, so `sent` counts stay correct. Idempotent per
 * (prospect, play) via the NOT EXISTS guard; returns true on the one call
 * that flips a row. Stamps `replied_at` to the actual reply moment. The
 * row's `created_at` stays pinned to the original SEND time, so date-windowed
 * rollups (eventsByPlay, the Slack daily summary) must use replied_at, not
 * created_at, to count a reply on the day it happened rather than the day it
 * was sent. `repliedAt` defaults to now (the manual-reply / UI-send path,
 * where the moment of the call IS the reply); the background inbox poll
 * passes the inbound email's own `received_at` so a reply pulled from a
 * backlog page (arriving in this process well after it actually landed in
 * the mailbox) is still credited to the day it was actually sent, not the
 * day this poll happened to run.
 *
 * `channel` is where the reply arrived: `email` (the default) credits the
 * latest sent email; `linkedin` the latest sent LinkedIn message. A LinkedIn
 * invite is never flipped: it stays `sent`, the record every invite reader
 * (the sweep, the funnel, the guard) looks for.
 */
export function markLatestStepReplied(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    repliedAt?: string | null;
    channel?: "email" | "linkedin" | "call";
  },
): boolean {
  const channel = input.channel ?? "email";
  // datetime(?) normalizes any SQLite-recognized input (an ISO 8601 string
  // with 'T'/'Z', or the 'YYYY-MM-DD HH:MM:SS' form) to the latter. The
  // same format datetime('now') already writes everywhere else in this
  // table. Storing repliedAt un-normalized would make replied_at sort
  // lexicographically wrong against created_at / sinceIso / untilIso
  // (ISO's 'T' separator sorts after the space datetime('now') uses).
  const result = db
    .prepare(
      `UPDATE sequence_events SET status = 'replied', replied_at = datetime(COALESCE(?, 'now'))
       WHERE id = (
         SELECT id FROM sequence_events
         WHERE prospect_id = ? AND play_name = ? AND channel = ?
           AND status IN ('sent','delivered')
           AND NOT (${INVITE_EVENT_SQL})
         ORDER BY created_at DESC, id DESC LIMIT 1
       )
       AND NOT EXISTS (
         SELECT 1 FROM sequence_events
         WHERE prospect_id = ? AND play_name = ? AND status = 'replied'
       )`,
    )
    .run(
      input.repliedAt ?? null,
      input.prospectId,
      input.playName,
      channel,
      LINKEDIN_INVITE_KIND,
      input.prospectId,
      input.playName,
    );
  return result.changes > 0;
}

/**
 * Which play a LinkedIn reply belongs to: the one whose LinkedIn message
 * (not an invite) went to the prospect most recently. Null when none did.
 */
export function latestLinkedInMessagePlayForProspect(
  db: Database,
  prospectId: number,
): string | null {
  const row = db
    .query(
      `SELECT play_name FROM sequence_events
       WHERE prospect_id = ? AND channel = 'linkedin'
         AND status IN ('sent','delivered','replied')
         AND NOT (${INVITE_EVENT_SQL})
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(prospectId, LINKEDIN_INVITE_KIND) as { play_name: string } | null;
  return row?.play_name ?? null;
}

/**
 * Single source of truth for "a prospect replied to a cadence": writes both
 * planes in one transaction so they can't drift. Control plane
 * (`cadence_state.status='replied'`) is conservative: only a live cadence
 * (`active`/`paused`) flips, so a terminal sequence is never resurrected.
 * Analytics plane (sequence_events) is unconditional: the event is recorded
 * for ANY status: gating the two together silently drops replies that
 * arrive after a sequence finishes. Count replies on `eventRecorded` (true
 * exactly once per (prospect, play)); `newlyReplied` marks the control
 * transition.
 */
export function recordCadenceReply(
  db: Database,
  drafts: DraftVersionStore,
  input: { prospectId: number; playName: string; repliedAt?: string | null },
): {
  newlyReplied: boolean;
  eventRecorded: boolean;
} {
  return db.transaction(() => {
    const cad = getCadence(db, input.prospectId, input.playName);
    const newlyReplied = cad?.status === "active" || cad?.status === "paused";
    if (newlyReplied) {
      markCadenceReplied(db, drafts, input.prospectId, input.playName);
    }
    const eventRecorded = markLatestStepReplied(db, {
      prospectId: input.prospectId,
      playName: input.playName,
      repliedAt: input.repliedAt,
    });
    return { newlyReplied, eventRecorded };
  })();
}

/**
 * Which play an EMAIL reply belongs to. With a subject, the sent email whose
 * subject it threads on wins (reply prefixes in a few languages stripped, case
 * and whitespace ignored); otherwise, or when nothing matches, the prospect's
 * most recent sent email. Other channels (sms/voice/linkedin) are never
 * credited with an email reply. Null if never emailed.
 */
export function latestSentPlayForProspect(
  db: Database,
  prospectId: number,
  replySubject?: string | null,
): string | null {
  const wanted = normalizeSubject(replySubject);
  if (wanted) {
    const rows = db
      .query(
        `SELECT play_name, json_extract(metadata_json, '$.subject') AS subject
         FROM sequence_events
         WHERE prospect_id = ? AND channel = 'email'
           AND status IN ('sent','delivered','replied')
           AND json_extract(metadata_json, '$.subject') IS NOT NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .all(prospectId) as Array<{ play_name: string; subject: string }>;
    const hit = rows.find((r) => normalizeSubject(r.subject) === wanted);
    if (hit) return hit.play_name;
  }
  const row = db
    .query(
      `SELECT play_name FROM sequence_events
       WHERE prospect_id = ? AND channel = 'email'
         AND status IN ('sent','delivered','replied')
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(prospectId) as { play_name: string } | null;
  return row?.play_name ?? null;
}

/**
 * Record a reply and stop every live cadence for the prospect:
 * nobody keeps getting follow-ups after answering. Analytics: the reply is
 * credited to the play whose sent subject it threads on
 * (`Re: …`), else the most recent play that emailed them. Returns one entry
 * per play touched. `repliedAt` (default now) should be the inbound
 * email's own received/sent timestamp when known: see
 * markLatestStepReplied's note on why the background inbox poll must pass
 * it rather than let this stamp the moment the poll happened to run.
 */
export function recordProspectReply(
  db: Database,
  drafts: DraftVersionStore,
  prospectId: number,
  opts?: { subject?: string | null; repliedAt?: string | null },
): Array<{ playName: string; newlyReplied: boolean; eventRecorded: boolean }> {
  return db.transaction(() => {
    const credited = latestSentPlayForProspect(db, prospectId, opts?.subject);
    const out = new Map<string, { newlyReplied: boolean; eventRecorded: boolean }>();
    for (const cad of listCadencesForProspect(db, prospectId)) {
      const live = cad.status === "active" || cad.status === "paused";
      if (live) {
        markCadenceReplied(db, drafts, prospectId, cad.play_name);
      }
      out.set(cad.play_name, { newlyReplied: live, eventRecorded: false });
    }
    if (credited) {
      const eventRecorded = markLatestStepReplied(db, {
        prospectId,
        playName: credited,
        repliedAt: opts?.repliedAt,
      });
      out.set(credited, {
        newlyReplied: out.get(credited)?.newlyReplied ?? false,
        eventRecorded,
      });
    }
    new QueueStore(db).expireBreakupReviveQueue(prospectId, "prospect replied");
    return [...out].map(([playName, r]) => ({
      playName,
      newlyReplied: r.newlyReplied,
      eventRecorded: r.eventRecorded,
    }));
  })();
}

export function getCadencePlan(
  db: Database,
  prospectId: number,
  playName: string,
  enrollment: string,
): CadencePlanStep[] | null {
  const row = db
    .query("SELECT steps FROM cadence_plans WHERE prospect_id=? AND play_name=? AND enrollment=?")
    .get(prospectId, playName, enrollment) as { steps: string } | null;
  return row ? JSON.parse(row.steps) : null;
}

export function saveCadencePlan(
  db: Database,
  prospectId: number,
  playName: string,
  enrollment: string,
  steps: CadencePlanStep[],
): void {
  db.query(
    "INSERT INTO cadence_plans VALUES(?,?,?,?) ON CONFLICT(prospect_id,play_name,enrollment) DO UPDATE SET steps=excluded.steps",
  ).run(prospectId, playName, enrollment, JSON.stringify(steps));
}

/**
 * True when a (prospect, play, step) already has a terminal-sent
 * sequence_event. Pre-dispatch guard: a crash between recordSequenceEvent
 * and advanceCadence leaves current_step lagging the sent step. This stops
 * the re-send on the next due tick.
 */
export function hasSentSequenceEvent(
  db: Database,
  prospectId: number,
  playName: string,
  stepIndex: number,
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM sequence_events
         WHERE prospect_id = ? AND play_name = ? AND step_index = ?
           AND status IN ('sent','delivered','replied')
         LIMIT 1`,
      )
      .get(prospectId, playName, stepIndex) != null
  );
}

export function recordSequenceEvent(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    stepIndex: number;
    channel: SequenceEventRecord["channel"];
    status: SequenceEventRecord["status"];
    metadata?: unknown;
    /** Original recorded send time when recovering a completed LinkedIn send. */
    createdAt?: string;
    /** The send receipt this step produced: links the step to its billable call
     *  so an outcome (reply/deal) can tag the receipt's value. */
    receiptId?: number;
    /**
     * The provider's own bounce timestamp (DSN `bouncedAt`), for `status:
     * "bounced"` rows only. `created_at` is stamped at POLL/detection time:
     * this is the real occurrence time, so date-windowed rollups (the Slack
     * daily summary) attribute the bounce to the day it actually happened
     * rather than the day the mailbox happened to be polled.
     */
    bouncedAt?: string;
  },
): number {
  const stmt = db.prepare(`
    INSERT INTO sequence_events(prospect_id, play_name, step_index, channel, status, metadata_json, receipt_id, bounced_at, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, COALESCE(datetime(?), datetime('now')))
  `);
  const result = stmt.run(
    input.prospectId,
    input.playName,
    input.stepIndex,
    input.channel,
    input.status,
    input.metadata ? JSON.stringify(input.metadata) : null,
    input.receiptId ?? null,
    input.bouncedAt ?? null,
    input.createdAt ?? null,
  );
  return Number(result.lastInsertRowid);
}

/**
 * A play's prior steps for one prospect. Every send, plus a letter the
 * founder skipped (#610), so the cadence history says why step N never
 * went out. The conversation view (`listSequenceEventsForProspect`) stays
 * sends-only; so does every counter.
 */
/** `metadata_json.kind` on every LinkedIn invite event (the send and its withdrawal). */
export const LINKEDIN_INVITE_KIND = "linkedin_invite";

/**
 * A LinkedIn row that is an invite event (bind LINKEDIN_INVITE_KIND to its
 * `?`): the marker, or any step-0 LinkedIn row from before it. True only on
 * LinkedIn rows, so `NOT (…)` keeps every other channel.
 */
const INVITE_EVENT_SQL = `channel = 'linkedin' AND (
           step_index = 0
           OR COALESCE(CASE WHEN json_valid(metadata_json)
                            THEN json_extract(metadata_json, '$.kind') END = ?, 0)
         )`;

/**
 * Every LinkedIn invite event for a prospect and play, oldest first, whatever
 * its status: the invite send and any `withdrawn` event after it. An invite is
 * found by its `kind: "linkedin_invite"` marker at any step_index (a LinkedIn
 * step that continues an email cadence is not step 0), or, for rows that
 * predate the marker, as any step-0 LinkedIn row. The general listing below
 * leaves `withdrawn` out.
 */
export function listLinkedInInviteEvents(
  db: Database,
  prospectId: number,
  playName: string,
): SequenceEventRecord[] {
  return db
    .query(
      `SELECT * FROM sequence_events
       WHERE prospect_id = ? AND play_name = ? AND channel = 'linkedin'
         AND (
           step_index = 0
           OR CASE WHEN json_valid(metadata_json)
                   THEN json_extract(metadata_json, '$.kind') END = ?
         )
       ORDER BY id ASC`,
    )
    .all(prospectId, playName, LINKEDIN_INVITE_KIND) as SequenceEventRecord[];
}

/**
 * listLinkedInInviteEvents for many prospects in one query, every play,
 * oldest first: group by prospect_id and play_name.
 */
export function listLinkedInInviteEventsForProspects(
  db: Database,
  prospectIds: number[],
): SequenceEventRecord[] {
  if (prospectIds.length === 0) return [];
  return db
    .query(
      `SELECT * FROM sequence_events
       WHERE prospect_id IN (SELECT value FROM json_each(?)) AND channel = 'linkedin'
         AND (
           step_index = 0
           OR CASE WHEN json_valid(metadata_json)
                   THEN json_extract(metadata_json, '$.kind') END = ?
         )
       ORDER BY id ASC`,
    )
    .all(JSON.stringify(prospectIds), LINKEDIN_INVITE_KIND) as SequenceEventRecord[];
}

/**
 * Record a LinkedIn invite send (or its withdrawal) with the invite marker, so
 * `listLinkedInInviteEvents` finds it at any step. A first-touch invite is
 * step 0; a continuation invite takes the step after the cadence's current one
 * and must never claim step 0, which the cadence's own first touch owns:
 * refused when this prospect and play already have a non-LinkedIn step-0 send.
 */
export function recordLinkedInInviteEvent(
  db: Database,
  input: {
    prospectId: number;
    playName: string;
    stepIndex: number;
    status: "sent" | "withdrawn";
    metadata?: Record<string, unknown>;
  },
): number {
  if (!Number.isInteger(input.stepIndex) || input.stepIndex < 0) {
    throw new Error(`invalid LinkedIn invite step_index: ${input.stepIndex}`);
  }
  if (input.stepIndex === 0) {
    const owner = db
      .query(
        `SELECT 1 FROM sequence_events
         WHERE prospect_id = ? AND play_name = ? AND step_index = 0
           AND channel != 'linkedin' AND status IN ('sent','delivered','replied')
         LIMIT 1`,
      )
      .get(input.prospectId, input.playName);
    if (owner) {
      throw new Error(
        "a LinkedIn invite that continues a cadence can't be recorded at step 0: another channel owns the first touch",
      );
    }
  }
  return recordSequenceEvent(db, {
    prospectId: input.prospectId,
    playName: input.playName,
    stepIndex: input.stepIndex,
    channel: "linkedin",
    status: input.status,
    metadata: { ...input.metadata, kind: LINKEDIN_INVITE_KIND },
  });
}

/** One key of an `se` row's metadata, NULL when the JSON is invalid. */
const inviteMetaSql = (key: string): string =>
  `CASE WHEN json_valid(se.metadata_json) THEN json_extract(se.metadata_json, '$.${key}') END`;

/** A LinkedIn invite event under this alias, as listLinkedInInviteEvents finds them (one `?`: LINKEDIN_INVITE_KIND). */
const inviteRowSql = (alias: string): string => `${alias}.channel = 'linkedin'
            AND (
              ${alias}.step_index = 0
              OR CASE WHEN json_valid(${alias}.metadata_json)
                      THEN json_extract(${alias}.metadata_json, '$.kind') END = ?
            )`;

/**
 * Prospect and play of every sent LinkedIn invite that is still waiting on an
 * answer to be looked up, whatever its cadence's status: a reply or a stop
 * ends the cadence, not the invite, so an accept is still recorded and a
 * timed-out invite still withdrawn. Friend invites (#791) have no cadence and
 * are listed the same way. Only the newest invite of each prospect and play
 * counts. A timeout handoff ends the cadence but leaves the invite outstanding
 * on LinkedIn, so a later opt-out must still reach it.
 *
 * `opted_out` is 1 when the person asked not to be contacted (an unsubscribe
 * on any channel, or a cadence stopped as do-not-contact): the sweep then
 * withdraws the invite at once instead of at the timeout.
 */
export function listLinkedInInviteCadences(
  db: Database,
): Array<{ prospect_id: number; play_name: string; opted_out: number }> {
  const meta = inviteMetaSql;
  const invite = inviteRowSql;
  return (
    db
      .query(
        `SELECT se.prospect_id, se.play_name,
              CASE WHEN NOT (${contactAllowedClause(db)})
                     OR EXISTS (
                       SELECT 1 FROM cadence_state dnc
                        WHERE dnc.prospect_id = se.prospect_id AND dnc.status = 'stopped'
                          AND dnc.stop_reason = 'do_not_contact'
                     )
                   THEN 1 ELSE 0 END AS opted_out
         FROM sequence_events se
         JOIN prospects p ON p.id = se.prospect_id
        WHERE se.status = 'sent' AND ${invite("se")}
          AND se.id = (
            SELECT MAX(s2.id) FROM sequence_events s2
             WHERE s2.prospect_id = se.prospect_id AND s2.play_name = se.play_name
               AND s2.status = 'sent' AND ${invite("s2")}
          )
          AND ${meta("acceptedAt")} IS NULL
          AND (${meta("endedAt")} IS NULL
               OR ${meta("withdrawStatus")} IN ('sender_gone', 'attempts_exhausted'))
          AND COALESCE(${meta("inviteStatus")}, '') != 'already_connected'
          AND NOT EXISTS (
            SELECT 1 FROM sequence_events w
             WHERE w.prospect_id = se.prospect_id AND w.play_name = se.play_name
               AND w.id > se.id AND w.status = 'withdrawn' AND ${invite("w")}
          )
        ORDER BY se.prospect_id, se.play_name`,
      )
      // One `?` per invite() above, in order: se, s2, w.
      .all(LINKEDIN_INVITE_KIND, LINKEDIN_INVITE_KIND, LINKEDIN_INVITE_KIND) as Array<{
      prospect_id: number;
      play_name: string;
      opted_out: number;
    }>
  );
}

/**
 * Merge fields into a LinkedIn invite event's metadata (the acceptance time,
 * the last invitation status), and optionally mark the event `failed` (an
 * invite OneShot says was never sent must not count as one).
 */
export function updateLinkedInInviteEvent(
  db: Database,
  input: { id: number; status?: "failed"; metadata: Record<string, unknown> },
): boolean {
  const row = db.query(`SELECT metadata_json FROM sequence_events WHERE id = ?`).get(input.id) as {
    metadata_json: string | null;
  } | null;
  if (!row) return false;
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.metadata_json ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      current = parsed as Record<string, unknown>;
    }
  } catch {
    current = {};
  }
  const merged = JSON.stringify({ ...current, ...input.metadata });
  return (
    db
      .prepare(
        `UPDATE sequence_events SET metadata_json = ?, status = coalesce(?, status) WHERE id = ?`,
      )
      .run(merged, input.status ?? null, input.id).changes > 0
  );
}

export function listSequenceEventsForProspectPlay(
  db: Database,
  prospectId: number,
  playName: string,
): SequenceEventRecord[] {
  return db
    .query(
      `SELECT * FROM sequence_events
       WHERE prospect_id = ? AND play_name = ?
         AND status IN ('sent','delivered','replied','skipped')
       ORDER BY step_index ASC, id ASC`,
    )
    .all(prospectId, playName) as SequenceEventRecord[];
}

/** Pairs per query in listSequenceEventsForCadences: well under SQLite's expression depth of 1000. */
const CADENCE_PAIRS_PER_QUERY = 400;

/**
 * Bulk variant of listSequenceEventsForProspectPlay: one round-trip per 400
 * pairs, Map keyed `${prospect_id}|${play_name}`, same (step_index ASC, id
 * ASC) ordering. Index-served by idx_sequence_events_prospect_play.
 */
export function listSequenceEventsForCadences(
  db: Database,
  pairs: ReadonlyArray<{ prospectId: number; playName: string }>,
): Map<string, SequenceEventRecord[]> {
  const map = new Map<string, SequenceEventRecord[]>();
  if (pairs.length === 0) return map;
  // One OR term per pair: SQLite refuses an expression deeper than 1000, so a
  // page of more cadences than that is read in chunks. Each pair once, so a
  // repeated pair can't land in two chunks and double its rows.
  const unique = [...new Map(pairs.map((p) => [`${p.prospectId}|${p.playName}`, p])).values()];
  const rows: SequenceEventRecord[] = [];
  for (let i = 0; i < unique.length; i += CADENCE_PAIRS_PER_QUERY) {
    const chunk = unique.slice(i, i + CADENCE_PAIRS_PER_QUERY);
    const conditions = chunk.map(() => "(prospect_id = ? AND play_name = ?)").join(" OR ");
    const args: unknown[] = [];
    for (const p of chunk) {
      args.push(p.prospectId, p.playName);
    }
    rows.push(
      ...(db
        .query(
          `SELECT * FROM sequence_events
           WHERE (${conditions})
             AND status IN ('sent','delivered','replied','skipped')
           ORDER BY prospect_id ASC, play_name ASC, step_index ASC, id ASC`,
        )
        .all(...(args as never[])) as SequenceEventRecord[]),
    );
  }
  // A pair's rows all come from its one chunk, already in step order.
  for (const r of rows) {
    const key = `${r.prospect_id}|${r.play_name}`;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(r);
  }
  return map;
}

/**
 * Bodies of the most recent email sends for one play + step, newest first.
 * Feeds the opener-frequency lint: a follow-up step that keeps reaching for
 * the same opening words is a fingerprint, and only the ledger knows what
 * the last N sends actually opened with.
 *
 * Same status set as `latestSentEmailCopy`: 'sent' rows are UPDATEd in
 * place to 'replied', so matching only 'sent' would silently drop every
 * prospect who answered and skew the share.
 */
export function recentSentEmailBodies(
  db: Database,
  opts: { playName: string; stepIndex: number; limit?: number },
): string[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 40, 200));
  const rows = db
    .query(
      `SELECT metadata_json FROM sequence_events
       WHERE play_name = ? AND step_index = ?
         AND status IN ('sent', 'delivered', 'replied')
         AND channel = 'email' AND metadata_json IS NOT NULL
         AND json_valid(metadata_json)
         AND trim(coalesce(json_extract(metadata_json, '$.body'), '')) != ''
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(opts.playName, opts.stepIndex, limit) as Array<{ metadata_json: string }>;
  const out: string[] = [];
  for (const row of rows) {
    let body: unknown;
    try {
      body = (JSON.parse(row.metadata_json) as { body?: unknown }).body;
    } catch {
      continue;
    }
    if (typeof body === "string" && body.trim()) out.push(body);
  }
  return out;
}

/** Permanent manual-stop hold used only by breakup-revive's final send backstop. */
export function breakupReviveHoldFor(
  db: Database,
  prospectId: number,
): { reason: string; stopped_at: string } | null {
  return (
    (db
      .query(
        `SELECT stop_reason AS reason, stopped_at
         FROM cadence_state
         WHERE prospect_id = ? AND status = 'stopped'
           AND stop_reason IN ('not_a_fit', 'do_not_contact')
         ORDER BY stopped_at DESC
         LIMIT 1`,
      )
      .get(prospectId) as { reason: string; stopped_at: string }) ?? null
  );
}

/** Every sent step for a prospect across ALL plays. The outreach half of a conversation timeline. */
export function listSequenceEventsForProspect(
  db: Database,
  prospectId: number,
): SequenceEventRecord[] {
  return db
    .query(
      `SELECT * FROM sequence_events
       WHERE prospect_id = ?
         AND status IN ('sent','delivered','replied')
       ORDER BY created_at ASC, id ASC`,
    )
    .all(prospectId) as SequenceEventRecord[];
}

/**
 * Bulk variant of listSequenceEventsForProspect (#935): the sent steps of
 * every listed prospect, one `IN (...)` read per chunk of ids, Map keyed by
 * prospect id, same sends-only status set and the same (created_at ASC,
 * id ASC) order per prospect. A prospect with no sent step has no entry.
 */
export function listSequenceEventsForProspects(
  db: Database,
  prospectIds: readonly number[],
): Map<number, SequenceEventRecord[]> {
  const map = new Map<number, SequenceEventRecord[]>();
  for (const part of chunks(prospectIds)) {
    const rows = db
      .query(
        `SELECT * FROM sequence_events
         WHERE prospect_id IN (${part.map(() => "?").join(",")})
           AND status IN ('sent','delivered','replied')
         ORDER BY prospect_id ASC, created_at ASC, id ASC`,
      )
      .all(...part) as SequenceEventRecord[];
    for (const r of rows) {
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

/**
 * Every recorded step for a prospect across all plays: including bounced,
 * failed and unsubscribed ones, which `listSequenceEventsForProspect`
 * (the conversation view) filters out. `queued` rows are reservations,
 * not history. Oldest first.
 */
export function listAllSequenceEventsForProspect(
  db: Database,
  prospectId: number,
): SequenceEventRecord[] {
  return db
    .query(
      `SELECT * FROM sequence_events
       WHERE prospect_id = ? AND status != 'queued'
       ORDER BY created_at ASC, id ASC`,
    )
    .all(prospectId) as SequenceEventRecord[];
}

/** Inbound engagement on non-email channels (LinkedIn replies) for one prospect, oldest first. */
export function listChannelEventsForProspect(
  db: Database,
  prospectId: number,
): ChannelEventRecord[] {
  return db
    .query(`SELECT * FROM channel_events WHERE prospect_id = ? ORDER BY occurred_at ASC, id ASC`)
    .all(prospectId) as ChannelEventRecord[];
}

/**
 * Cross-play dedup (send side): has this prospect already received an initial
 * (step-0) touch under ANY play? The authoritative guard against first-touching
 * the same person twice. Mirrors the step-0 existence check in
 * sweepStaleCadenceSends. Note: deliberate re-engagement (breakup-revive)
 * bypasses this via sendDraftedEmail's `allowRecontact`.
 */
export function prospectHasFirstTouch(db: Database, prospectId: number): boolean {
  const row = db
    .query(
      `SELECT 1 FROM sequence_events
       WHERE prospect_id = ? AND step_index = 0
         AND status IN ('sent','delivered','replied')
       LIMIT 1`,
    )
    .get(prospectId);
  return row !== null && row !== undefined;
}

/** Whether `prospectId` has any outreach history (sequence_events). Calendar matcher tie-break. */
export function hasOutreachHistory(db: Database, prospectId: number): boolean {
  return (
    db.query(`SELECT 1 FROM sequence_events WHERE prospect_id = ? LIMIT 1`).get(prospectId) != null
  );
}

/** Most recent sequence_events timestamp for a prospect, or null with no history. Tie-break helper alongside `hasOutreachHistory`. */
export function lastOutreachAt(db: Database, prospectId: number): string | null {
  const row = db
    .query(`SELECT MAX(created_at) AS at FROM sequence_events WHERE prospect_id = ?`)
    .get(prospectId) as { at: string | null } | undefined;
  return row?.at ?? null;
}

/** How many sends: all plays, or one. */
export function countSends(db: Database, opts: { playName?: string } = {}): number {
  const sql = opts.playName
    ? "SELECT COUNT(*) AS n FROM sequence_events WHERE play_name = ? AND status IN ('sent', 'delivered', 'replied')"
    : "SELECT COUNT(*) AS n FROM sequence_events WHERE status IN ('sent', 'delivered', 'replied')";
  const args = opts.playName ? [opts.playName] : [];
  return (db.query(sql).get(...(args as never[])) as { n: number } | null)?.n ?? 0;
}

/** Fast existence check for onboarding / home metrics without scanning all sequence_events. */
export function hasAnySends(db: Database): boolean {
  return (
    db
      .query(
        "SELECT 1 AS ok FROM sequence_events WHERE status IN ('sent', 'delivered', 'replied') LIMIT 1",
      )
      .get() != null
  );
}

/** Count active cadences directly via idx_cadence_status without loading JSON blobs or reply subqueries. */
export function countActiveCadences(db: Database): number {
  return (
    (
      db.query("SELECT COUNT(*) AS n FROM cadence_state WHERE status = 'active'").get() as {
        n: number;
      } | null
    )?.n ?? 0
  );
}

/**
 * Per-play rollup of sequence_events, windowed by `sinceIso`/`untilIso`.
 *
 * By default every column windows on `created_at` alone: byte-for-byte the
 * pre-existing behaviour every current caller (home.ts's sentLast7d/
 * repliedLast7d, measure.ts's reply-rate %, weekly-review.ts) depends on,
 * which guarantees `replied <= sent` for any window: a reply can only be
 * counted once its originating send's `created_at` already falls inside
 * the same window.
 *
 * Pass `occurrenceWindow: true` to window `replied`/`bounced` on their OWN
 * occurrence column instead (COALESCEd onto `created_at` for older rows
 * that predate it), which the Slack daily summary needs so a reply or
 * bounce landing the day AFTER it was sent still shows up on the day it
 * actually happened rather than vanishing from every completed-day rollup:
 *   - `replied`: `COALESCE(replied_at, created_at)`: `markLatestStepReplied`
 *     flips the ORIGINAL sent row in place rather than inserting a new one,
 *     so that row's `created_at` stays pinned to the SEND time.
 *   - `bounced`: `COALESCE(bounced_at, created_at)`. A bounce DOES insert a
 *     fresh row, but `created_at` is stamped at POLL/detection time, not the
 *     provider's own bounce time; a poll resuming after downtime (or a
 *     delayed DSN) would otherwise misattribute the bounce to the wrong day.
 * This mode intentionally breaks the `replied <= sent` invariant for a
 * window whose reply/bounce occurrence lands inside it but whose send
 * predates it. That's why it's opt-in, scoped to the one caller that reads
 * `sent`/`replied`/`bounced` as independent daily counts rather than a
 * cohort funnel.
 */
export function eventsByPlay(
  db: Database,
  opts: { sinceIso?: string; untilIso?: string; occurrenceWindow?: boolean } = {},
): Array<{
  play_name: string;
  sent: number;
  delivered: number;
  replied: number;
  bounced: number;
}> {
  const createdClause: string[] = [];
  const repliedClause: string[] = [];
  const bouncedClause: string[] = [];
  const repliedCol = opts.occurrenceWindow ? "COALESCE(replied_at, created_at)" : "created_at";
  // created_at and replied_at are SQLite-form (replied_at is normalized on
  // write), so they compare as strings against SQLite-form bounds. bounced_at
  // is the provider's ISO timestamp: compare it by julianday, which reads both.
  const bouncedCol = opts.occurrenceWindow
    ? "COALESCE(julianday(bounced_at), julianday(created_at))"
    : "created_at";
  const bound = (name: string) => (opts.occurrenceWindow ? `julianday(${name})` : name);
  if (opts.sinceIso) {
    createdClause.push("created_at >= $sinceIso");
    repliedClause.push(`${repliedCol} >= $sinceIso`);
    bouncedClause.push(`${bouncedCol} >= ${bound("$sinceIso")}`);
  }
  if (opts.untilIso) {
    createdClause.push("created_at < $untilIso");
    repliedClause.push(`${repliedCol} < $untilIso`);
    bouncedClause.push(`${bouncedCol} < ${bound("$untilIso")}`);
  }
  const createdWindow = createdClause.length ? `(${createdClause.join(" AND ")})` : "1";
  const repliedWindow = repliedClause.length ? `(${repliedClause.join(" AND ")})` : "1";
  const bouncedWindow = bouncedClause.length ? `(${bouncedClause.join(" AND ")})` : "1";
  const params: Record<string, string> = {};
  if (opts.sinceIso) params["$sinceIso"] = toSqliteUtc(opts.sinceIso);
  if (opts.untilIso) params["$untilIso"] = toSqliteUtc(opts.untilIso);
  const sql = `
    SELECT
      play_name,
      SUM(CASE WHEN status IN ('sent', 'delivered', 'replied') AND ${createdWindow} THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN status IN ('delivered', 'replied') AND ${createdWindow} THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN status = 'replied' AND ${repliedWindow} THEN 1 ELSE 0 END) AS replied,
      SUM(CASE WHEN status = 'bounced' AND ${bouncedWindow} THEN 1 ELSE 0 END) AS bounced
    FROM sequence_events
    WHERE ${createdWindow} OR (status = 'replied' AND ${repliedWindow}) OR (status = 'bounced' AND ${bouncedWindow})
    GROUP BY play_name
  `;
  return db.query(sql).all(params) as Array<{
    play_name: string;
    sent: number;
    delivered: number;
    replied: number;
    bounced: number;
  }>;
}
