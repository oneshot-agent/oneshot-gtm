import {
  describeSkippedCountry,
  isDecisionReason,
  mergeCountry,
  parseCountryEntry,
  resolveCountryFromPayload,
  type CountrySource,
  type DecisionReason,
} from "@oneshot-gtm/shared-types";
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { currentCountries, isCountrySkipped } from "./config.ts";
import {
  DraftVersionStore,
  draftVersionAngle,
  draftWriterOf,
  type DraftDiscardReason,
} from "./ledger-drafts.ts";
import { safeParseJsonRecord } from "./json.ts";
import { extractBusinessAddress } from "./mail-address.ts";
import { humanDecisionWhereSql } from "./labels.ts";
import { toSqliteUtc } from "./time.ts";
import { audienceIdOf } from "./audiences.ts";
import { channelOf, OUTREACH_CHANNELS, type OutreachChannel, rowChannelFor } from "./channels.ts";
import { CONTACTED_ELSEWHERE_FLAG } from "./shared-db.ts";
import { canonicalLinkedInProfileKey } from "./ledger-prospects.ts";
import { describeDoNotContact, doNotContactMatch, queuePayloadIdentity } from "./do-not-contact.ts";
import { titleCompanyHold, withTitleConflictNote } from "./title-employer.ts";
import type {
  IcpDecisionExample,
  ProspectPriority,
  QueueListFilters,
  QueueOfferSkipFilter,
  QueuePhoneLookup,
  QueueRow,
  QueueSearchOpts,
  QueueShowFilter,
  QueueSearchRow,
  QueueStatus,
  SentOutcomeRawRow,
  QualifiedOutcomeExample,
} from "./types.ts";

/**
 * Queue persistence and transactions over a raw Database handle. Ledger creates
 * one store after migration. Sent rows must never be re-approved: status updates
 * and sending claims both guard against a non-null sent_at.
 *
 * Ledger.setQueueProspectId handles mailing-address seeding across domains; this
 * store only updates prospect_id. Cadence reply handlers use their own QueueStore
 * to expire breakup-revive rows.
 */

/** An audience's weight in the day's first messages (`Audience.share`). */
export interface AudienceShare {
  audience: string;
  share: number;
}

export interface DequeueOpts {
  playName: string;
  limit?: number;
  leaseSeconds?: number;
  /** Share the rows out by audience. Absent or empty: the oldest first. */
  shares?: readonly AudienceShare[];
  /** Countries whose LinkedIn rows go first; omitted reads workspace config. */
  firstCountries?: readonly string[];
}

/** The audience a row's payload names; NULL for none, or a payload that is not JSON. */
export const ROW_AUDIENCE = `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.audience') END`;

const QUEUE_STATUSES: readonly QueueStatus[] = [
  "pending",
  "approved",
  "rejected",
  "sent",
  "expired",
];

/** Escape a user term for `LIKE ? ESCAPE '\'` so `%` and `_` match literally. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const ICP_EXAMPLE_FIELDS = [
  "title",
  "url",
  "summary",
  "author",
  "description",
  "postTitle",
  "postUrl",
  "repo",
  "repoUrl",
  "eventName",
  "eventUrl",
  "company",
] as const;

/** Keep classifier examples useful without returning enriched contact data. */
/** Only explicit fit judgments teach the ICP; `FIT_DECISION_REASONS` in shared-types. */
const FIT_REASON_SQL = "AND decision_reason IN ('fit','wrong_audience','wrong_person')";

function icpExampleCandidate(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const source = payload as Record<string, unknown>;
  return Object.fromEntries(
    ICP_EXAMPLE_FIELDS.flatMap((field) => {
      const value = source[field];
      return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? [[field, value] as const]
        : [];
    }),
  );
}

/**
 * Canonical form for matching prospect emails: trim + lowercase. Mirrors
 * `Ledger`'s own `canonEmail` (ledger.ts) and `delivery-health.ts`'s copy, so
 * cross-play dedupe stays keyed identically to the rest of the ledger.
 * Duplicated rather than imported/exported across the module boundary for
 * the same reason `delivery-health.ts` duplicates it: a 3-line pure helper,
 * not worth widening either file's public surface for no benefit.
 */
function canonEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * The searchable text of a queue row for `searchQueue`: every identity key a
 * finder writes into `payload_json` (the same keys the /queue row reads:
 * `name`/`founderName`, `email`/`founderEmail`, company, title, the show-hn
 * post, the repo/post URLs a pre-enrichment reject only carries, LinkedIn),
 * plus the reviewer's notes, the play, and the joined prospect record. Built
 * once as a string so each term binds against the same expression.
 *
 * No LOWER(): bun's SQLite has no ICU, so LOWER() and LIKE fold ASCII only.
 * Case-insensitivity for non-ASCII letters comes from binding each term
 * twice (see `likePatternsFor`) rather than from a wrapper that would leave
 * "Émile" unfindable by "émile".
 */
const QUEUE_SEARCH_HAYSTACK = `(${[
  "name",
  "founderName",
  "email",
  "founderEmail",
  "company",
  "title",
  "postTitle",
  "repoUrl",
  "postUrl",
  "linkedinUrl",
]
  .map((key) => `COALESCE(json_extract(b.payload_json, '$.${key}'), '')`)
  .concat([
    "COALESCE(b.notes, '')",
    "b.play_name",
    "COALESCE(p.name, '')",
    "COALESCE(p.email, '')",
    "COALESCE(p.company, '')",
    "COALESCE(p.title, '')",
  ])
  .join(" || ' ' || ")})`;

/**
 * Bind patterns for one search term. LIKE already folds ASCII case, so an
 * ASCII term needs one pattern; a term with non-ASCII letters is bound in
 * lower and upper case, which together also catch title case ("Émile"
 * matches the upper pattern because every ASCII letter after É folds).
 */
function likePatternsFor(term: string): string[] {
  const lower = term.toLowerCase();
  const upper = term.toUpperCase();
  // eslint-disable-next-line no-control-regex
  if (lower === upper || !/[^\x00-\x7f]/.test(term)) return [`%${escapeLike(lower)}%`];
  return [`%${escapeLike(lower)}%`, `%${escapeLike(upper)}%`];
}

/** Best display name for a queue row: the prospect record, then the payload. */
const QUEUE_SEARCH_NAME_EXPR = `COALESCE(NULLIF(p.name, ''), NULLIF(json_extract(b.payload_json, '$.name'), ''), NULLIF(json_extract(b.payload_json, '$.founderName'), ''))`;

/** The `QueueSearchRow` select list over `queueSearchJoin`'s `b` (queue row) and `p` (prospect). */
const QUEUE_SEARCH_SELECT = `SELECT b.*, p.id AS p_id, p.name AS p_name, p.email AS p_email, p.company AS p_company,
                p.title AS p_title,
                p.icp_verdict AS p_icp_verdict, p.icp_verdict_reason AS p_icp_verdict_reason,
                (p.dossier_json IS NOT NULL AND TRIM(p.dossier_json) != '') AS p_has_dossier,
                (b.prospect_id IS NULL AND p.id IS NOT NULL) AS p_linked_by_email`;

/** Every real `target_queue` column `listQueue({ columns })` may project. */
const QUEUE_COLUMNS: ReadonlySet<string> = new Set<keyof QueueRow>([
  "id",
  "play_name",
  "channel",
  "payload_json",
  "dedupe_key",
  "source",
  "status",
  "found_at",
  "reviewed_at",
  "sent_at",
  "notes",
  "prospect_id",
  "last_draft_json",
  "last_drafted_at",
  "send_started_at",
  "drain_claimed_at",
  "priority_json",
  "decision",
  "decided_at",
  "decided_by",
  "decided_by_member",
  "sent_by_member",
  "decision_reason",
  "country",
  "country_source",
]);

/**
 * Luma's `$.eventCity` as the ranker reads it (find/_rank.ts): the value
 * when it is a JSON string, else NULL (an invalid payload, a missing key or
 * a non-string value all bucket as the empty city, exactly as the parsed
 * path does). Other plays never read it.
 */
const EVENT_CITY_SQL = `CASE WHEN play_name = 'luma-events' AND json_valid(payload_json)
    AND json_type(payload_json, '$.eventCity') = 'text'
  THEN json_extract(payload_json, '$.eventCity') END AS event_city`;

/** ASCII whitespace, for `trim(x, …)` standing in for JS `String.trim`. */
const SQL_WHITESPACE = "char(32, 9, 10, 11, 12, 13)";

/** `isProspectOffer(payload.offer)`: a non-blank `offer` and a string `steps`. Valid JSON only. */
const HAS_OFFER_SQL = `(json_type(payload_json, '$.offer.offer') IS 'text'
      AND trim(json_extract(payload_json, '$.offer.offer'), ${SQL_WHITESPACE}) <> ''
      AND json_type(payload_json, '$.offer.steps') IS 'text')`;

/**
 * `offerHoldsSend(payload.offer)` past the usable-offer check: rated `weak`,
 * not written by the founder, not approved anyway (a non-blank
 * `weakApprovedAt`). Valid JSON only.
 */
const OFFER_HOLDS_SQL = `(json_extract(payload_json, '$.offer.relevance') IS 'weak'
      AND NOT (json_type(payload_json, '$.offer.editedBy') IS 'text'
        AND trim(json_extract(payload_json, '$.offer.editedBy'), ${SQL_WHITESPACE}) <> '')
      AND NOT (json_type(payload_json, '$.offer.weakApprovedAt') IS 'text'
        AND trim(json_extract(payload_json, '$.offer.weakApprovedAt'), ${SQL_WHITESPACE}) <> ''))`;

/**
 * The row's draft as `toView` reads it into `lastDraft`: a JSON object with a
 * string subject and body, and not `sent: true`. Never NULL.
 */
const HAS_DRAFT_SQL = `(CASE WHEN json_valid(last_draft_json) THEN
      (json_type(last_draft_json, '$.subject') IS 'text'
        AND json_type(last_draft_json, '$.body') IS 'text'
        AND json_type(last_draft_json, '$.sent') IS NOT 'true')
    ELSE 0 END)`;

/** The draft carries at least one flag (`flags` an array with an entry). Never NULL; malformed JSON is unflagged. */
const DRAFT_FLAGGED_SQL = `(CASE WHEN json_valid(last_draft_json) THEN
      (json_type(last_draft_json, '$.flags') IS 'array'
        AND json_array_length(last_draft_json, '$.flags') > 0)
    ELSE 0 END)`;

/** No draft `toView` reads as sent (`lastDraft.sent`): none, a malformed one, or one not sent. Never NULL. */
const DRAFT_UNSENT_SQL = `NOT (CASE WHEN json_valid(last_draft_json) THEN
      (json_type(last_draft_json, '$.subject') IS 'text'
        AND json_type(last_draft_json, '$.body') IS 'text'
        AND json_type(last_draft_json, '$.sent') IS 'true')
    ELSE 0 END)`;

/**
 * The payload's title may name an employer: a superset of `titleCompanyHold`,
 * whose "at" may be followed by any whitespace (`_`). Never NULL.
 */
const TITLE_NAMES_EMPLOYER_SQL = `(CASE WHEN json_valid(payload_json) THEN
      COALESCE(json_extract(payload_json, '$.title') LIKE '%at_%'
        OR json_extract(payload_json, '$.title') LIKE '%@%', 0)
    ELSE 0 END)`;

/**
 * An email row's payload that may hold its send (`toView`'s `sendHold`): a
 * fit verdict other than `pass` or `unclear` (`reject`, or none on the
 * payload: the prospect may carry one), an email mismatch, a title that
 * names an employer, or a weak offer. A superset: the caller decides.
 */
const MAY_HOLD_SEND_SQL = `(CASE WHEN json_valid(payload_json) THEN
      (NOT (json_type(payload_json, '$.icpVerdict') IS 'text'
          AND json_extract(payload_json, '$.icpVerdict') IN ('pass', 'unclear'))
        OR json_type(payload_json, '$.emailMismatch.emailDomain') IS 'text'
        OR ${TITLE_NAMES_EMPLOYER_SQL}
        OR (${HAS_OFFER_SQL} AND ${OFFER_HOLDS_SQL}))
    ELSE 0 END)`;

/**
 * Offer ready: the play makes no offer (`noOfferPlays`), or the payload has a
 * usable offer that does not hold the send (`offerHoldsSend`). Never NULL.
 */
function offerReadyWhere(noOfferPlays: readonly string[]): { sql: string; args: string[] } {
  const payload = `(CASE WHEN json_valid(payload_json) THEN (${HAS_OFFER_SQL} AND NOT ${OFFER_HOLDS_SQL}) ELSE 0 END)`;
  const plays = [...new Set(noOfferPlays)];
  if (plays.length === 0) return { sql: payload, args: [] };
  return {
    sql: `(play_name IN (${plays.map(() => "?").join(",")}) OR ${payload})`,
    args: plays,
  };
}

/**
 * The SQL half of a /queue "Show" filter, mirroring the chips `toView` feeds:
 *
 * - `offer-ready`, `has-draft` and `no-draft` are exact.
 * - `ready` keeps the clean drafts (no flags) whose offer is ready. The send
 *   hold a fit verdict, an email mismatch or a title puts on a row is computed
 *   in JS (the fit verdict can live on the prospect, or in the shared people
 *   database), so the caller drops those rows after the read.
 * - `held` keeps every row that may be held: a flagged draft, or an unsent
 *   email row whose payload may hold its send (`MAY_HOLD_SEND_SQL`), or an
 *   unsent LinkedIn row whose title may; the caller checks each.
 */
function showWhere(filter: QueueShowFilter): { sql: string; args: string[] } {
  switch (filter.show) {
    case "offer-ready":
      return offerReadyWhere(filter.noOfferPlays);
    case "has-draft":
      return { sql: HAS_DRAFT_SQL, args: [] };
    case "no-draft":
      return { sql: NO_DRAFT_SQL, args: [] };
    case "ready": {
      const offer = offerReadyWhere(filter.noOfferPlays);
      return {
        sql: `(${HAS_DRAFT_SQL} AND NOT ${DRAFT_FLAGGED_SQL} AND ${offer.sql})`,
        args: offer.args,
      };
    }
    case "held": {
      const email = channelWhere("email");
      const linkedin = channelWhere("linkedin");
      const skipped = currentCountries().skip;
      const skippedCountrySql =
        skipped.length > 0
          ? ` OR ((${email.sql} OR ${linkedin.sql}) AND country IN (${skipped.map(() => "?").join(",")}))`
          : "";
      return {
        sql: `((${HAS_DRAFT_SQL} AND ${DRAFT_FLAGGED_SQL})
          OR (status <> 'sent' AND ${DRAFT_UNSENT_SQL} AND ((${email.sql} AND ${MAY_HOLD_SEND_SQL})
            OR (${linkedin.sql} AND ${TITLE_NAMES_EMPLOYER_SQL})${skippedCountrySql})))`,
        args: [
          ...email.args,
          ...linkedin.args,
          ...(skipped.length > 0 ? [...email.args, ...linkedin.args, ...skipped] : []),
        ],
      };
    }
  }
}

/** True when `showWhere` alone decides the filter; `ready` and `held` need the caller's JS holds. */
export function queueShowIsExact(show: QueueShowFilter["show"]): boolean {
  return show !== "ready" && show !== "held";
}

/** Channels a stored value other than these reads as email (`channelOf`). */
const NON_EMAIL_CHANNELS = OUTREACH_CHANNELS.filter((c) => c !== "email");

/** `channelOf(channel) = ?`: email is every value that is not another channel. */
function channelWhere(channel: string): { sql: string; args: string[] } {
  if (channel === "email" || !(OUTREACH_CHANNELS as readonly string[]).includes(channel)) {
    return {
      sql: `channel NOT IN (${NON_EMAIL_CHANNELS.map(() => "?").join(",")})`,
      args: [...NON_EMAIL_CHANNELS],
    };
  }
  return { sql: "channel = ?", args: [channel] };
}

/** WHERE clauses for `listQueue`/`countQueue`: play, status, offer split, show, channel. */
function queueListWhere(opts: QueueListFilters): { where: string[]; args: unknown[] } {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.playName) {
    where.push("play_name = ?");
    args.push(opts.playName);
  }
  if (opts.status) {
    where.push("status = ?");
    args.push(opts.status);
  }
  if (opts.excludeCalls) where.push("channel IS NOT 'call'");
  for (const clause of [
    opts.offerSkip ? offerSkipClause(opts.offerSkip) : null,
    opts.show ? showWhere(opts.show) : null,
    opts.channel ? channelWhere(opts.channel) : null,
  ]) {
    if (!clause) continue;
    where.push(clause.sql);
    args.push(...clause.args);
  }
  return { where, args };
}

/**
 * SQL for "the offer writer found no strong offer" on a queue row, mirroring
 * the server's `offerSkipView`: `payload.offerSkip` has every field
 * `isOfferSkip` checks, `payload.offer` is not a usable offer
 * (`isProspectOffer`: a non-blank `offer` and a string `steps`), and the play
 * makes offers. Never NULL, so `NOT (...)` drops exactly the matching rows;
 * a payload that is not JSON never matches.
 */
function offerSkipWhere(noOfferPlays: readonly string[]): { sql: string; args: string[] } {
  const p = "payload_json";
  const skipField = (k: string): string => `json_type(${p}, '$.offerSkip.${k}') IS 'text'`;
  const skip = ["why", "version", "inputHash", "productHash", "skippedAt"].map(skipField);
  const payload = `(CASE WHEN json_valid(${p}) THEN (${skip.join(" AND ")} AND NOT ${HAS_OFFER_SQL}) ELSE 0 END)`;
  const plays = [...new Set(noOfferPlays)];
  if (plays.length === 0) return { sql: payload, args: [] };
  return {
    sql: `(${payload} AND play_name NOT IN (${plays.map(() => "?").join(",")}))`,
    args: plays,
  };
}

/** `offerSkipWhere` as a filter clause: the matching rows (`only`) or every other row (`exclude`). */
function offerSkipClause(filter: QueueOfferSkipFilter): { sql: string; args: string[] } {
  const { sql, args } = offerSkipWhere(filter.noOfferPlays);
  return { sql: filter.mode === "only" ? sql : `NOT ${sql}`, args };
}

/** `SELECT` list for `listQueue`: `*`, or the validated projection. */
function queueSelectList(columns: readonly string[] | undefined): string {
  if (!columns) return "*";
  if (columns.length === 0) throw new Error("listQueue: columns must name at least one column");
  return columns
    .map((column) => {
      if (column === "event_city") return EVENT_CITY_SQL;
      if (!QUEUE_COLUMNS.has(column)) throw new Error(`listQueue: unknown column ${column}`);
      return column;
    })
    .join(", ");
}

/** How long a drain claim (`drain_claimed_at`) holds a row before it counts as expired. */
const DRAIN_LEASE_SECONDS = 900;

/**
 * What a draft restates of an offer (text, steps, return) as one comparable
 * SQL string, read from `holder`: JSON with the offer under `$.offer` (a
 * cadence's `offer_json`, a queue row's payload).
 */
export const offerKeySql = (holder: string): string =>
  `json_array(json_extract(${holder}, '$.offer.offer'), json_extract(${holder}, '$.offer.steps'),
              json_extract(${holder}, '$.offer.return'))`;

/**
 * What a discarded draft leaves on its row: the two markers the drain reads
 * off a draft (the wait on another workspace's recent contact, the live
 * redraft already spent) and its angle, which the next draft is written
 * from or rotated away from. No copy, so nothing reads it as a draft. Null
 * when it carried none of the three.
 */
export function draftControlState(draftJson: string | null): string | null {
  if (!draftJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(draftJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const draft = parsed as {
    flags?: unknown;
    sent?: unknown;
    drainHeld?: unknown;
    angle?: unknown;
  };
  if (draft.sent === true) return null;
  const waiting = Array.isArray(draft.flags) && draft.flags.includes(CONTACTED_ELSEWHERE_FLAG);
  const held = draft.drainHeld === true;
  const angle = draft.angle && typeof draft.angle === "object" ? draft.angle : null;
  if (!waiting && !held && !angle) return null;
  return JSON.stringify({
    flags: waiting ? [CONTACTED_ELSEWHERE_FLAG] : [],
    sent: false,
    ...(held ? { drainHeld: true } : {}),
    ...(angle ? { angle } : {}),
  });
}

/** No draft copy on the row: none stored, or only what a discard left (`draftControlState`). */
const NO_DRAFT_SQL = `(last_draft_json IS NULL OR (json_valid(last_draft_json)
      AND json_type(last_draft_json, '$.body') IS NULL))`;

/** `NO_DRAFT_SQL`, for a row in hand. */
export function queueDraftAbsent(draftJson: string | null): boolean {
  if (draftJson == null) return true;
  try {
    const draft: unknown = JSON.parse(draftJson);
    return !!draft && typeof draft === "object" && !("body" in draft);
  } catch {
    return false;
  }
}

/** The queue revision as a SQL value: right after `stepRevision`, the one a changed row takes. */
const NEXT_REVISION = "(SELECT seq FROM queue_revision WHERE id = 1)";
/**
 * The newest revision in use, read from `queue_revision`. An older build's
 * edit numbers its row past the counter without moving it (migration 43).
 */
const NEWEST_REVISION = "MAX(seq, COALESCE((SELECT MAX(revision) FROM target_queue), 0))";

/** A move that has not reported, as the source asks its destination about it. */
export type PendingQueueMove = {
  moveId: string;
  /** For a move an older build recorded, the workspace its reservation note names. */
  destination: string | null;
  destinationLedger: string | null;
  /** The destination's open handle the move was sent to; null when its source recorded none. */
  destinationSession: string | null;
  startedAt: string;
  /** Whether it is the only move on record for its row. */
  alone: boolean;
};

/** A move whose destination has not yet said whether it imported the row. */
const UNREPORTED = "state = 'pending'";

/** An approved row a drain may take: play name, then the oldest lease still held. */
const CLAIMABLE = `play_name = ? AND status = 'approved' AND sent_at IS NULL
  AND channel IS NOT 'call'
  AND (drain_claimed_at IS NULL OR drain_claimed_at < ?)
  AND NOT EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = target_queue.id AND m.${UNREPORTED})`;

/** The workspace a move's reservation note names (`moved to <workspace> #<8 hex>`). */
const notedDestination = (note: string | null): string | null =>
  /(?:^|\s·\s)moved to (\S+) #[0-9a-f]{8}$/.exec(note ?? "")?.[1] ?? null;

/** What an older build's import, which carries no move id, is recorded under. */
const legacyMoveKey = (from: { workspace: string; queueId: number }): string =>
  `legacy:${from.workspace}:${from.queueId}`;

/** The row an older build's move handed over, and the person it is on which play. */
type LegacyMove = { workspace: string; queueId: number; playName: string; dedupeKey: string };

/** A destination's word on a move; `unknown` settles nothing. */
type ImportOutcome = {
  outcome: "imported" | "refused" | "unknown";
  queueId: number | null;
  /** The handle a refusal was recorded by; for any other word, the answering one. */
  session?: string;
};

/** Whether `pid` is a process other than this one that still runs. */
function runsElsewhere(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class QueueStore {
  /** Draft-version mirror for intro drafts (ledger-drafts.ts); stateless, shares the handle. */
  private readonly drafts: DraftVersionStore;
  /**
   * This open handle, in memory only. Everything on disk can be put back from
   * a backup, so a move's source believes that an import never landed only
   * from the handle it sent the move to (`queueImportOutcome`).
   */
  readonly session = randomUUID();
  /** The moves this handle imported: one it no longer finds was lost beneath it. */
  private readonly importedHere = new Set<string>();
  constructor(private readonly db: Database) {
    this.drafts = new DraftVersionStore(db);
  }

  /**
   * Called before a write to a row's channel, payload or draft, which stores
   * NEXT_REVISION in the same transaction: new content never shows under the
   * revision an approval of the old content names.
   */
  private stepRevision(): void {
    this.db.prepare(`UPDATE queue_revision SET seq = ${NEWEST_REVISION} + 1 WHERE id = 1`).run();
  }

  /** `write` under a stepped revision, for a statement not in a transaction yet. */
  private revising<T>(write: () => T): T {
    return this.db.transaction(() => {
      this.stepRevision();
      return write();
    })();
  }

  /** The newest revision any row carries: what a page that reads the queue now has seen. */
  queueRevision(): number {
    const row = this.db
      .query(`SELECT ${NEWEST_REVISION} AS seq FROM queue_revision WHERE id = 1`)
      .get() as { seq: number } | null;
    return row?.seq ?? 0;
  }

  /**
   * Recent reviewed rows for few-shot ICP classification. `reasoned` keeps
   * only decisions the founder tagged with a fit judgment (#813): a generic
   * approve or reject may be about the draft or the moment, and must not
   * teach the ICP; legacy and bulk rows carry no reason and are excluded.
   */
  recentIcpDecisions(limit = 20, opts: { reasoned?: boolean } = {}): IcpDecisionExample[] {
    const rows = this.db
      .query(
        `SELECT payload_json, status, notes, decision_reason
         FROM target_queue
         WHERE ${humanDecisionWhereSql()}
           AND play_name IN (
             'show-hn', 'post-funding', 'accelerator-batch', 'job-change',
             'hiring-signal', 'podcast-guest', 'github-topics', 'github-stars',
             'competitor-switch', 'stack-consolidation', 'repo-interest', 'luma-events'
           )
           AND json_valid(payload_json)
           ${opts.reasoned ? FIT_REASON_SQL : ""}
         ORDER BY reviewed_at DESC, id DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.floor(limit))) as Array<{
      payload_json: string;
      status: "approved" | "rejected" | "sent";
      notes: string | null;
      decision_reason: string | null;
    }>;

    return rows.flatMap((row) => {
      try {
        const payload = JSON.parse(row.payload_json) as unknown;
        return [
          {
            // Queue payloads grow as a prospect is enriched and can contain
            // email, phone and social-profile fields. Few-shot topic
            // classification only needs the original public source context.
            candidate: icpExampleCandidate(payload),
            decision: row.status !== "rejected",
            reason: row.notes,
            decisionReason: isDecisionReason(row.decision_reason) ? row.decision_reason : null,
          },
        ];
      } catch {
        return [];
      }
    });
  }

  /**
   * Count of the SAME rows `recentIcpDecisions` draws its few-shot examples
   * from (identical predicate, no LIMIT): the evidence floor learning-loop v2
   * (issue #750) gates a model call behind, so "enough evidence" always means
   * "enough of the evidence the classifier can actually see".
   */
  countHumanIcpDecisions(opts: { reasoned?: boolean } = {}): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS n
         FROM target_queue
         WHERE ${humanDecisionWhereSql()}
           AND play_name IN (
             'show-hn', 'post-funding', 'accelerator-batch', 'job-change',
             'hiring-signal', 'podcast-guest', 'github-topics', 'github-stars',
             'competitor-switch', 'stack-consolidation', 'repo-interest', 'luma-events'
           )
           AND json_valid(payload_json)
           ${opts.reasoned ? FIT_REASON_SQL : ""}`,
      )
      .get() as { n: number };
    return row.n;
  }

  /**
   * Insert a row into target_queue. Returns the new id, or null if a row with
   * the same (play_name, dedupe_key) already exists.
   */
  enqueueTarget(input: {
    playName: string;
    payload: unknown;
    dedupeKey: string;
    source: string;
    notes?: string;
    /**
     * Status to insert with. Defaults to "pending" (the normal review path).
     * Pass "rejected" to record an auto-drop (e.g. ICP filter said no) so the
     * founder can see what was filtered out and override if needed.
     */
    initialStatus?: QueueStatus;
    /**
     * Shadow-mode priority artifact, persisted verbatim. Omit/null for
     * producers that can't score (manual rows, legacy callers, auto-drops).
     */
    priority?: ProspectPriority | null;
    /** Outreach channel of the first touch; defaults to email, and is ignored where the payload decides it (`rowChannelFor`). */
    channel?: OutreachChannel;
    /** Optional explicit ISO-2 country and source; otherwise resolved from payload. */
    country?: string | null;
    countrySource?: CountrySource | null;
    /** Skip the workspace country-skip filter (used for deliberate cross-workspace moves). */
    allowSkippedCountry?: boolean;
  }): number | null {
    try {
      const fromInput = parseCountryEntry(input.country);
      const resolvedCountry = fromInput
        ? {
            country: fromInput,
            source:
              input.countrySource === "profile" || input.countrySource === "company"
                ? input.countrySource
                : ("profile" as CountrySource),
          }
        : resolveCountryFromPayload(input.payload);
      // A person in a skipped country is recorded as an auto-drop so its dedupe
      // key keeps finders from researching and classifying them again, while
      // returning null so callers do not count them as queued for review.
      const skippedCountry =
        !input.allowSkippedCountry &&
        (input.initialStatus ?? "pending") !== "rejected" &&
        isCountrySkipped(resolvedCountry.country)
          ? resolvedCountry.country
          : null;
      // A company on the workspace's do-not-contact list is recorded as an
      // auto-drop, never queued for review: the row stays visible and its
      // dedupe key keeps finders from finding it again.
      const blocked =
        skippedCountry || (input.initialStatus ?? "pending") === "rejected"
          ? null
          : doNotContactMatch(queuePayloadIdentity(input.payload));
      const status = skippedCountry || blocked ? "rejected" : (input.initialStatus ?? "pending");
      const notes = skippedCountry
        ? [`auto: country — ${describeSkippedCountry(skippedCountry)}`, input.notes]
            .filter(Boolean)
            .join("\n")
        : blocked
          ? [`auto: do-not-contact — ${describeDoNotContact(blocked)}`, input.notes]
              .filter(Boolean)
              .join("\n")
          : status === "rejected"
            ? (input.notes ?? null)
            : // Queued all the same: the hold itself is read from the payload at every send.
              withTitleConflictNote(input.notes, titleCompanyHold(input.payload));
      const reviewedAt = status === "pending" ? null : new Date().toISOString();
      const insert = this.db.prepare(
        `INSERT INTO target_queue(play_name, payload_json, dedupe_key, source, status, reviewed_at, notes, priority_json, decision, decided_at, decided_by, channel, country, country_source, revision)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_REVISION})`,
      );
      const result = this.revising(() =>
        insert.run(
          input.playName,
          JSON.stringify(
            input.payload && typeof input.payload === "object"
              ? {
                  ...input.payload,
                  ...(extractBusinessAddress(input.payload)
                    ? { businessAddress: extractBusinessAddress(input.payload) }
                    : {}),
                }
              : input.payload,
          ),
          input.dedupeKey,
          input.source,
          status,
          reviewedAt,
          notes,
          input.priority ? JSON.stringify(input.priority) : null,
          // An insert-time rejection is a gate's verdict, never a human's:
          // structural provenance replaces the `auto:` notes-sniffing (the
          // notes convention stays for humans and pre-v26 fallback).
          status === "rejected" ? "auto_reject" : null,
          status === "rejected" ? reviewedAt : null,
          status === "rejected" ? "machine" : null,
          rowChannelFor(input.playName, input.payload) ?? input.channel ?? "email",
          resolvedCountry.country,
          resolvedCountry.source,
        ),
      );
      return skippedCountry ? null : Number(result.lastInsertRowid);
    } catch (err) {
      // Unique constraint violation = already queued; return null to signal dedupe.
      const msg = (err as Error).message ?? "";
      if (msg.includes("UNIQUE constraint failed")) return null;
      throw err;
    }
  }

  setQueueCountry(
    id: number,
    country: string | null,
    source: CountrySource | null,
    opts: { companyChanged?: boolean } = {},
  ): boolean {
    const code = parseCountryEntry(country);
    const resolvedSource: CountrySource | null =
      code && (source === "profile" || source === "company") ? source : code ? "profile" : null;
    const apply = (): boolean => {
      const row = this.db
        .query("SELECT country, country_source FROM target_queue WHERE id = ?")
        .get(id) as { country: string | null; country_source: CountrySource | null } | null;
      if (!row) return false;
      const next = mergeCountry(
        { country: row.country, source: row.country_source },
        { country: code, source: resolvedSource },
        opts,
      );
      if (next.country === row.country && next.source === row.country_source) return false;
      this.db
        .prepare("UPDATE target_queue SET country = ?, country_source = ? WHERE id = ?")
        .run(next.country, next.source, id);
      return true;
    };
    return this.db.inTransaction ? apply() : this.db.transaction(apply).immediate();
  }

  /** The payloads of every queue row for this prospect, by link or by address. */
  contactPayloadsFor(input: { prospectId?: number | null; email?: string | null }): string[] {
    const email = input.email?.trim().toLowerCase() || null;
    if (input.prospectId == null && !email) return [];
    const rows = this.db
      .query(
        `SELECT payload_json FROM target_queue
         WHERE ($pid IS NOT NULL AND prospect_id = $pid)
            OR ($email IS NOT NULL AND json_valid(payload_json) AND (
                 lower(trim(json_extract(payload_json, '$.email'))) = $email
              OR lower(trim(json_extract(payload_json, '$.founderEmail'))) = $email))`,
      )
      .all({ $pid: input.prospectId ?? null, $email: email }) as Array<{ payload_json: string }>;
    return rows.map((r) => r.payload_json);
  }

  /**
   * Reject a row for the do-not-contact list (the reason leads its notes, the
   * notes it had follow), only while it is still unsent
   * and no live send or drain claim holds it. False when the row was sent,
   * is being sent, or is gone.
   */
  rejectUnsentForDoNotContact(id: number, notes: string): boolean {
    const now = new Date().toISOString();
    // A drain claim past its lease no longer holds the row.
    const cutoff = new Date(Date.now() - DRAIN_LEASE_SECONDS * 1000).toISOString();
    const result = this.db
      .prepare(
        `UPDATE target_queue
         SET status = 'rejected', reviewed_at = $now, decision = 'auto_reject', decided_at = $now,
             decided_by = 'machine', decided_by_member = NULL,
             notes = CASE WHEN coalesce(notes, '') = '' THEN $notes ELSE $notes || char(10) || notes END
         WHERE id = $id AND status IN ('pending', 'approved') AND sent_at IS NULL
           AND send_started_at IS NULL
           AND (drain_claimed_at IS NULL OR drain_claimed_at < $cutoff)`,
      )
      .run({ $id: id, $now: now, $notes: notes, $cutoff: cutoff });
    return result.changes > 0;
  }

  isQueueDuplicate(playName: string, dedupeKey: string): boolean {
    const row = this.db
      .query("SELECT 1 FROM target_queue WHERE play_name = ? AND dedupe_key = ?")
      .get(playName, dedupeKey);
    return row !== null && row !== undefined;
  }

  /**
   * Cross-play dedup (finder side): is this email in a non-terminal queue row
   * under ANY play? Catches the window before either play has sent (no
   * prospect row exists yet). Matches both `email` and `founderEmail`.
   */
  /** Whether a pending or approved row, in any play, already carries this LinkedIn profile. */
  isLinkedInPendingInQueue(linkedinUrl: string): boolean {
    const key = canonicalLinkedInProfileKey(linkedinUrl);
    if (!key) return false;
    const rows = this.db
      .query(
        `SELECT json_extract(payload_json, '$.linkedinUrl') AS url FROM target_queue
         WHERE status IN ('pending','approved')
           AND json_extract(payload_json, '$.linkedinUrl') LIKE '%linkedin.com/in/%'`,
      )
      .all() as Array<{ url: string | null }>;
    return rows.some((r) => r.url !== null && canonicalLinkedInProfileKey(r.url) === key);
  }

  isEmailPendingInQueue(email: string): boolean {
    // Case-insensitive to match findProspectByEmail/upsertProspect, which store
    // and look up the canonical (lowercased) email. Otherwise a casing mismatch
    // between two finders would slip a dup through. LOWER() on the JSON side,
    // canonEmail() on the arg.
    const row = this.db
      .query(
        `SELECT 1 FROM target_queue
         WHERE status IN ('pending','approved')
           AND (LOWER(json_extract(payload_json, '$.email')) = ?1
                OR LOWER(json_extract(payload_json, '$.founderEmail')) = ?1)
         LIMIT 1`,
      )
      .get(canonEmail(email));
    return row !== null && row !== undefined;
  }

  /**
   * Look up a queue row by its (play_name, dedupe_key). The unique pair.
   * Used by the SSE /run endpoint to map drafts back to the originating
   * row so we can persist `last_draft_json`. Returns null when absent.
   */
  getQueueRowByDedupe(playName: string, dedupeKey: string): QueueRow | null {
    return (
      (this.db
        .query("SELECT * FROM target_queue WHERE play_name = ? AND dedupe_key = ?")
        .get(playName, dedupeKey) as QueueRow) ?? null
    );
  }

  /**
   * Queue rows, newest first (`dir: "asc"` for oldest first), from `offset`.
   * `columns` projects the read: a caller that
   * ranks, counts or collects ids must not pull every row's `payload_json`
   * and `last_draft_json` (issue #929). A projected row carries only the
   * named keys; the return type stays `QueueRow` for the facade's sake.
   * `event_city` is a virtual column: Luma's `$.eventCity` when it is a JSON
   * string, read in SQL so the ranker never parses the payload. An unknown
   * column name throws rather than reaching the SQL.
   *
   * Ties on `found_at` (second-granularity) break on id in index order, so
   * oldest first is exactly newest first reversed, both directions walk
   * `idx_queue_status_found` without a sort, and offset pages never overlap.
   */
  listQueue(
    opts: QueueListFilters & {
      limit?: number;
      offset?: number;
      dir?: "asc" | "desc";
      ids?: number[];
      columns?: readonly string[];
    } = {},
  ): QueueRow[] {
    const { where, args } = queueListWhere(opts);
    // Explicit row picks (the /queue "drain selected" path). An empty array
    // would compile to `IN ()` (a syntax error in SQLite) and semantically
    // means "nothing selected", so return early rather than silently listing
    // every row.
    if (opts.ids) {
      if (opts.ids.length === 0) return [];
      where.push(`id IN (${opts.ids.map(() => "?").join(",")})`);
      args.push(...opts.ids);
    }
    const sql = `
      SELECT ${queueSelectList(opts.columns)} FROM target_queue
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${opts.dir === "asc" ? "found_at ASC, id DESC" : "found_at DESC, id ASC"}
      LIMIT ? OFFSET ?
    `;
    args.push(opts.limit ?? 200, Math.max(0, Math.floor(opts.offset ?? 0)));
    return this.db.query(sql).all(...(args as never[])) as QueueRow[];
  }

  /** How many rows `listQueue` would list under these filters, ignoring its limit. */
  countQueue(opts: QueueListFilters = {}): number {
    const { where, args } = queueListWhere(opts);
    const row = this.db
      .query(
        `SELECT COUNT(*) AS n FROM target_queue ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`,
      )
      .get(...(args as never[])) as { n: number } | null;
    return row?.n ?? 0;
  }

  /**
   * Rows per play under a status (and the pending split), for /queue's play
   * filter: every play with rows in the view, not only the plays on the page.
   */
  queueCountsByPlay(
    opts: Pick<QueueListFilters, "status" | "offerSkip"> = {},
  ): Record<string, number> {
    const { where, args } = queueListWhere(opts);
    const rows = this.db
      .query(
        `SELECT play_name, COUNT(*) AS n FROM target_queue
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""} GROUP BY play_name`,
      )
      .all(...(args as never[])) as Array<{ play_name: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.play_name] = r.n;
    return out;
  }

  getQueueRow(id: number): QueueRow | null {
    return (this.db.query("SELECT * FROM target_queue WHERE id = ?").get(id) as QueueRow) ?? null;
  }

  /**
   * `getQueueRow` for many ids: one statement per 400 ids, keyed by id. An
   * id with no row is absent; an empty input touches nothing.
   */
  getQueueRowsByIds(ids: readonly number[]): Map<number, QueueRow> {
    const out = new Map<number, QueueRow>();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 400) {
      const part = unique.slice(i, i + 400);
      const rows = this.db
        .query(`SELECT * FROM target_queue WHERE id IN (${part.map(() => "?").join(",")})`)
        .all(...part) as QueueRow[];
      for (const row of rows) out.set(row.id, row);
    }
    return out;
  }

  /**
   * Most recent queue row linked to a prospect. The finder's original signal
   * that queued them, used as evidence input to angle synthesis (issue #355).
   * Not every prospect has one: manually added prospects, or rows whose queue
   * entry was never linked via `setQueueProspectId`, return null.
   *
   * Tiebreak on `id DESC` after `found_at DESC`: `found_at` is
   * second-granularity (`datetime('now')`), so two rows queued within the
   * same second (routine in a fast backfill or a test) would otherwise tie
   * and return whichever SQLite happens to prefer.
   */
  getQueueRowForProspect(prospectId: number): QueueRow | null {
    return (
      (this.db
        .query(
          "SELECT * FROM target_queue WHERE prospect_id = ? ORDER BY found_at DESC, id DESC LIMIT 1",
        )
        .get(prospectId) as QueueRow) ?? null
    );
  }

  /**
   * Every queue row for a prospect, newest first (same order as
   * `getQueueRowForProspect`): the ones linked by id, and, given their
   * email, the unlinked ones whose payload names that address (`email`,
   * else `founderEmail`), as the detail route resolves a row. The email
   * half reads the payload of every unlinked row: no index covers it, so it
   * is for a single person's read, never a loop.
   */
  listQueueRowsForProspect(prospectId: number, email?: string | null): QueueRow[] {
    const linked = this.db
      .query("SELECT * FROM target_queue WHERE prospect_id = ? ORDER BY found_at DESC, id DESC")
      .all(prospectId) as QueueRow[];
    const canon = email ? canonEmail(email) : "";
    if (!canon) return linked;
    const unlinked = this.db
      .query(
        `SELECT * FROM target_queue
         WHERE prospect_id IS NULL
           AND CASE WHEN json_valid(payload_json) THEN LOWER(TRIM(COALESCE(
                 NULLIF(TRIM(json_extract(payload_json, '$.email')), ''),
                 json_extract(payload_json, '$.founderEmail')))) END = ?`,
      )
      .all(canon) as QueueRow[];
    if (unlinked.length === 0) return linked;
    return [...linked, ...unlinked].toSorted((a, b) =>
      a.found_at < b.found_at ? 1 : a.found_at > b.found_at ? -1 : b.id - a.id,
    );
  }

  /**
   * The newest unsent row (pending or approved) linked to a prospect, of
   * `playName` when one is named: where their offer is kept before any
   * cadence exists. Null when none.
   */
  unsentQueueRowFor(prospectId: number, playName?: string | null): QueueRow | null {
    return (
      (this.db
        .query(
          `SELECT * FROM target_queue
            WHERE prospect_id = ?1 AND status IN ('pending', 'approved') AND sent_at IS NULL
              AND (?2 IS NULL OR play_name = ?2)
            ORDER BY id DESC LIMIT 1`,
        )
        .get(prospectId, playName ?? null) as QueueRow) ?? null
    );
  }

  /** The newest row a first call closed for this prospect (and play): never a row sent by email. */
  callClosedRowFor(prospectId: number, playName?: string | null): QueueRow | null {
    return (
      (this.db
        .query(
          `SELECT q.* FROM target_queue q
            WHERE q.prospect_id = ?1 AND q.status = 'sent' AND q.channel = 'call'
              AND EXISTS (SELECT 1 FROM queue_call_reached r WHERE r.queue_id = q.id)
              AND (?2 IS NULL OR q.play_name = ?2)
            ORDER BY q.id DESC LIMIT 1`,
        )
        .get(prospectId, playName ?? null) as QueueRow) ?? null
    );
  }

  /** The prospect's newest sent row (and play), however it was sent. */
  sentRowFor(prospectId: number, playName?: string | null): QueueRow | null {
    return (
      (this.db
        .query(
          `SELECT * FROM target_queue
            WHERE prospect_id = ?1 AND status = 'sent' AND (?2 IS NULL OR play_name = ?2)
            ORDER BY id DESC LIMIT 1`,
        )
        .get(prospectId, playName ?? null) as QueueRow) ?? null
    );
  }

  /**
   * The audience a prospect was put in, from the queue row they came from: the
   * latest one sent (rejected since or not), else the latest. With `playName`,
   * that play's rows alone. Null for none.
   */
  prospectAudience(prospectId: number, playName?: string | null): string | null {
    const row = this.db
      .query(
        `SELECT payload_json FROM target_queue
          WHERE prospect_id = ?1 AND (?2 IS NULL OR play_name = ?2)
          ORDER BY (status = 'sent' OR sent_at IS NOT NULL) DESC, id DESC LIMIT 1`,
      )
      .get(prospectId, playName ?? null) as { payload_json: string } | null;
    return audienceIdOf(row ? safeParseJsonRecord(row.payload_json) : null);
  }

  /** A prospect's approved rows waiting for their first call (channel `call`, unsent). */
  firstCallRowsFor(prospectId: number): QueueRow[] {
    return this.db
      .query(
        `SELECT * FROM target_queue
          WHERE prospect_id = ? AND status = 'approved' AND sent_at IS NULL AND channel = 'call'
          ORDER BY id DESC`,
      )
      .all(prospectId) as QueueRow[];
  }

  /**
   * The two halves of a search filter. `inner` only needs the queue row
   * (status, play, decided_by), unqualified so it applies to `target_queue`
   * under any alias and the status/play indexes prune first; `terms` are
   * the free-text words, which need the joined prospect (`queueSearchJoin`).
   */
  private queueSearchFilters(
    opts: Pick<QueueSearchOpts, "q" | "statuses" | "playName" | "decidedBy">,
    withStatus: boolean,
  ): { inner: string[]; innerArgs: unknown[]; terms: string[] } {
    const inner: string[] = [];
    const innerArgs: unknown[] = [];
    // De-duplicated: `?status=sent,sent,sent,sent,sent` is one status, not
    // "all five". The length guard below must see distinct values.
    const statuses = [...new Set((opts.statuses ?? []).filter((s) => QUEUE_STATUSES.includes(s)))];
    if (withStatus && statuses.length > 0 && statuses.length < QUEUE_STATUSES.length) {
      inner.push(`status IN (${statuses.map(() => "?").join(",")})`);
      innerArgs.push(...statuses);
    }
    if (opts.playName) {
      inner.push("play_name = ?");
      innerArgs.push(opts.playName);
    }
    switch (opts.decidedBy) {
      case "human":
        inner.push("decided_by IN ('human', 'human_bulk')");
        break;
      case "machine":
        inner.push("decided_by = 'machine'");
        break;
      case "none":
        inner.push("decided_by IS NULL");
        break;
      default:
        break;
    }
    const terms = (opts.q ?? "")
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    return { inner, innerArgs, terms };
  }

  /**
   * FROM + WHERE over the queue row joined to its prospect, for a free-text
   * search (every term reads the prospect) and for the page of a plain
   * browse (`inner` is then the page's ids). The prospect is resolved with a
   * scalar subquery (`LIMIT 1`) rather than an OR-join so one queue row can
   * never fan out into two: two prospects sharing an email would otherwise
   * inflate `total` and shift every OFFSET. The row-only filters go inside
   * the derived table so the existing status/play indexes still prune
   * before the prospect lookup; the free-text terms stay outside.
   */
  private queueSearchJoin(
    inner: readonly string[],
    innerArgs: readonly unknown[],
    terms: readonly string[],
  ): { sql: string; args: unknown[] } {
    const outer: string[] = [];
    const args: unknown[] = [...innerArgs];
    for (const term of terms) {
      const patterns = likePatternsFor(term);
      outer.push(
        `(${patterns.map(() => `${QUEUE_SEARCH_HAYSTACK} LIKE ? ESCAPE '\\'`).join(" OR ")})`,
      );
      args.push(...patterns);
    }
    const sql = `
      FROM (
        SELECT q.*, COALESCE(q.prospect_id, (
            SELECT p2.id FROM prospects p2
             WHERE p2.email = LOWER(TRIM(COALESCE(json_extract(q.payload_json, '$.email'),
                                                  json_extract(q.payload_json, '$.founderEmail'))))
             ORDER BY p2.id LIMIT 1)) AS joined_prospect_id
          FROM target_queue q
          ${inner.length ? `WHERE ${inner.join(" AND ")}` : ""}) b
      LEFT JOIN prospects p ON p.id = b.joined_prospect_id
      ${outer.length ? `WHERE ${outer.join(" AND ")}` : ""}`;
    return { sql, args };
  }

  /**
   * The /prospects browse view: every queue row, any status, searched, sorted
   * and paged. `q` is a deliberate full scan (LIKE over json_extract can use
   * no index): measured at ~50 ms on 9k rows. Past ~100k rows an FTS5
   * external-content table is the upgrade path; nothing here would change
   * shape.
   *
   * Without `q` the prospect join is pure cost (issue #929: the correlated
   * email lookup ran over every row to decorate the fifty returned), so the
   * page is taken from `target_queue` alone, pruned by the status/play
   * indexes like `listQueue`, and only the returned ids are joined. The name
   * sort is the exception: it orders by the joined prospect's name, so it
   * keeps the join over every row.
   */
  searchQueue(opts: QueueSearchOpts): { rows: QueueSearchRow[]; total: number | null } {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit)));
    const offset = Math.max(0, Math.floor(opts.offset));
    const dir = opts.dir === "asc" ? "ASC" : "DESC";
    let orderSql: string;
    switch (opts.sort) {
      case "decided_at":
        // Undecided rows sink to the bottom in both directions.
        orderSql = `(b.decided_at IS NULL) ASC, b.decided_at ${dir}, b.id ${dir}`;
        break;
      case "name":
        // Named rows first; rows that only carry a source URL (pre-enrichment
        // rejects) sort after them by that URL, then by dedupe key.
        orderSql = `(${QUEUE_SEARCH_NAME_EXPR} IS NULL) ASC, LOWER(COALESCE(${QUEUE_SEARCH_NAME_EXPR}, json_extract(b.payload_json, '$.repoUrl'), json_extract(b.payload_json, '$.postUrl'), b.dedupe_key)) ${dir}, b.id ${dir}`;
        break;
      default:
        orderSql = `b.found_at ${dir}, b.id ${dir}`;
        break;
    }
    const { inner, innerArgs, terms } = this.queueSearchFilters(opts, true);
    if (terms.length > 0 || opts.sort === "name") {
      const { sql, args } = this.queueSearchJoin(inner, innerArgs, terms);
      const rows = this.db
        .query(`${QUEUE_SEARCH_SELECT} ${sql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
        .all(...(args as never[]), limit, offset) as QueueSearchRow[];
      if (opts.withTotal === false) return { rows, total: null };
      const total = (
        this.db.query(`SELECT COUNT(*) AS n ${sql}`).get(...(args as never[])) as {
          n: number;
        }
      ).n;
      return { rows, total };
    }
    const whereSql = inner.length ? `WHERE ${inner.join(" AND ")}` : "";
    const ids = (
      this.db
        .query(`SELECT b.id FROM target_queue b ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
        .all(...(innerArgs as never[]), limit, offset) as Array<{ id: number }>
    ).map((r) => r.id);
    let rows: QueueSearchRow[] = [];
    if (ids.length > 0) {
      // The same select list and join as the searched path, over the page's
      // ids only, re-ordered by the same keys: the order needs no prospect.
      const { sql, args } = this.queueSearchJoin(
        [`id IN (${ids.map(() => "?").join(",")})`],
        ids,
        [],
      );
      rows = this.db
        .query(`${QUEUE_SEARCH_SELECT} ${sql} ORDER BY ${orderSql}`)
        .all(...(args as never[])) as QueueSearchRow[];
    }
    if (opts.withTotal === false) return { rows, total: null };
    const total = (
      this.db
        .query(`SELECT COUNT(*) AS n FROM target_queue ${whereSql}`)
        .get(...(innerArgs as never[])) as { n: number }
    ).n;
    return { rows, total };
  }

  /**
   * Per-status counts for the /prospects filter chips under the current
   * search/play/decided filters. The status filter itself is left out so a
   * chip can show how many rows it would reveal. Without free text the
   * counts never read the prospect, so they come from a plain `GROUP BY`
   * over `target_queue` (issue #929: 1 ms instead of 26 ms on 12k rows).
   */
  searchQueueStatusCounts(
    opts: Pick<QueueSearchOpts, "q" | "playName" | "decidedBy">,
  ): Record<QueueStatus, number> {
    const { inner, innerArgs, terms } = this.queueSearchFilters(opts, false);
    let rows: Array<{ status: QueueStatus; n: number }>;
    if (terms.length > 0) {
      const { sql, args } = this.queueSearchJoin(inner, innerArgs, terms);
      rows = this.db
        .query(`SELECT b.status AS status, COUNT(*) AS n ${sql} GROUP BY b.status`)
        .all(...(args as never[])) as Array<{ status: QueueStatus; n: number }>;
    } else {
      rows = this.db
        .query(
          `SELECT status, COUNT(*) AS n FROM target_queue
           ${inner.length ? `WHERE ${inner.join(" AND ")}` : ""} GROUP BY status`,
        )
        .all(...(innerArgs as never[])) as Array<{ status: QueueStatus; n: number }>;
    }
    const out: Record<QueueStatus, number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      sent: 0,
      expired: 0,
    };
    for (const r of rows) if (r.status in out) out[r.status] = r.n;
    return out;
  }

  /** Every play that has ever enqueued a row, for the /prospects play filter. */
  listQueuePlayNames(): string[] {
    return (
      this.db
        .query("SELECT DISTINCT play_name FROM target_queue ORDER BY play_name ASC")
        .all() as Array<{ play_name: string }>
    ).map((r) => r.play_name);
  }

  /** Remove an unreviewed queue reservation, leaving reviewed rows untouched. */
  removePendingQueueTarget(id: number): boolean {
    const result = this.db
      .prepare("DELETE FROM target_queue WHERE id = ? AND status = 'pending'")
      .run(id);
    return result.changes > 0;
  }

  removeExpiredQueueTarget(id: number): boolean {
    const result = this.db
      .prepare("DELETE FROM target_queue WHERE id = ? AND status = 'expired'")
      .run(id);
    return result.changes > 0;
  }

  setQueueStatus(input: {
    id: number;
    status: QueueStatus;
    notes?: string;
    /** Stored rejection resolved by Ledger for an explicit human approval. */
    storedFitReason?: string | null;
    /**
     * Who made this transition. Defaults are per-status, chosen so every
     * existing unannotated caller stays correctly classified:
     * - approved → "human": approving IS the review act; no machine path
     *   approves single rows today (bulk goes through approveAllPending).
     * - rejected/sent → "machine": auto-reject gates and drain sends call
     *   this unannotated, and an unannotated caller must never mint a human
     *   REJECTION label (a mislabeled negative poisons any future fit):
     *   the per-row UI routes pass "human" explicitly.
     */
    decidedBy?: "human" | "machine";
    member?: string | null;
    /**
     * The founder's structured reason (#813): written on a human approve or
     * reject when given, cleared on a human decision made without one so a
     * re-decide never inherits a stale reason. Machine decisions never set it.
     */
    decisionReason?: DecisionReason | null;
    /** A pending write lands only while the row carries this sending marker: the writer's own claim. */
    sendingMarker?: string;
  }): void {
    if (input.status !== "rejected" || input.decidedBy !== "human")
      return this.writeQueueStatus(input);
    this.db
      .transaction(() => {
        this.writeQueueStatus(input);
        // A founder can reject the row without changing its move note in another server.
        this.db
          .prepare(
            "UPDATE queue_moves SET restore_json = NULL WHERE queue_id = ? AND restore_json IS NOT NULL",
          )
          .run(input.id);
      })
      .immediate();
  }

  private writeQueueStatus(input: Parameters<QueueStore["setQueueStatus"]>[0]): void {
    const now = new Date().toISOString();
    const decidedBy = input.decidedBy ?? (input.status === "approved" ? "human" : "machine");
    const member = decidedBy === "human" ? (input.member ?? null) : null;
    const reasonSql = decidedBy === "human" ? ", decision_reason = $decisionReason" : "";
    const reasonArg: Record<string, string | null> =
      decidedBy === "human" ? { $decisionReason: input.decisionReason ?? null } : {};
    // Every status transition clears `send_started_at`. A deliberate status
    // change means the previous "sending" attempt (if any) is settled. Terminal
    // states (sent/rejected/expired) clear naturally. Approved → approved
    // doesn't need to preserve a marker (caller re-claims on the next send).
    if (input.status === "sent") {
      // COALESCE on the decision columns: a drain/run send must never
      // overwrite the human approve that put the row here; a send on a
      // never-decided row records the caller's disposition. Store the sender
      // separately so neither a human send nor an unattended send relabels
      // the approval. A retry retains the member of the first recorded send.
      this.db
        .prepare(
          `UPDATE target_queue SET status = ?, sent_at = ?, reviewed_at = COALESCE(reviewed_at, ?), decision = COALESCE(decision, 'approve'), decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, ?), decided_by_member = CASE WHEN decision IS NULL THEN COALESCE(decided_by_member, ?) ELSE decided_by_member END, sent_by_member = CASE WHEN sent_at IS NULL THEN ? ELSE sent_by_member END, send_started_at = NULL ${input.notes ? ", notes = ?" : ""} WHERE id = ?`,
        )
        .run(
          ...(input.notes
            ? [input.status, now, now, now, decidedBy, member, member, input.notes, input.id]
            : [input.status, now, now, now, decidedBy, member, member, input.id]),
        );
    } else if (input.status === "approved" || input.status === "pending") {
      // The ledger, not the routes, owns "never re-approve a sent row": drain
      // picks up every `status = 'approved'` row, so moving a sent row back to
      // pending/approved would re-email the person. queue.ts and
      // add-prospect.ts keep their own pre-checks (they produce the
      // user-facing 400/409 messages), but this is the guard that can't be
      // forgotten by a future caller (#561).
      //
      // Guard in the UPDATE itself so concurrent callers cannot both pass a
      // separate "not sent yet" check before either holds the write lock.
      const decision = input.status === "approved" ? "approve" : null;
      // A person approving a row the finder's person gate rejected is
      // overriding that gate. Both send-side gates (first touch in
      // sendDraftedEmail, follow-ups in the cadence runner) refuse a `reject`
      // verdict, so without this an approved row would be skipped as
      // off-ICP at send time. The machine verdict is kept under
      // `icpOverride` for audit; the reason says who overrode what. Machine
      // approvals never override.
      // An approval an unreported move leaves unwritten writes no override either.
      // The override moves the revision, as every write to the payload here
      // does: the ledger takes a payload changed under an unmoved revision for
      // an older build's, and withdraws the approval. It is written before the
      // approval, so the approval names the revision that carries it.
      const overrides = `json_valid(payload_json) AND (json_extract(payload_json, '$.icpVerdict') = 'reject'
                 OR (COALESCE(json_extract(payload_json, '$.icpVerdict'), '') NOT IN ('pass', 'reject', 'unclear') AND $storedFitReason IS NOT NULL))`;
      const overrideSql = `UPDATE target_queue SET revision = ${NEXT_REVISION}, payload_json = json_set(payload_json,
                 '$.icpOverride', json_object(
                   'by', 'human', 'at', $now,
                   'verdict', 'reject',
                   'reason', CASE WHEN json_extract(payload_json, '$.icpVerdict') = 'reject' THEN json_extract(payload_json, '$.icpVerdictReason') ELSE $storedFitReason END),
                 '$.icpVerdict', 'pass',
                 '$.icpVerdictReason', 'human override: ' ||
                   COALESCE(CASE WHEN json_extract(payload_json, '$.icpVerdict') = 'reject' THEN json_extract(payload_json, '$.icpVerdictReason') ELSE $storedFitReason END, 'person gate rejected'))
             WHERE id = $id AND status != 'sent' AND sent_at IS NULL AND ${overrides}
               AND NOT EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = $id AND m.${UNREPORTED})`;
      const result =
        input.status === "approved"
          ? this.revising(() => {
              if (decidedBy === "human") {
                this.db.prepare(overrideSql).run({
                  $now: now,
                  $id: input.id,
                  $storedFitReason: input.storedFitReason ?? null,
                });
              }
              return this.db
                .prepare(
                  `UPDATE target_queue SET status = $status, reviewed_at = $now, decision = $decision, decided_at = $now, decided_by = $decidedBy, decided_by_member = $member, send_started_at = NULL, approval_write = approval_write + 1, approved_revision = revision${reasonSql}${input.notes ? ", notes = $notes" : ""} WHERE id = $id AND status != 'sent' AND sent_at IS NULL`,
                )
                .run({
                  $status: input.status,
                  $now: now,
                  $decision: decision,
                  $decidedBy: decidedBy,
                  $member: member,
                  $id: input.id,
                  ...reasonArg,
                  ...(input.notes ? { $notes: input.notes } : {}),
                });
            })
          : this.db
              .prepare(
                `UPDATE target_queue SET status = ?, reviewed_at = NULL, send_started_at = NULL ${input.notes !== undefined ? ", notes = ?" : ""} WHERE id = ? AND status != 'sent' AND sent_at IS NULL${input.sendingMarker !== undefined ? " AND send_started_at = ?" : ""}`,
              )
              .run(
                ...(input.notes !== undefined
                  ? [input.status, input.notes, input.id]
                  : [input.status, input.id]),
                ...(input.sendingMarker !== undefined ? [input.sendingMarker] : []),
              );
      this.throwIfSentRowGuardBlocked(result.changes, input.id, input.status);
    } else if (input.status === "rejected") {
      // Always overwrites: the latest decision wins on a re-decide. Rejecting
      // a sent row is allowed. It's a label, not a send, so no sent-row
      // guard here. `notes` follows the pending branch: present (even "")
      // means write it, so a founder can clear a stale reason; absent means
      // leave whatever is there.
      const decision = decidedBy === "human" ? "reject" : "auto_reject";
      this.db
        .prepare(
          `UPDATE target_queue SET status = $status, reviewed_at = $now, decision = $decision, decided_at = $now, decided_by = $decidedBy, decided_by_member = $member, send_started_at = NULL${reasonSql}${input.notes !== undefined ? ", notes = $notes" : ""} WHERE id = $id`,
        )
        .run({
          $status: input.status,
          $now: now,
          $decision: decision,
          $decidedBy: decidedBy,
          $member: member,
          $id: input.id,
          ...reasonArg,
          ...(input.notes !== undefined ? { $notes: input.notes } : {}),
        });
    } else {
      this.db
        .prepare(`UPDATE target_queue SET status = ?, send_started_at = NULL WHERE id = ?`)
        .run(input.status, input.id);
    }
  }

  /**
   * Fired after a guarded approved/pending UPDATE affects 0 rows: the row
   * may simply not exist (fine, matches the pre-#561 no-op behavior for an
   * unknown id) or it may have been excluded by the sent-row guard in the
   * WHERE clause. Only the latter throws.
   */
  private throwIfSentRowGuardBlocked(changes: number, id: number, status: QueueStatus): void {
    if (changes > 0) return;
    const current = this.db
      .query("SELECT status, sent_at FROM target_queue WHERE id = ?")
      .get(id) as { status: QueueStatus; sent_at: string | null } | undefined;
    if (current && (current.status === "sent" || current.sent_at != null)) {
      throw new Error(
        `setQueueStatus: row #${id} was already sent — refusing to move it to '${status}' (would re-send on the next drain)`,
      );
    }
  }

  /**
   * Atomic claim of the queue-send marker on `target_queue.send_started_at`.
   * Mirrors `claimCadenceSendingMarker` semantics: survives server restart so
   * `/queue` Send-draft UI doesn't lose its spinner on `bun --watch` reloads.
   * Cleared on success via `setQueueStatus('sent', …)`, on failure via
   * `clearQueueSendingMarker`, on cold boot via `sweepStaleQueueSends`.
   */
  claimQueueSendingMarker(input: {
    id: number;
    startedAtIso: string;
    staleCutoffIso?: string;
  }): boolean {
    const markerWhere = input.staleCutoffIso
      ? "(send_started_at IS NULL OR send_started_at < ?)"
      : "send_started_at IS NULL";
    const args: Array<string | number> = [input.startedAtIso, input.id];
    if (input.staleCutoffIso) args.push(input.staleCutoffIso);
    return this.db
      .transaction((): boolean => {
        const result = this.db
          .prepare(
            // sent_at IS NULL is belt-and-braces alongside status = 'approved':
            // the same guard setQueueStatus and dequeueApproved apply, closed
            // here too so a row desynced back to 'approved' with a stale
            // sent_at can't be claimed and re-sent through this path (#561).
            `UPDATE target_queue SET send_started_at = ?
             WHERE id = ? AND status = 'approved' AND sent_at IS NULL AND ${markerWhere}`,
          )
          .run(...args);
        if (result.changes === 0) return false;
        // Whose claim it is, so a cold boot can tell a running sender's from a dead one's.
        this.db
          .prepare(
            "INSERT OR REPLACE INTO queue_send_owners (queue_id, marker, pid) VALUES (?, ?, ?)",
          )
          .run(input.id, input.startedAtIso, process.pid);
        return true;
      })
      .immediate();
  }

  /** Clear the marker; with `startedAtIso`, only the claim made at that time. */
  clearQueueSendingMarker(id: number, startedAtIso?: string): void {
    if (startedAtIso === undefined) {
      this.db.prepare(`UPDATE target_queue SET send_started_at = NULL WHERE id = ?`).run(id);
      return;
    }
    this.db
      .prepare(
        `UPDATE target_queue SET send_started_at = NULL WHERE id = ? AND send_started_at = ?`,
      )
      .run(id, startedAtIso);
  }

  /**
   * Sweep queue rows whose `send_started_at` is older than `maxAgeMs` (or any
   * non-null when 0, for cold-boot recovery). Classify each row by current
   * status. Status='sent' means the SDK call landed before the kill (clear
   * the marker only); otherwise the send was stranded (clear the marker,
   * draft is still on the row for retry).
   */
  sweepStaleQueueSends(input: { now: Date; maxAgeMs: number }): Array<{
    id: number;
    startedAt: string;
    ageMs: number;
    actuallySent: boolean;
  }> {
    const cutoffMs = input.now.getTime() - input.maxAgeMs;
    const rows = this.db
      .query(
        `SELECT id, status, send_started_at FROM target_queue WHERE send_started_at IS NOT NULL`,
      )
      .all() as Array<{ id: number; status: string; send_started_at: string }>;
    const swept: Array<{
      id: number;
      startedAt: string;
      ageMs: number;
      actuallySent: boolean;
    }> = [];
    // Only the marker read: one a later sender claimed since is that sender's.
    const clear = this.db.prepare(
      `UPDATE target_queue SET send_started_at = NULL WHERE id = ? AND send_started_at = ?`,
    );
    const owners = new Map(
      (
        this.db.query("SELECT queue_id AS id, marker, pid FROM queue_send_owners").all() as Array<{
          id: number;
          marker: string;
          pid: number;
        }>
      ).map((owner) => [owner.id, owner]),
    );
    for (const row of rows) {
      const startedMs = new Date(row.send_started_at).getTime();
      if (Number.isFinite(startedMs) && startedMs > cutoffMs) continue;
      // Another running process's claim stays, whatever its age: its send may be with
      // the provider, and the claim paths take a stale marker over themselves.
      const owner = owners.get(row.id);
      if (owner?.marker === row.send_started_at && runsElsewhere(owner.pid)) continue;
      const ageMs = Number.isFinite(startedMs) ? input.now.getTime() - startedMs : -1;
      if (clear.run(row.id, row.send_started_at).changes === 0) continue;
      swept.push({
        id: row.id,
        startedAt: row.send_started_at,
        ageMs,
        actuallySent: row.status === "sent",
      });
    }
    this.db
      .prepare(
        `DELETE FROM queue_send_owners WHERE NOT EXISTS (
           SELECT 1 FROM target_queue q WHERE q.id = queue_id AND q.send_started_at = marker)`,
      )
      .run();
    return swept;
  }

  /**
   * Founder-recorded commercial outcomes (meeting booked, SQL, deal won)
   * with the public context the prospect was reviewed against (#813):
   * ICP evidence of a different kind from an approval, passed to the
   * rewrite job under its own key. Lost deals, ghosting, polite replies and
   * unsubscribes are never here.
   */
  qualifiedOutcomeExamples(limit = 20): QualifiedOutcomeExample[] {
    const rows = this.db
      .query(
        `SELECT outcome, recorded_at, payload_json FROM (
           SELECT o.outcome, o.recorded_at, o.id,
                  (SELECT q.payload_json FROM target_queue q
                    WHERE q.prospect_id = o.prospect_id AND json_valid(q.payload_json)
                    ORDER BY q.sent_at DESC, q.id DESC LIMIT 1) AS payload_json
             FROM deal_outcomes o
            WHERE o.outcome IN ('meeting_booked', 'sql_qualified', 'deal_won'))
          WHERE payload_json IS NOT NULL
          ORDER BY recorded_at DESC, id DESC
          LIMIT ?`,
      )
      .all(Math.max(1, Math.floor(limit))) as Array<{
      outcome: QualifiedOutcomeExample["outcome"];
      recorded_at: string;
      payload_json: string | null;
    }>;
    return rows.flatMap((row) => {
      if (!row.payload_json) return [];
      try {
        return [
          {
            candidate: icpExampleCandidate(JSON.parse(row.payload_json) as unknown),
            outcome: row.outcome,
            recordedAt: row.recorded_at,
          },
        ];
      } catch {
        return [];
      }
    });
  }

  /**
   * Approve every pending row (of one play). `offerSkip` narrows the batch:
   * `exclude` leaves the rows whose writer found no strong offer pending.
   * `show` and `channel` narrow it as they narrow `listQueue`; a caller that
   * finishes a `ready`/`held` filter in JS passes the rows it kept as `ids`.
   */
  approveAllPending(
    opts: Omit<QueueListFilters, "status"> & {
      /** Only these rows (still pending, still matching the filters). */
      member?: string | null;
      ids?: readonly number[];
      /** The queue revision the reviewer's page read: rows changed or found since stay pending. */
      maxRevision?: number;
    } = {},
  ): number {
    if (opts.ids && opts.ids.length === 0) return 0;
    // `sent_at IS NULL` is belt-and-braces alongside `status = 'pending'`:
    // a pending row should never carry a sent_at, but the invariant lives
    // here, not in the caller (#561).
    const listed = queueListWhere(opts);
    const filters =
      opts.maxRevision == null
        ? listed
        : {
            where: [...listed.where, "revision <= ?"],
            args: [...listed.args, opts.maxRevision],
          };
    // A row some writer reopened while its move is in flight may yet land in the destination.
    const where: string[] = [
      "status = 'pending'",
      "sent_at IS NULL",
      `NOT EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = target_queue.id AND ${UNREPORTED})`,
      ...filters.where,
    ];
    // decided_by='human_bulk': a human sanctioned the batch, but no per-row
    // judgment happened: evaluation code can include or exclude these
    // explicitly instead of reverse-engineering shared timestamps.
    const now = new Date().toISOString();
    const approve = (extra: string[], extraArgs: readonly number[]): number =>
      Number(
        this.db
          .prepare(
            `UPDATE target_queue SET status = 'approved', approval_write = approval_write + 1, approved_revision = revision, reviewed_at = ?, decision = 'approve', decided_at = ?, decided_by = 'human_bulk', decided_by_member = ? WHERE ${[...where, ...extra].join(" AND ")}`,
          )
          .run(...([now, now, opts.member ?? null, ...filters.args, ...extraArgs] as never[]))
          .changes,
      );
    const ids = opts.ids;
    if (!ids) return approve([], []);
    // 400 ids a statement, as `getQueueRowsByIds` reads them, in one transaction.
    return this.db.transaction(() => {
      let n = 0;
      for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400);
        n += approve([`id IN (${part.map(() => "?").join(",")})`], part);
      }
      return n;
    })();
  }

  /**
   * The rows of one company in these plays: under its own key, and under
   * `<key>@<audience>` for each audience it was worked in, also one that has
   * since been renamed or removed. `taken` for a row that was sent, also when
   * rejected since, and for one moved to another workspace: its rejection is
   * the move, not a verdict. `own` for the row under the company's own key.
   */
  companyQueueRows(
    playNames: readonly string[],
    dedupeKey: string,
  ): Array<{ status: QueueStatus; audience: string | null; taken: number; own: number }> {
    return this.db
      .query(
        `SELECT status, ${ROW_AUDIENCE} AS audience, dedupe_key = ?2 AS own,
                (sent_at IS NOT NULL OR EXISTS (
                  SELECT 1 FROM queue_moves m WHERE m.queue_id = target_queue.id
                     AND m.state IN ('pending', 'imported'))) AS taken
           FROM target_queue
          WHERE play_name IN (SELECT value FROM json_each(?1))
            AND (dedupe_key = ?2 OR (dedupe_key > ?2 || '@' AND dedupe_key < ?2 || 'A'))`,
      )
      .all(JSON.stringify(playNames), dedupeKey) as Array<{
      status: QueueStatus;
      audience: string | null;
      taken: number;
      own: number;
    }>;
  }

  /**
   * Up to `limit` approved rows, each the oldest of the audience furthest
   * below its share of the day's first messages: those sent since local
   * midnight, those another drain holds now, and those picked here. Rows in
   * no listed audience are one group of weight 1. A group with no rows left
   * leaves its places to the others.
   */
  private dequeueWithLinkedInPriority(
    whereSql: string,
    whereArgs: unknown[],
    limit: number,
    first: readonly string[],
  ): QueueRow[] {
    const fifo = this.db
      .query(`SELECT * FROM target_queue WHERE ${whereSql} ORDER BY found_at ASC, id ASC LIMIT ?`)
      .all(...(whereArgs as never[]), limit) as QueueRow[];
    if (first.length === 0 || fifo.length === 0) return fifo;
    const liSlots: number[] = [];
    for (let i = 0; i < fifo.length; i++) {
      if (channelOf(fifo[i]!.channel) === "linkedin") liSlots.push(i);
    }
    if (liSlots.length === 0) return fifo;
    const rankSql = `CASE WHEN country IN (${first.map(() => "?").join(",")}) THEN 0 WHEN country IS NOT NULL AND country != '' THEN 1 ELSE 2 END ASC`;
    const prioritizedLi = this.db
      .query(
        `SELECT * FROM target_queue WHERE ${whereSql} AND channel = 'linkedin' ORDER BY ${rankSql}, found_at ASC, id ASC LIMIT ?`,
      )
      .all(...(whereArgs as never[]), ...first, liSlots.length) as QueueRow[];
    const out = [...fifo];
    for (let i = 0; i < liSlots.length && i < prioritizedLi.length; i++) {
      out[liSlots[i]!] = prioritizedLi[i]!;
    }
    return out;
  }

  private approvedByShare(
    playName: string,
    cutoff: string,
    limit: number,
    shares: readonly AudienceShare[],
    firstCountries: readonly string[],
  ): QueueRow[] {
    const listed = JSON.stringify(shares.map((s) => s.audience));
    const group = `CASE WHEN ${ROW_AUDIENCE} IN (SELECT value FROM json_each(?)) THEN ${ROW_AUDIENCE} ELSE '' END`;
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const used = new Map(
      (
        this.db
          .query(
            `SELECT ${group} AS audience, COUNT(*) AS n FROM target_queue
              WHERE channel IS NOT 'call'
                AND (sent_at >= ?
                  OR (status = 'approved' AND sent_at IS NULL AND drain_claimed_at >= ?))
              GROUP BY 1`,
          )
          .all(listed, midnight.toISOString(), cutoff) as Array<{ audience: string; n: number }>
      ).map((r) => [r.audience, r.n]),
    );
    const groups = [...shares, { audience: "", share: 1 }].map(({ audience, share }) => ({
      share,
      used: used.get(audience) ?? 0,
      ids: this.dequeueWithLinkedInPriority(
        `${CLAIMABLE} AND ${group} = ?`,
        [playName, cutoff, listed, audience],
        limit,
        firstCountries,
      ).map((r) => r.id),
    }));
    const picked: number[] = [];
    while (picked.length < limit) {
      let next: (typeof groups)[number] | null = null;
      for (const g of groups) {
        if (g.ids.length === 0) continue;
        if (!next || (g.used + 1) / g.share < (next.used + 1) / next.share) next = g;
      }
      if (!next) break;
      picked.push(next.ids.shift()!);
      next.used++;
    }
    return picked.map(
      (id) => this.db.query("SELECT * FROM target_queue WHERE id = ?").get(id) as QueueRow,
    );
  }

  /**
   * Atomic claim-and-return: SELECT + `drain_claimed_at` UPDATE in one
   * transaction so concurrent drains can't overlap. 15-min lease self-heals a
   * crashed drain; held/error rows back off for the lease duration. A row
   * waiting for its first call (channel `call`) is never claimed.
   */
  dequeueApproved(opts: DequeueOpts): QueueRow[] {
    // Never longer than the shared lease: the payload and channel writers
    // treat a claim older than it as expired.
    const leaseSeconds = Math.min(opts.leaseSeconds ?? DRAIN_LEASE_SECONDS, DRAIN_LEASE_SECONDS);
    const claimedAt = new Date().toISOString();
    const cutoff = new Date(Date.now() - leaseSeconds * 1000).toISOString();
    const limit = opts.limit ?? 50;
    const first = opts.firstCountries ?? currentCountries().first;
    const txn = this.db.transaction((): QueueRow[] => {
      const shares = opts.shares;
      const rows = shares?.length
        ? this.approvedByShare(opts.playName, cutoff, limit, shares, first)
        : this.dequeueWithLinkedInPriority(CLAIMABLE, [opts.playName, cutoff], limit, first);
      if (rows.length === 0) return [];
      const ids = rows.map((r) => r.id);
      const placeholders = ids.map(() => "?").join(",");
      this.db
        .prepare(`UPDATE target_queue SET drain_claimed_at = ? WHERE id IN (${placeholders})`)
        .run(...([claimedAt, ...ids] as never[]));
      return rows;
    });
    // BEGIN IMMEDIATE takes a RESERVED lock at the start of the transaction
    // instead of the default DEFERRED (which only locks on the first write).
    // In WAL mode with two processes, DEFERRED lets both transactions pass
    // the SELECT before either holds the write lock, then the second UPDATE
    // silently overwrites the first's claim. Both drains would consider the
    // rows theirs. IMMEDIATE serializes the whole thing across connections.
    return txn.immediate();
  }

  expirePendingOlderThan(days: number): number {
    // found_at is SQLite-form (column DEFAULT), so the cutoff must be too.
    const cutoff = toSqliteUtc(new Date(Date.now() - days * 24 * 3600 * 1000));
    const result = this.db
      .prepare(
        `UPDATE target_queue SET status = 'expired' WHERE status = 'pending' AND found_at < ?`,
      )
      .run(cutoff);
    return Number(result.changes);
  }

  /**
   * Pending rows across the whole queue whose writer found no strong offer
   * (`offerSkipWhere`): the /queue "No strong offer" count, which the
   * pending review list leaves out.
   */
  countPendingOfferSkips(noOfferPlays: readonly string[]): number {
    const { sql, args } = offerSkipWhere(noOfferPlays);
    const row = this.db
      .query(`SELECT COUNT(*) AS n FROM target_queue WHERE status = 'pending' AND ${sql}`)
      .get(...(args as never[])) as { n: number } | null;
    return row?.n ?? 0;
  }

  queueCounts(): Record<QueueStatus, number> {
    const rows = this.db
      .query("SELECT status, COUNT(*) AS n FROM target_queue GROUP BY status")
      .all() as Array<{ status: QueueStatus; n: number }>;
    const out: Record<QueueStatus, number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      sent: 0,
      expired: 0,
    };
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  /**
   * Approved-row count per play, across the whole queue. Deliberately ignores
   * any status/play filter the caller is showing: /queue's drain button needs
   * to know a play has drainable rows even when the visible page is filtered
   * to `pending`. Plays with zero approved rows are absent from the map.
   * Rows waiting for a first call are left out: a drain never takes them.
   */
  approvedCountsByPlay(): Record<string, number> {
    const rows = this.db
      .query(
        "SELECT play_name, COUNT(*) AS n FROM target_queue WHERE status = 'approved' AND channel IS NOT 'call' GROUP BY play_name",
      )
      .all() as Array<{ play_name: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.play_name] = r.n;
    return out;
  }

  /** Reviewed queue outcomes for one finder inside a trailing time window. */
  finderApprovalStats(input: { finder: string; sinceIso: string }): {
    approved: number;
    reviewed: number;
    rate: number | null;
  } {
    // post-funding-auto predates the registry name and writes find:post-funding.
    const sourceName = input.finder === "post-funding-auto" ? "post-funding" : input.finder;
    const source = `find:${sourceName}`;
    const row = this.db
      .query(
        `SELECT
           SUM(CASE WHEN status IN ('approved','sent') THEN 1 ELSE 0 END) AS approved,
           COUNT(*) AS reviewed
         FROM target_queue
         WHERE (source = ? OR source LIKE ?)
           AND ${humanDecisionWhereSql()}
           AND reviewed_at >= ?`,
      )
      .get(source, `${source}:%`, input.sinceIso) as {
      approved: number | null;
      reviewed: number;
    };
    const approved = row.approved ?? 0;
    const reviewed = row.reviewed ?? 0;
    return { approved, reviewed, rate: reviewed > 0 ? approved / reviewed : null };
  }

  /**
   * Associate a queued target with a known prospect (so the queue page can
   * link back to the prospect record). Only the row's own `prospect_id`
   * write lives here: `Ledger.setQueueProspectId` keeps the best-effort
   * mail-address seeding, which reaches into the prospect/mail-address
   * domains this store doesn't own.
   */
  setQueueProspectId(id: number, prospectId: number): void {
    this.db.prepare(`UPDATE target_queue SET prospect_id = ? WHERE id = ?`).run(prospectId, id);
  }

  /** A replacement requested outside the drain needs review of its new text. */
  setQueueDraftIfCurrent(input: {
    id: number;
    member?: string | null;
    previousDraft: string | null;
    previousPayload: string;
    /** The channel the draft was written for; a switch meanwhile refuses the save. */
    previousChannel?: string;
    draft: Parameters<QueueStore["setQueueDraft"]>[0]["draft"];
    /** Why the draft being replaced was discarded (see ledger-drafts.ts). */
    discardReason?: DraftDiscardReason;
  }): boolean {
    const at = new Date().toISOString();
    return this.db
      .transaction((): boolean => {
        this.stepRevision();
        const saved =
          this.db
            .prepare(`UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ?, revision = ${NEXT_REVISION},
        status = CASE WHEN status = 'approved' THEN 'pending' ELSE status END,
        approved_revision = NULL, reviewed_at = CASE WHEN status = 'approved' THEN NULL ELSE reviewed_at END
      WHERE id = ? AND last_draft_json IS ? AND payload_json = ? AND channel = COALESCE(?, channel)
      AND status != 'sent' AND sent_at IS NULL AND send_started_at IS NULL`)
            .run(
              JSON.stringify({ ...input.draft, draftedAt: at, editedBy: input.member ?? null }),
              at,
              input.id,
              input.previousDraft,
              input.previousPayload,
              input.previousChannel ?? null,
            ).changes === 1;
        if (saved) {
          this.versionQueueDraft(
            input.id,
            input.draft,
            input.discardReason,
            "machine",
            input.previousDraft,
          );
        }
        return saved;
        // IMMEDIATE: the version write reads `draft_versions` before writing it;
        // a deferred transaction would let a concurrent send slip in between.
      })
      .immediate();
  }

  /**
   * Persist the most-recent draft for this queue row (the /run page is
   * ephemeral; /queue reviews from here). Most-recent-wins on the row; the
   * replaced draft survives as a `draft_versions` row (ledger-drafts.ts).
   */
  setQueueDraft(input: {
    id: number;
    draft: {
      editedBy?: string | null;
      subject: string;
      body: string;
      flags: string[];
      sent: boolean;
      receiptIds: number[];
      dryRun: boolean;
      enrichmentFailed?: boolean;
      angle?: unknown;
      /** Voice card hash and first-touch format arm the draft was written with, when set. */
      voiceKey?: string | null;
      /** Fingerprint of the approved learned-guidance set in the prompt (#813); absent when none applied. */
      learningKey?: string | null;
      formatKey?: string | null;
      /** The `influencer` play only: which configured ask the draft makes. */
      askKey?: string | null;
      evidenceClause?: boolean;
      /** LinkedIn only: the row is a known connection, so no note was drafted. */
      knownConnection?: { readAt: string };
      /** The config the draft was written under (`draftConfigKey` in plays); unsent drafts only. */
      configKey?: string;
      /** A live drain's send gate refused this draft. */
      drainHeld?: boolean;
    };
    /** Why the draft being replaced was discarded; default `redraft` (a machine re-draft, no judgment). */
    discardReason?: DraftDiscardReason;
    /** For a sent draft: whether a human reviewed it (`sent`) or the drain shipped it unseen (`auto_sent`). */
    sentBy?: "human" | "machine";
  }): void {
    const draftedAtIso = new Date().toISOString();
    const json = JSON.stringify({ ...input.draft, draftedAt: draftedAtIso });
    this.db
      .transaction(() => {
        // The envelope this write replaces: read before the UPDATE so a draft
        // that predates versioning can still be recorded as what was replaced.
        const before = this.db
          .query(`SELECT last_draft_json AS j FROM target_queue WHERE id = ?`)
          .get(input.id) as { j: string | null } | null;
        this.stepRevision();
        this.db
          .prepare(
            `UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ?, revision = ${NEXT_REVISION} WHERE id = ?`,
          )
          .run(json, draftedAtIso, input.id);
        this.versionQueueDraft(
          input.id,
          input.draft,
          input.discardReason,
          input.sentBy ?? "machine",
          before?.j ?? null,
        );
        // IMMEDIATE: the envelope is read before the UPDATE and the version
        // table before its own writes: take the write lock up front.
      })
      .immediate();
  }

  /**
   * Mirror a queue-row draft write into `draft_versions`. An unsent draft
   * opens a version (closing the previous one as discarded); a sent draft
   * closes the open version when it is the one that shipped, else records
   * the shipped text directly (drain drafts and sends in one pass).
   */
  private versionQueueDraft(
    id: number,
    draft: {
      subject: string;
      body: string;
      flags: string[];
      sent: boolean;
      angle?: unknown;
      voiceKey?: string | null;
      /** Fingerprint of the approved learned-guidance set in the prompt (#813); absent when none applied. */
      learningKey?: string | null;
      formatKey?: string | null;
      /** Who wrote the text (a LinkedIn template or the model); absent when unrecorded. */
      writer?: unknown;
    },
    discardReason: DraftDiscardReason | undefined,
    sentBy: "human" | "machine",
    /** The `last_draft_json` this write replaced: seeds a version when the row had none. */
    previousStored: string | null,
  ): void {
    const key = this.queueVersionKey(id);
    if (!key) return;
    this.drafts.seedFromStored({ ...key, stored: previousStored });
    const base = {
      ...key,
      subject: draft.subject,
      body: draft.body,
      flags: draft.flags,
      angle: draftVersionAngle(draft.angle),
      voiceKey: typeof draft.voiceKey === "string" && draft.voiceKey ? draft.voiceKey : null,
      learningKey:
        typeof draft.learningKey === "string" && draft.learningKey ? draft.learningKey : null,
      formatKey: typeof draft.formatKey === "string" && draft.formatKey ? draft.formatKey : null,
      writer: draftWriterOf(draft.writer),
    };
    if (!draft.sent) {
      this.drafts.open({ ...base, ...(discardReason ? { discardReason } : {}) });
      return;
    }
    const outcome = sentBy === "human" ? "sent" : "auto_sent";
    if (this.drafts.openBody({ queueId: id }) === draft.body) {
      this.drafts.close({ queueId: id }, outcome);
      return;
    }
    this.drafts.close({ queueId: id }, "discarded", "redraft");
    this.drafts.insertClosed({ ...base, outcome });
  }

  /**
   * Drop a row's stored draft so nothing can send it verbatim. A moved-in
   * row's old draft was written against another workspace's edge. The open
   * draft version closes as a machine redraft: no founder judgment was made.
   */
  clearQueueDraft(id: number): void {
    this.db.transaction(() => {
      this.stepRevision();
      // A row with no draft to drop is unchanged, and keeps its revision.
      this.db
        .prepare(
          `UPDATE target_queue SET last_draft_json = NULL, last_drafted_at = NULL,
             revision = CASE WHEN last_draft_json IS NULL THEN revision ELSE ${NEXT_REVISION} END
           WHERE id = ?`,
        )
        .run(id);
      this.drafts.close({ queueId: id }, "discarded", "redraft");
    })();
  }

  /**
   * Move an unsent row to another outreach channel. Its draft was written for
   * the old channel, so it is dropped (the open version closes as a redraft)
   * and the next draft is written for the new one. False when the row is gone
   * or already sent.
   */
  setQueueChannel(
    id: number,
    channel: OutreachChannel,
    /** `from`: move the row only while it is still on that channel (`busy` otherwise). */
    opts: { leaseSeconds?: number; from?: OutreachChannel } = {},
  ): "changed" | "sent" | "busy" {
    // A row a send or a live drain lease holds keeps its channel: the send
    // already read it, and switching would drop the draft it is shipping.
    const cutoff = new Date(
      Date.now() - (opts.leaseSeconds ?? DRAIN_LEASE_SECONDS) * 1000,
    ).toISOString();
    return this.db
      .transaction((): "changed" | "sent" | "busy" => {
        const current = this.db
          .query(`SELECT play_name, channel, status, sent_at FROM target_queue WHERE id = ?`)
          .get(id) as {
          play_name: string;
          channel: string;
          status: string;
          sent_at: string | null;
        } | null;
        if (!current || current.status === "sent" || current.sent_at) return "sent";
        if (opts.from !== undefined && current.channel !== opts.from) return "busy";
        // Already on this channel: nothing to switch, and its draft stays.
        if (current.channel === channel) return "changed";
        this.stepRevision();
        const changed = this.db
          .prepare(
            `UPDATE target_queue SET channel = ?, last_draft_json = NULL, last_drafted_at = NULL, revision = ${NEXT_REVISION}
             WHERE id = ? AND status != 'sent' AND sent_at IS NULL AND send_started_at IS NULL
               AND (drain_claimed_at IS NULL OR drain_claimed_at < ?)
               AND (?4 IS NULL OR channel = ?4)`,
          )
          .run(channel, id, cutoff, opts.from ?? null).changes;
        if (changed === 0) {
          const row = this.db
            .query(`SELECT status, sent_at FROM target_queue WHERE id = ?`)
            .get(id) as { status: string; sent_at: string | null } | null;
          return !row || row.status === "sent" || row.sent_at ? "sent" : "busy";
        }
        // Off the call channel, the row is no unlogged call's to settle any
        // more: back on it, it is a new assignment.
        if (current.channel === "call") {
          this.db
            .prepare(
              "UPDATE calls SET first_touch_choice = 0 WHERE first_touch_choice = ? AND outcome IS NULL",
            )
            .run(id);
        }
        // Approval of a manual DM cannot authorize a newly generated email.
        if (current.play_name === "influencer" && current.status === "approved") {
          this.setQueueStatus({ id, status: "pending" });
        }
        this.drafts.close({ queueId: id }, "discarded", "redraft");
        return "changed";
      })
      .immediate();
  }

  /** Slot + identity for a queue row's draft versions; null when the row is gone. */
  private queueVersionKey(id: number): {
    slot: { queueId: number };
    playName: string;
    prospectKey: string;
    stepIndex: 0;
    channel: string;
  } | null {
    const row = this.db
      .query(
        `SELECT play_name, dedupe_key, channel, json_extract(payload_json, '$.email') AS email
           FROM target_queue WHERE id = ?`,
      )
      .get(id) as {
      play_name: string;
      dedupe_key: string;
      channel: string;
      email: string | null;
    } | null;
    if (!row) return null;
    const email = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
    return {
      slot: { queueId: id },
      playName: row.play_name,
      prospectKey: email || row.dedupe_key,
      stepIndex: 0,
      channel: row.channel,
    };
  }

  /**
   * The `mark-sent` path records no draft write of its own: close what the
   * founder marked, seeding it from the stored draft when the row predates
   * versioning.
   */
  closeQueueDraftVersion(id: number, outcome: "sent" | "auto_sent"): boolean {
    return this.db
      .transaction((): boolean => {
        const key = this.queueVersionKey(id);
        if (!key) return false;
        const stored = this.db
          .query(`SELECT last_draft_json AS j FROM target_queue WHERE id = ?`)
          .get(id) as { j: string | null } | null;
        this.drafts.seedFromStored({ ...key, stored: stored?.j ?? null });
        return this.drafts.close({ queueId: id }, outcome);
      })
      .immediate();
  }

  /**
   * Payload, channel and draft changes share one lock so a refused write
   * preserves the reviewed content. A live send or drain lease prevents
   * channel changes. Replacing unsent outreach content withdraws approval
   * atomically because the drain checks status alone; phone lookup markers
   * do not change outreach content and preserve approval.
   */
  updateQueuePayload(input: {
    id: number;
    payload: unknown;
    clearDraft?: boolean;
  }): "written" | "busy" {
    const json = JSON.stringify(input.payload);
    return this.db
      .transaction((): "written" | "busy" => {
        const row = this.db
          .query(
            `SELECT play_name, channel, (last_draft_json IS NOT NULL) AS drafted,
               (status = 'approved' AND sent_at IS NULL) AS approved,
               COALESCE(CASE WHEN json_valid(payload_json) AND json_valid(?1)
                 THEN json_remove(payload_json, '$.phoneLookup') = json_remove(?1, '$.phoneLookup')
               END, 0) AS same
             FROM target_queue WHERE id = ?2`,
          )
          .get(json, input.id) as {
          play_name: string;
          channel: string;
          drafted: number;
          approved: number;
          same: number;
        } | null;
        const withdraw =
          row?.approved === 1 && (!row.same || (input.clearDraft === true && row.drafted === 1));
        const channel = row ? rowChannelFor(row.play_name, input.payload) : null;
        if (
          channel &&
          channel !== row!.channel &&
          this.setQueueChannel(input.id, channel) === "busy"
        ) {
          return "busy";
        }
        if (input.clearDraft) this.clearQueueDraft(input.id);
        const resolvedCountry = resolveCountryFromPayload(input.payload);
        this.stepRevision();
        this.db
          .prepare(
            `UPDATE target_queue SET payload_json = ?, country = ?, country_source = ?, revision = ${NEXT_REVISION}${withdraw ? ", status = 'pending', reviewed_at = NULL" : ""} WHERE id = ?`,
          )
          .run(json, resolvedCountry.country, resolvedCountry.source, input.id);
        return "written";
      })
      .immediate();
  }

  /**
   * Record a phone lookup on an approved or sent row: `$.phoneLookup`
   * always (`null` removes it), `$.phone` only when a number was found. One
   * statement, so nothing else in the payload is touched. A row a send or a
   * live drain lease holds is refused (`busy`): the drain sends from the
   * payload it claimed. A sent row's status no longer moves, so its lease
   * does not matter.
   *
   * `linkedinUrl` binds the write to the person the lookup was for: when the
   * row's profile no longer names the same person (an import replaced the
   * payload), nothing is written (`moved`). Checked in the same transaction
   * as the write.
   */
  setQueuePhoneLookup(
    id: number,
    input: { phone?: string | null; lookup: QueuePhoneLookup | null; linkedinUrl?: string },
  ): "written" | "busy" | "gone" | "moved" {
    return this.db
      .transaction((): "written" | "busy" | "gone" | "moved" => {
        if (input.linkedinUrl !== undefined) {
          const current = this.db
            .query(
              `SELECT CASE WHEN json_valid(payload_json)
                           THEN json_extract(payload_json, '$.linkedinUrl') END AS url
                 FROM target_queue WHERE id = ?`,
            )
            .get(id) as { url: unknown } | null;
          if (!current) return "gone";
          const now =
            typeof current.url === "string" ? canonicalLinkedInProfileKey(current.url) : null;
          if (!now || now !== canonicalLinkedInProfileKey(input.linkedinUrl)) return "moved";
        }
        return this.writeQueuePhoneLookup(id, input);
      })
      .immediate();
  }

  private writeQueuePhoneLookup(
    id: number,
    input: { phone?: string | null; lookup: QueuePhoneLookup | null },
  ): "written" | "busy" | "gone" {
    const cutoff = new Date(Date.now() - DRAIN_LEASE_SECONDS * 1000).toISOString();
    const phone = input.phone?.trim();
    const set =
      input.lookup === null
        ? "json_remove(payload_json, '$.phoneLookup')"
        : `json_set(payload_json, '$.phoneLookup', json(?)${phone ? ", '$.phone', ?" : ""})`;
    const values =
      input.lookup === null ? [] : [JSON.stringify(input.lookup), ...(phone ? [phone] : [])];
    this.stepRevision();
    const changed = this.db
      .prepare(
        `UPDATE target_queue
            SET payload_json = ${set}, revision = ${NEXT_REVISION}
          WHERE id = ?
            AND status IN ('approved', 'sent')
            AND send_started_at IS NULL
            AND (status = 'sent' OR drain_claimed_at IS NULL OR drain_claimed_at < ?)
            AND json_valid(payload_json)`,
      )
      .run(...values, id, cutoff).changes;
    if (changed === 1) return "written";
    const row = this.db.query(`SELECT status FROM target_queue WHERE id = ?`).get(id) as {
      status: string;
    } | null;
    return row && (row.status === "approved" || row.status === "sent") ? "busy" : "gone";
  }

  /**
   * The payload of the most recent SENT queue row for this play and address:
   * how a follow-up recovers the edge the intro drew its angle from (issue
   * #584), whichever path sent it (drain, /queue send-draft, mark-sent). Null
   * when nothing was sent to them on this play, or the payload won't parse.
   */
  /**
   * `latestSentQueuePayload` plus the row's `source`, so a caller can resolve
   * its trigger, and its `id`: how a cadence with no `queue_id` finds the row
   * it started from (`cadenceQueueRow`).
   */
  latestSentQueueRow(
    playName: string,
    email: string,
  ): { id: number; payload: Record<string, unknown>; source: string } | null {
    const row = this.db
      .query(
        `SELECT id, payload_json, source FROM target_queue
          WHERE play_name = ? AND status = 'sent'
            AND lower(trim(json_extract(payload_json, '$.email'))) = lower(trim(?))
          ORDER BY sent_at DESC, id DESC LIMIT 1`,
      )
      .get(playName, email) as { id: number; payload_json: string; source: string } | null;
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { id: row.id, payload: parsed as Record<string, unknown>, source: row.source }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * `source` of the newest queue row for this play and address, whatever its
   * status: a cadence is enrolled while the row that started it is still being
   * marked sent, and the trigger it names carries per-trigger settings.
   */
  latestQueueSource(playName: string, email: string): string | null {
    const row = this.db
      .query(
        `SELECT source FROM target_queue
          WHERE play_name = ?
            AND lower(trim(json_extract(payload_json, '$.email'))) = lower(trim(?))
          ORDER BY id DESC LIMIT 1`,
      )
      .get(playName, email) as { source: string } | null;
    return row?.source ?? null;
  }

  latestSentQueuePayload(playName: string, email: string): Record<string, unknown> | null {
    const row = this.db
      .query(
        `SELECT payload_json FROM target_queue
          WHERE play_name = ? AND status = 'sent'
            AND lower(trim(json_extract(payload_json, '$.email'))) = lower(trim(?))
          ORDER BY sent_at DESC, id DESC LIMIT 1`,
      )
      .get(playName, email) as { payload_json: string } | null;
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /**
   * `latestSentQueuePayload` for a whole page of cadences at once (issue
   * #599): one query over the sent rows of the plays involved, newest first,
   * keeping the first row per `play|email`. Keyed exactly like the single-row
   * lookup canonicalises (lower-cased, trimmed email). Pairs with no email are
   * skipped; an empty input touches nothing. Never throws: `json_valid`
   * keeps a malformed row out of `json_extract` (which would fail the whole
   * query), so a bad payload is simply absent from the map.
   */
  latestSentQueuePayloads(
    pairs: ReadonlyArray<{ playName: string; email: string | null }>,
  ): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    const wanted = new Set<string>();
    const plays = new Set<string>();
    for (const p of pairs) {
      const email = p.email?.trim().toLowerCase();
      if (!email) continue;
      wanted.add(`${p.playName}|${email}`);
      plays.add(p.playName);
    }
    if (wanted.size === 0) return out;
    const playList = [...plays];
    const rows = this.db
      .query(
        `SELECT play_name, lower(trim(json_extract(payload_json, '$.email'))) AS email, payload_json
           FROM target_queue
          WHERE status = 'sent' AND json_valid(payload_json)
            AND play_name IN (${playList.map(() => "?").join(",")})
          ORDER BY sent_at DESC, id DESC`,
      )
      .all(...playList) as Array<{ play_name: string; email: string | null; payload_json: string }>;
    for (const row of rows) {
      if (!row.email) continue;
      const key = `${row.play_name}|${row.email}`;
      if (!wanted.has(key) || out.has(key)) continue;
      try {
        const parsed: unknown = JSON.parse(row.payload_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.set(key, parsed as Record<string, unknown>);
        }
      } catch {
        // an unparsable payload is no reminder; the row simply has none
      }
      if (out.size === wanted.size) break;
    }
    return out;
  }

  /**
   * Merge a few keys into a LIVE queue row's payload (issue #592): pending or
   * approved, not sent, not mid-send. One statement, so there is no window
   * between checking eligibility and writing: a row that got sent between the
   * caller's listing and this call is simply not updated, and the caller is
   * told. `updateQueuePayload` above has no guard and stays for the paths that
   * own their row (the manual add's research rewrite).
   *
   * `expect` makes it a compare-and-set: each JSON path must still hold the
   * scalar value the caller read (null: absent), checked in the same
   * statement, so a write bound to what the caller reviewed never lands on
   * something that replaced it.
   *
   * `discardDraft` drops the stored draft in the same write;
   * `discardDraftOnOfferChange` only on an email row, and only when the patch
   * changes the offer the draft restates (`offerKeySql`): an approval stamp
   * keeps it, and a row on another channel keeps its draft as it was.
   */
  patchLiveQueuePayload(input: {
    id: number;
    patch: Record<string, unknown>;
    expect?: Array<{ path: string; value: string | null }>;
    /**
     * The row's review state as the caller read it: its status, its count of
     * approvals (`approval_write`) and the time of its last decision
     * (`decided_at`, which a rejection moves too), each when known. A row
     * approved, rejected or sent back since is left alone, whatever it reads now.
     */
    expectReview?: {
      status: "pending" | "approved";
      approvalWrite?: number;
      decidedAt?: string | null;
    };
    expectPayloadJson?: string;
    discardDraft?: boolean;
    discardDraftOnOfferChange?: boolean;
    leaseHeldAt?: string;
  }): boolean {
    const guards = input.expect ?? [];
    const whole = input.expectPayloadJson !== undefined;
    const lease = whole ? input.leaseHeldAt : undefined;
    const patch = JSON.stringify(input.patch);
    // A drain adding research to its own row keeps the approval it is sending under.
    // A live drain lease holds the row: the drain sends from the payload it
    // claimed, so a patch now would store one offer while it sends another.
    const cutoff = new Date(Date.now() - DRAIN_LEASE_SECONDS * 1000).toISOString();
    return this.db.transaction(() => {
      this.stepRevision();
      // Read after the revision write took the lock: the update sees this payload.
      const read =
        input.discardDraftOnOfferChange === true
          ? (this.db
              .query(
                `SELECT ${offerKeySql("n")} IS NOT ${offerKeySql("o")} AS changed, channel, d
                   FROM (SELECT payload_json AS o, json_patch(payload_json, ?) AS n, channel,
                                last_draft_json AS d
                           FROM target_queue WHERE id = ? AND json_valid(payload_json))`,
              )
              .get(patch, input.id) as {
              changed: number;
              channel: string;
              d: string | null;
            } | null)
          : null;
      const stale = read?.changed === 1 && channelOf(read.channel) === "email";
      const discard = input.discardDraft || stale;
      // The copy goes; what the drain reads off the draft to pace itself stays.
      const left = stale && !input.discardDraft ? draftControlState(read.d) : null;
      const review = input.expectReview;
      const counted = review?.approvalWrite !== undefined;
      const dated = review?.decidedAt !== undefined;
      const r = this.db
        .prepare(
          `UPDATE target_queue
              SET payload_json = json_patch(payload_json, ?), revision = ${NEXT_REVISION}${lease ? `, approved_revision = CASE WHEN approved_revision IS revision THEN ${NEXT_REVISION} ELSE approved_revision END` : ""}${discard ? ", last_draft_json = ?, last_drafted_at = NULL" : ""}
            WHERE id = ?
              AND status IN ('pending', 'approved')
              AND sent_at IS NULL
              AND send_started_at IS NULL
              AND (drain_claimed_at IS NULL OR drain_claimed_at < ?${lease ? " OR drain_claimed_at = ?" : ""})
              AND json_valid(payload_json)${review ? `\n              AND status = ?${counted ? " AND approval_write = ?" : ""}${dated ? " AND decided_at IS ?" : ""}` : ""}${whole ? "\n              AND payload_json = ?" : ""}${guards.map(() => "\n              AND json_extract(payload_json, ?) IS ?").join("")}`,
        )
        .run(
          patch,
          ...(discard ? [left] : []),
          input.id,
          cutoff,
          ...(lease ? [lease] : []),
          ...(review
            ? [
                review.status,
                ...(counted ? [review.approvalWrite!] : []),
                ...(dated ? [review.decidedAt!] : []),
              ]
            : []),
          ...(whole ? [input.expectPayloadJson!] : []),
          ...guards.flatMap((g) => [g.path, g.value]),
        );
      if (r.changes !== 1) return false;
      if (stale) {
        // A copy with no version yet (stored before versioning) goes into history first.
        const key = this.queueVersionKey(input.id);
        if (key) this.drafts.seedFromStored({ ...key, stored: read.d });
      }
      if (discard) this.drafts.close({ queueId: input.id }, "discarded", "redraft");
      return true;
    })();
  }

  latestQueueId(): number {
    const row = this.db.query("SELECT COALESCE(MAX(id), 0) AS id FROM target_queue").get() as {
      id: number;
    };
    return row.id;
  }

  /** Newly-created pending rows, used by the post-finder product research stage. */
  listPendingQueueAfterId(id: number): QueueRow[] {
    return this.db
      .query("SELECT * FROM target_queue WHERE id > ? AND status = 'pending' ORDER BY id ASC")
      .all(id) as QueueRow[];
  }

  /**
   * Set a queue row's `notes` without touching its status. Used by the manual
   * add-prospect flow to update the transient "researching profile…" note to
   * a "no email found" flag (or a research-failed message) once the async job
   * settles. Pass an empty string to clear it.
   */
  setQueueNotes(input: { id: number; notes: string }): void {
    this.db
      .prepare(`UPDATE target_queue SET notes = ? WHERE id = ?`)
      .run(input.notes === "" ? null : input.notes, input.id);
  }

  /**
   * Undo a cross-workspace move's reservation (issue #983). The move route
   * reserves the source row as `rejected` with a per-move note
   * (`moved to <workspace> #<id>`); when every overlapping hand-over fails
   * it puts the status and notes it captured back. One compare-and-set
   * UPDATE: the row is written only while it is still `rejected` and still
   * carries `reservedNotes`, so an older request that lost the row to a later
   * move, or to a founder's own edit meanwhile, leaves it alone. The status
   * check matters on its own: approving keeps the note (the approve route
   * passes none), so without it a founder's approval made during the move,
   * or the send that followed it, would be written over. Returns whether the
   * row was restored. A row that was sent meanwhile is never put back to
   * pending/approved (the drain would re-email the person).
   */
  restoreQueueMoveIf(input: {
    id: number;
    reservedNotes: string;
    member?: string | null;
    /**
     * Restore the captured decision with its member, including bulk and
     * machine decisions, and the captured review time, null included.
     */
    previousDecision?: Pick<
      QueueRow,
      "reviewed_at" | "decision" | "decided_at" | "decided_by" | "decision_reason"
    >;
    status: QueueStatus;
    notes: string | null;
    /**
     * The revision the row carried when the reservation captured it. Its
     * approval comes back only while the row still carries it; a row changed
     * while reserved, or captured without one, comes back pending.
     */
    revision?: number;
  }): boolean {
    const now = new Date().toISOString();
    const decision =
      input.status === "approved" ? "approve" : input.status === "rejected" ? "reject" : null;
    const previousDecision = input.previousDecision ?? {
      reviewed_at: input.status === "pending" ? null : now,
      decision,
      decided_at: decision ? now : null,
      decided_by: decision ? "human" : null,
      decision_reason: null,
    };
    // Every restored status gets its decision back, `expired` included: the
    // reservation overwrote these columns whatever the row's status was, and
    // the member below is restored unconditionally, so skipping one status
    // would leave the move's `reject` beside the prior member. `reviewed_at`
    // goes back with it: the reservation stamped its own time there, and
    // few-shot ordering and the source report's window both read that column.
    const sentGuard =
      input.status === "pending" || input.status === "approved"
        ? " AND status != 'sent' AND sent_at IS NULL"
        : "";
    const r = this.revising(() =>
      this.db
        .prepare(
          `UPDATE target_queue SET status = CASE WHEN $status = 'approved' AND revision IS NOT $revision THEN 'pending' ELSE $status END, revision = CASE WHEN $status = 'pending' OR ($status = 'approved' AND revision IS NOT $revision) THEN ${NEXT_REVISION} ELSE revision END, notes = $notes, decided_by_member = $member, send_started_at = NULL, approval_write = approval_write + 1, approved_revision = CASE WHEN $status = 'approved' AND revision IS $revision THEN revision END, reviewed_at = CASE WHEN $status = 'approved' AND revision IS NOT $revision THEN NULL ELSE $reviewedAt END, decision = $decision, decided_at = $decidedAt, decided_by = $decidedBy, decision_reason = $decisionReason WHERE id = $id AND status = 'rejected' AND notes = $reserved${sentGuard}`,
        )
        .run({
          $revision: input.revision ?? null,
          $status: input.status,
          $notes: input.notes === "" ? null : input.notes,
          $id: input.id,
          $reserved: input.reservedNotes,
          $member: input.member ?? null,
          $reviewedAt: previousDecision.reviewed_at,
          $decision: previousDecision.decision,
          $decidedAt: previousDecision.decided_at,
          $decidedBy: previousDecision.decided_by,
          $decisionReason: previousDecision.decision_reason ?? null,
        }),
    );
    return r.changes === 1;
  }

  isMoveReservation(row: QueueRow): boolean {
    if (row.status !== "rejected") return false;
    // Older writers record just the reservation note.
    if (/(?:^| · )moved to \S+(?: #[a-z0-9]+)?$/i.test(row.notes ?? "")) return true;
    return !!this.db
      .query(
        "SELECT 1 FROM queue_moves WHERE queue_id = ? AND state IN ('pending', 'imported') LIMIT 1",
      )
      .get(row.id);
  }

  /** Forget the row's imported moves; with `destination`, only those to that workspace. */
  forgetReclaimedImports(id: number, destination?: string): void {
    if (destination === undefined) {
      this.db.prepare("DELETE FROM queue_moves WHERE queue_id = ? AND state = 'imported'").run(id);
      return;
    }
    for (const move of this.importedMoves(id)) {
      if (move.destination === destination) {
        this.db.prepare("DELETE FROM queue_moves WHERE move_id = ?").run(move.moveId);
      }
    }
  }

  /**
   * The row's imported moves, each with the workspace it went to: the column,
   * or, for a move recorded before it, the workspace its own reservation note
   * names (`moved to <workspace> #<8 hex>`, written by the move route). Null
   * when neither says.
   */
  importedMoves(id: number): Array<{ moveId: string; destination: string | null }> {
    const rows = this.db
      .query(
        "SELECT move_id AS moveId, destination, reserved_note AS note FROM queue_moves WHERE queue_id = ? AND state = 'imported'",
      )
      .all(id) as Array<{ moveId: string; destination: string | null; note: string | null }>;
    return rows.map(({ moveId, destination, note }) => ({
      moveId,
      destination: destination ?? notedDestination(note),
    }));
  }

  /** Which of `ids` a move holds that has not reported. */
  queueIdsWithPendingMoves(ids: readonly number[]): Set<number> {
    const out = new Set<number>();
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      const rows = this.db
        .query(
          `SELECT DISTINCT queue_id AS id FROM queue_moves WHERE ${UNREPORTED} AND queue_id IN (${part.map(() => "?").join(",")})`,
        )
        .all(...(part as never[])) as Array<{ id: number }>;
      for (const r of rows) out.add(r.id);
    }
    return out;
  }

  /** Whether a move of the row, from any server, has not yet reported how its hand-over ended. */
  hasPendingMove(id: number): boolean {
    return !!this.db
      .query(`SELECT 1 FROM queue_moves WHERE queue_id = ? AND ${UNREPORTED} LIMIT 1`)
      .get(id);
  }

  /**
   * Reserve a row for a cross-workspace move (`rejected` under the move's
   * note) and record the move as in flight, in one transaction, where every
   * server sharing the ledger reads it. Returns the row as the reservation
   * found it: the state a refused move restores. Null, with nothing written,
   * for a row that is gone, approved, sent or being sent, under a live drain
   * lease, held by a move that has not reported, or held in another workspace
   * by an import (`moveRefusal`). Only an unapproved row moves, so no send of
   * this workspace can be under way for it.
   */
  reserveQueueMove(
    input: {
      moveId: string;
      destination: string;
      destinationLedger: string;
      /** The destination's `session`; a move reserved without one settles only as imported. */
      destinationSession?: string;
      /** The move's note, written from the row as the reservation reads it. */
      noteFor?: (row: QueueRow) => string;
    } & Omit<Parameters<QueueStore["setQueueStatus"]>[0], "status">,
  ): QueueRow | null {
    const { moveId, destination, destinationLedger, destinationSession, noteFor, ...reservation } =
      input;
    return this.db
      .transaction((): QueueRow | null => {
        const found = this.getQueueRow(input.id);
        if (!found || this.moveRefusal(found) !== null) return null;
        // A refused move restores only while the row carries its own note, so it always has one.
        const notes =
          noteFor?.(found) || reservation.notes || `moved to ${destination} #${moveId.slice(0, 8)}`;
        this.db
          .prepare("DELETE FROM queue_moves WHERE queue_id = ? AND state = 'failed'")
          .run(input.id);
        const original = JSON.stringify({
          status: found.status,
          notes: found.notes,
          revision: found.revision ?? 0,
          member: found.decided_by_member ?? null,
          previousDecision: {
            reviewed_at: found.reviewed_at,
            decision: found.decision,
            decided_at: found.decided_at,
            decided_by: found.decided_by,
            decision_reason: found.decision_reason,
          },
        });
        this.db
          .prepare(`INSERT INTO queue_moves (move_id, queue_id, state, started_at, restore_json, reserved_note, destination, destination_ledger, destination_session)
          VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)`)
          .run(
            moveId,
            input.id,
            new Date().toISOString(),
            original,
            notes,
            destination,
            destinationLedger,
            destinationSession ?? null,
          );
        this.writeQueueStatus({ ...reservation, notes, status: "rejected" });
        return found;
      })
      .immediate();
  }

  /** Why the row cannot be moved now, or null when it can. */
  moveRefusal(
    row: QueueRow,
  ): "approved" | "sent" | "sending" | "draining" | "moving" | "moved" | null {
    if (row.status === "sent" || row.sent_at != null) return "sent";
    if (row.status === "approved") return "approved";
    if (row.send_started_at != null) return "sending";
    if (
      row.drain_claimed_at != null &&
      Date.now() - Date.parse(row.drain_claimed_at) < DRAIN_LEASE_SECONDS * 1000
    )
      return "draining";
    if (this.hasPendingMove(row.id)) return "moving";
    const imported = this.db
      .query("SELECT 1 FROM queue_moves WHERE queue_id = ? AND state = 'imported' LIMIT 1")
      .get(row.id);
    return imported ? "moved" : null;
  }

  /** The row's moves that have not reported, with the workspace and ledger each went to. */
  pendingQueueMoves(id: number): PendingQueueMove[] {
    const moves = this.db
      .query(
        `SELECT move_id AS moveId, destination, destination_ledger AS destinationLedger,
           destination_session AS destinationSession, started_at AS startedAt, reserved_note AS note,
           (SELECT COUNT(*) FROM queue_moves n WHERE n.queue_id = queue_moves.queue_id) AS moves
         FROM queue_moves WHERE queue_id = ? AND ${UNREPORTED} ORDER BY rowid`,
      )
      .all(id) as Array<PendingQueueMove & { note: string | null; moves: number }>;
    return moves.map((move) => ({
      moveId: move.moveId,
      destination: move.destination ?? notedDestination(move.note),
      destinationLedger: move.destinationLedger,
      destinationSession: move.destinationSession,
      startedAt: move.startedAt,
      alone: move.moves === 1,
    }));
  }

  /** This ledger's own token, which a move's source keeps to know whom it asked. */
  ledgerIdentity(): string {
    return (
      this.db.query("SELECT token FROM ledger_identity WHERE id = 1").get() as { token: string }
    ).token;
  }

  /**
   * The destination side of a move's report, in the import's own write
   * transaction: record `moveId` imported as `queueId`. False when the source
   * already asked and was told `refused`: the import must not land.
   */
  recordQueueImport(input: { moveId: string; queueId: number }): boolean {
    const existing = this.db
      .query("SELECT outcome FROM queue_imports WHERE move_id = ?")
      .get(input.moveId) as { outcome: string } | null;
    if (existing) return existing.outcome === "imported";
    this.db
      .prepare(
        "INSERT INTO queue_imports (move_id, outcome, queue_id, recorded_at) VALUES (?, 'imported', ?, ?)",
      )
      .run(input.moveId, input.queueId, new Date().toISOString());
    return true;
  }

  /** The row an earlier delivery of `moveId` imported, if one did. */
  importedQueueId(moveId: string): number | null {
    const row = this.db
      .query("SELECT queue_id FROM queue_imports WHERE move_id = ? AND outcome = 'imported'")
      .get(moveId) as { queue_id: number | null } | null;
    return row?.queue_id ?? null;
  }

  /**
   * The destination's final word on `moveId`: `imported` when its import
   * landed, else `refused`, recorded so that the import never lands after.
   * Under the write lock, so it and the import are ordered. `asked` is the
   * source's later question. Only the `session` it sent the move to knows the
   * import did not land; any other handle, or one that lost imports since the
   * move began (`restoredAt`), answers `unknown` and records nothing.
   */
  queueImportOutcome(
    moveId: string,
    asked?: { startedAt?: string; session?: string },
  ): ImportOutcome {
    const forgotten =
      this.importedHere.has(moveId) ||
      (asked !== undefined &&
        (asked.session !== this.session || this.mayHaveForgotten(asked.startedAt)));
    return this.db
      .transaction((): ImportOutcome => {
        const recorded = () =>
          this.db
            .query("SELECT outcome, queue_id, session FROM queue_imports WHERE move_id = ?")
            .get(moveId) as {
            outcome: "imported" | "refused";
            queue_id: number | null;
            session: string | null;
          } | null;
        if (forgotten && !recorded())
          return { outcome: "unknown", queueId: null, session: this.session };
        this.db
          .prepare(
            "INSERT OR IGNORE INTO queue_imports (move_id, outcome, recorded_at, session) VALUES (?, 'refused', ?, ?)",
          )
          .run(moveId, new Date().toISOString(), this.session);
        const row = recorded()!;
        // A refusal stands on the handle that gave it, whichever handle reads it back.
        const session = row.outcome === "refused" ? row.session : this.session;
        return { outcome: row.outcome, queueId: row.queue_id, ...(session ? { session } : {}) };
      })
      .immediate();
  }

  /** Without a recorded receiver identity, absence cannot prove that a legacy move never landed. */
  legacyQueueImportOutcome(input: LegacyMove & { startedAt?: string }): ImportOutcome {
    const held = this.getQueueRowByDedupe(input.playName, input.dedupeKey);
    return held
      ? { outcome: "imported", queueId: held.id, session: this.session }
      : { outcome: "unknown", queueId: null, session: this.session };
  }

  /** Whether the source of an older build's move was already told that it did not land. */
  legacyImportRefused(from: { workspace: string; queueId: number }): boolean {
    return !!this.db
      .query("SELECT 1 FROM queue_imports WHERE move_id = ? AND outcome = 'refused'")
      .get(legacyMoveKey(from));
  }

  /**
   * `write`, marked as a named move's import: the ledger takes it for a source
   * row whose unnamed move it refused (`queue_legacy_refused_import`). No
   * commit holds the mark, so an older build's write never passes on it.
   */
  asNamedImport<T>(from: { workspace: string; queueId: number }, write: () => T): T {
    const source = legacyMoveKey(from);
    return this.db
      .transaction((): T => {
        this.db
          .prepare("INSERT OR IGNORE INTO queue_named_imports (source) VALUES (?)")
          .run(source);
        const out = write();
        this.db.prepare("DELETE FROM queue_named_imports WHERE source = ?").run(source);
        return out;
      })
      .immediate();
  }

  /**
   * Count an import in its own write, and in a file beside the database that
   * a backup of it does not carry, written before the commit: a ledger later
   * holding fewer imports than the file was put back from a backup. The
   * import's last write: `moveId` is then remembered as imported by this handle.
   */
  countQueueImport(moveId?: string | null): void {
    const file = this.importWitness();
    if (file) {
      this.restoredAt();
      this.db
        .prepare("UPDATE ledger_identity SET imports = COALESCE(imports, 0) + 1 WHERE id = 1")
        .run();
      this.writeImportWitness(file);
    }
    if (moveId) this.importedHere.add(moveId);
  }

  /**
   * The time from which this ledger can show it kept every import: when it
   * was last found with no file vouching for it (`witnessedSince`), which is
   * also when a build that counts first opened it. It cannot say that a move
   * begun before then never landed. Null only for a ledger in memory.
   */
  restoredAt(): string | null {
    const file = this.importWitness();
    const settled = (): boolean => {
      const own = this.importCount();
      return (
        own.imports != null && own.since != null && this.witnessedSince(file!, own) === own.since
      );
    };
    if (file && !settled()) {
      // Under the write lock: an import in another process writes the file before it commits.
      this.db
        .transaction((): void => {
          if (settled()) return;
          const own = this.importCount();
          const seen = this.witnessedSince(file, own);
          // A backup put back keeps neither time: the later of the two stands.
          const kept = seen != null && own.since != null && own.since > seen ? own.since : seen;
          this.db
            .prepare(
              "UPDATE ledger_identity SET imports = COALESCE(imports, ?), restored_at = ? WHERE id = 1",
            )
            .run(this.importsBeforeCount(), kept ?? new Date().toISOString());
          // Before the commit: a time whose write is rolled back is read from the file again.
          this.writeImportWitness(file);
        })
        .immediate();
    }
    return this.importCount().since;
  }

  /** Whether an import of a move begun at `startedAt` may be one this ledger lost. */
  private mayHaveForgotten(startedAt: string | undefined): boolean {
    const restoredAt = this.restoredAt();
    return restoredAt != null && !(Date.parse(startedAt ?? "") > Date.parse(restoredAt));
  }

  /** The import count's file beside an on-disk ledger; null for one in memory. */
  private importWitness(): string | null {
    const file = this.db.filename;
    return file && file !== ":memory:" && !file.startsWith("file:")
      ? `${resolve(file)}.imports`
      : null;
  }

  /** `imports` is null until this ledger first counts (`importsBeforeCount`). */
  private importCount(): { token: string; imports: number | null; since: string | null } {
    return this.db
      .query("SELECT token, imports, restored_at AS since FROM ledger_identity WHERE id = 1")
      .get() as { token: string; imports: number | null; since: string | null };
  }

  /**
   * The imports a ledger holds from before it counted them: each move it
   * recorded, and each row that carries another workspace's provenance without
   * one (an older build's import). A backup from before any of them holds fewer.
   */
  private importsBeforeCount(): number {
    const held = this.db
      .query(
        `SELECT (SELECT COUNT(*) FROM queue_imports WHERE outcome = 'imported') +
           (SELECT COUNT(*) FROM target_queue
            WHERE CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.movedFrom.workspace') END IS NOT NULL
              AND id NOT IN (SELECT queue_id FROM queue_imports
                WHERE outcome = 'imported' AND queue_id IS NOT NULL)) AS n`,
      )
      .get() as { n: number };
    return held.n;
  }

  /**
   * The time the file lets this ledger vouch from. Null when it vouches for
   * nothing: it is gone or unreadable, is another ledger's, or counts imports
   * this ledger lacks. A ledger with no such file cannot show it was not put
   * back, whatever it holds.
   */
  private witnessedSince(file: string, own: ReturnType<QueueStore["importCount"]>): string | null {
    const seen = ((): { token?: unknown; imports?: unknown; since?: unknown } | null => {
      try {
        return JSON.parse(readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    })();
    if (typeof seen?.imports !== "number" || typeof seen.since !== "string") return null;
    const behind = seen.imports > (own.imports ?? this.importsBeforeCount());
    return seen.token !== own.token || behind ? null : seen.since;
  }

  private writeImportWitness(file: string): void {
    const pending = `${file}.${process.pid}`;
    writeFileSync(pending, JSON.stringify(this.importCount()), { mode: 0o600 });
    renameSync(pending, file);
  }

  /**
   * Record how a reserved move's hand-over ended, on the destination's word
   * only. A refused move's `restore` lands only while no move of the row
   * imported it or is still unreported, and then only as `restoreQueueMoveIf`
   * allows. An imported move's hold on the source row is the ledger's
   * (`queue_move_imported`), whichever build records it. Returns whether the
   * row was restored.
   */
  settleQueueMove(input: {
    moveId: string;
    id: number;
    imported: boolean;
    /** Restore a refused move's row; what it restores is the record's own snapshot. */
    restore?: boolean | Parameters<QueueStore["restoreQueueMoveIf"]>[0];
  }): boolean {
    return this.db
      .transaction((): boolean => {
        const settled = this.db
          .prepare(
            `UPDATE queue_moves SET state = ? WHERE move_id = ? AND queue_id = ? AND state = 'pending'`,
          )
          .run(input.imported ? "imported" : "failed", input.moveId, input.id);
        if (!settled.changes) return false;
        if (input.imported || !input.restore) return false;
        const held = this.db
          .query(
            "SELECT 1 FROM queue_moves WHERE queue_id = ? AND state IN ('imported', 'pending') LIMIT 1",
          )
          .get(input.id);
        if (held) return false;
        // The reservation the row still carries is the one to undo, not the newest record.
        const last = this.db
          .query(
            `SELECT restore_json, reserved_note FROM queue_moves
             WHERE queue_id = ?1 AND reserved_note = (SELECT notes FROM target_queue WHERE id = ?1)
             ORDER BY rowid DESC LIMIT 1`,
          )
          .get(input.id) as { restore_json: string | null; reserved_note: string | null } | null;
        if (!last?.restore_json || !last.reserved_note) return false;
        return this.restoreQueueMoveIf({
          ...JSON.parse(last.restore_json),
          id: input.id,
          reservedNotes: last.reserved_note,
        });
      })
      .immediate();
  }

  /**
   * Overwrite a queue row's shadow priority (the `score-prospects` backfill
   * writer). Pass null to clear.
   */
  setQueuePriority(id: number, priority: ProspectPriority | null): void {
    this.db
      .prepare(`UPDATE target_queue SET priority_json = ? WHERE id = ?`)
      .run(priority ? JSON.stringify(priority) : null, id);
  }

  /**
   * Rows the score-prospects backfill considers: pending + approved. Approved
   * implies unsent. A dispatched row moves to status 'sent'. Id-ascending so
   * an interrupted run resumes deterministically.
   */
  listQueueRowsForScoring(
    opts: { playName?: string; limit?: number; allStatuses?: boolean } = {},
  ): QueueRow[] {
    const args: unknown[] = [];
    // Default scope is the live queue; `allStatuses` widens to full history so
    // scores can be compared against dispositions already made (methodology
    // evaluation). It never changes what any consumer DOES with a score.
    let where = opts.allStatuses ? `1=1` : `status IN ('pending','approved')`;
    if (opts.playName) {
      where += ` AND play_name = ?`;
      args.push(opts.playName);
    }
    // Unbounded by default: the caller filters already-scored rows AFTER this
    // read, so a default LIMIT would pin every run to the same prefix and rows
    // past it could never be reached.
    let limitSql = "";
    if (opts.limit !== undefined) {
      limitSql = ` LIMIT ?`;
      args.push(opts.limit);
    }
    return this.db
      .query(`SELECT * FROM target_queue WHERE ${where} ORDER BY id ASC${limitSql}`)
      .all(...(args as never[])) as QueueRow[];
  }

  /**
   * Every sent queue row joined to its outcome evidence (Phase 3 of #410).
   * The prospect link is `prospect_id` when the post-send backfill caught it,
   * else an email join (LOWER/TRIM defeats the index: acceptable, this is an
   * offline report path over hundreds of rows). `COALESCE(kind,'human')` is
   * mandatory: pre-v23 replies have NULL kind and read as human everywhere.
   * A paid pilot ranks between qualified and won.
   * `deal_lost`/`ghosted` map to no rank on purpose: deal_outcomes is
   * positives-only by construction (the cadences modal offers only the three
   * positive states), so its absence is never evidence of failure.
   */
  listSentOutcomeRows(opts: { playName?: string } = {}): SentOutcomeRawRow[] {
    const args: unknown[] = [];
    let where = `q.status = 'sent' AND q.sent_at IS NOT NULL`;
    if (opts.playName) {
      where += ` AND q.play_name = ?`;
      args.push(opts.playName);
    }
    return this.db
      .query(
        `SELECT q.id, q.play_name, q.dedupe_key, q.priority_json, q.sent_at,
                q.decision, q.decided_by,
                COALESCE(q.prospect_id, p.id) AS joined_prospect_id,
                json_extract(q.payload_json, '$.email') AS payload_email,
                (SELECT MIN(ir.received_at) FROM inbox_replies ir
                  WHERE ir.prospect_id = COALESCE(q.prospect_id, p.id)
                    AND COALESCE(ir.kind, 'human') = 'human') AS first_email_reply_at,
                (SELECT ir.intent FROM inbox_replies ir
                  WHERE ir.prospect_id = COALESCE(q.prospect_id, p.id)
                    AND COALESCE(ir.kind, 'human') = 'human'
                  ORDER BY ir.received_at ASC, ir.id ASC LIMIT 1) AS first_email_reply_intent,
                (SELECT MIN(ce.occurred_at) FROM channel_events ce
                  WHERE ce.prospect_id = COALESCE(q.prospect_id, p.id)
                    AND ce.event_type = 'reply') AS first_channel_reply_at,
                (SELECT MAX(CASE d.outcome WHEN 'deal_won' THEN 5
                                           WHEN 'pilot_paid' THEN 4
                                           WHEN 'sql_qualified' THEN 3
                                           WHEN 'meeting_booked' THEN 2
                                           ELSE NULL END)
                   FROM deal_outcomes d
                  WHERE d.prospect_id = COALESCE(q.prospect_id, p.id)) AS deal_rank
         FROM target_queue q
         LEFT JOIN prospects p
           ON p.email = LOWER(TRIM(json_extract(q.payload_json, '$.email')))
         WHERE ${where}
         ORDER BY q.id ASC`,
      )
      .all(...(args as never[])) as SentOutcomeRawRow[];
  }

  /**
   * Expire live `breakup-revive` queue rows for a prospect. A stop or a
   * reply (via any channel) means the deliberate re-engagement play should
   * no longer fire. Matches by prospect id (linked rows) OR the play's own
   * `prospect:<id>` dedupe key (rows enqueued before linking). Called
   * directly from `ledger-cadence.ts`'s `stopCadence`, `recordLinkedInReply`
   * and `recordProspectReply`, which live outside this store's domain, but
   * the write itself only ever touches `target_queue`, so it lives here.
   */
  expireBreakupReviveQueue(prospectId: number, reason: string): void {
    this.db
      .prepare(
        `UPDATE target_queue
         SET status = 'expired',
             notes = CASE WHEN notes IS NULL OR notes = '' THEN ?
                          ELSE notes || ' · ' || ? END
         WHERE (prospect_id = ? OR dedupe_key = ?)
           AND play_name = 'breakup-revive'
           AND status IN ('pending', 'approved')`,
      )
      .run(`expired: ${reason}`, `expired: ${reason}`, prospectId, `prospect:${prospectId}`);
  }

  /** Run a read-only SQL query against the open ledger connection (used by live-read projection). */
  queryReadOnly<T>(sql: string, ...args: unknown[]): T[] {
    return this.db.query(sql).all(...(args as never[])) as T[];
  }
}

/**
 * Has this prospect answered, on any channel? A human email reply
 * (`inbox_replies`, where a missing `kind` is a human one), a LinkedIn reply
 * (`channel_events`), or a step whose status flipped to `replied` (legacy
 * rows that predate `inbox_replies`). One statement of three existence
 * probes (issue #929): the approve guard asks this of a row that already
 * left `pending`, and it used to read all three collections in full to run
 * `.some()` over each. Same answer as `hasReplied` over those collections.
 */
export function prospectHasReplied(db: Database, prospectId: number): boolean {
  const row = db
    .query<{ replied: number }, [number, number, number]>(
      `SELECT (EXISTS (SELECT 1 FROM inbox_replies
                        WHERE prospect_id = ? AND COALESCE(kind, 'human') = 'human' LIMIT 1)
            OR EXISTS (SELECT 1 FROM channel_events
                        WHERE prospect_id = ? AND event_type = 'reply' LIMIT 1)
            OR EXISTS (SELECT 1 FROM sequence_events
                        WHERE prospect_id = ? AND status = 'replied' LIMIT 1)) AS replied`,
    )
    .get(prospectId, prospectId, prospectId);
  return row?.replied === 1;
}
