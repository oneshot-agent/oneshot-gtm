/**
 * Results by offer: what came of the calls and the deals made under each
 * version of a named offer. A call is read from the offer it kept, a deal
 * outcome from the offer stamped on it when it was recorded, so an edit to a
 * named offer never moves history. Only what the founder confirmed is read:
 * a transcript's suggested summary is never counted.
 */
import type { Database } from "bun:sqlite";
import {
  CALL_CONVERSATION_OUTCOMES,
  isCallConversation,
  isNamedOfferRef,
  type CallOutcome,
  type NamedOfferRef,
  type OfferNoteCount,
  type OfferVersionStats,
} from "@oneshot-gtm/shared-types";
import { latestSentPlayForProspect, listCadencesForProspect } from "./ledger-cadence.ts";
import { getCallOffer } from "./ledger-calls.ts";
import { QueueStore } from "./ledger-queue.ts";
import { sqliteToIso, toSqliteUtc } from "./time.ts";

const DAY_MS = 24 * 3600 * 1000;
const NOTES_KEPT = 5;

function parseObject(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const namedOf = (value: unknown): NamedOfferRef | null =>
  isNamedOfferRef(value) ? { id: value.id, version: value.version } : null;

/**
 * The named offer version a deal outcome is recorded under: the one the
 * offer of the prospect's latest conversation call was fitted from, else the
 * one of their current offer, found as a call brief finds it: on the cadence
 * of the play named (else their active one, the last sent, their queue
 * row's), and with no cadence on their unsent queue row or the row a first
 * call closed. Null when that offer was fitted from none, or there is none.
 */
export function prospectOfferStamp(
  db: Database,
  input: { prospectId: number; playName?: string | null },
): NamedOfferRef | null {
  const spoke = CALL_CONVERSATION_OUTCOMES.map(() => "?").join(", ");
  const call = db
    .query(
      `SELECT id FROM calls WHERE prospect_id = ? AND outcome IN (${spoke})
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .get(input.prospectId, ...CALL_CONVERSATION_OUTCOMES) as { id: number } | null;
  const kept = call ? getCallOffer(db, call.id) : null;
  if (kept) return kept.named ?? null;

  const queue = new QueueStore(db);
  const cadences = listCadencesForProspect(db, input.prospectId);
  const playName =
    input.playName ||
    cadences.find((c) => c.status === "active")?.play_name ||
    latestSentPlayForProspect(db, input.prospectId) ||
    queue.unsentQueueRowFor(input.prospectId)?.play_name ||
    queue.callClosedRowFor(input.prospectId)?.play_name;
  if (!playName) return null;
  const cadence = cadences.find((c) => c.play_name === playName);
  const json = cadence
    ? cadence.offer_json
    : (
        queue.unsentQueueRowFor(input.prospectId, playName) ??
        queue.callClosedRowFor(input.prospectId, playName)
      )?.payload_json;
  const stored = parseObject(json)?.["offer"];
  const offer = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : null;
  const text = offer?.["offer"];
  const has = typeof text === "string" && !!text.trim() && typeof offer?.["steps"] === "string";
  return has ? namedOf(offer?.["named"]) : null;
}

interface CallRow {
  prospect_id: number;
  started_at: string;
  outcome: string;
  objection: string | null;
  next_step: string | null;
  offer_key: string | null;
  offer_json: string | null;
}

interface OutcomeRow {
  prospect_id: number;
  outcome: string;
  recorded_at: string;
  named_offer_id: string | null;
  named_offer_version: number | null;
}

export type Notes = Map<string, OfferNoteCount & { last: string }>;

interface Bucket {
  named: NamedOfferRef | null;
  attempts: number;
  conversations: number;
  objections: Notes;
  nextSteps: Notes;
  /** Prospect → the position of their latest paid pilot among all outcomes. */
  pilots: Map<number, number>;
  /** Prospect → when their first contract was recorded. */
  contracts: Map<number, number>;
  losses: Set<number>;
}

const keyOf = (named: NamedOfferRef | null): string =>
  named ? `${named.id}\n${named.version}` : "";

export function addNote(notes: Notes, raw: string | null, at: string): void {
  const text = raw?.trim();
  if (!text) return;
  const key = text.toLowerCase();
  // Calls are read oldest first: the latest wording of a note is the one shown.
  notes.set(key, { text, count: (notes.get(key)?.count ?? 0) + 1, last: at });
}

export function topNotes(notes: Notes, kept = NOTES_KEPT): OfferNoteCount[] {
  return [...notes.values()]
    .toSorted((a, b) => b.count - a.count || b.last.localeCompare(a.last))
    .slice(0, kept)
    .map(({ text, count }) => ({ text, count }));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value * 10) / 10;
}

/**
 * One row per named offer version a logged call or a pilot, contract or loss
 * was made under, then one for those made with no named offer
 * (`GET /api/measure/offers`). `sinceIso` keeps the calls started and the
 * outcomes recorded since then. Whether a pilot is open or a prospect lost,
 * and their first call, are read from the whole history.
 */
export function offerVersionStats(
  db: Database,
  opts: { sinceIso?: string } = {},
): OfferVersionStats[] {
  const calls = db
    .query(
      `SELECT prospect_id, started_at, outcome, objection, next_step, offer_key, offer_json
         FROM calls WHERE outcome IS NOT NULL ORDER BY started_at ASC, id ASC`,
    )
    .all() as CallRow[];
  const outcomes = db
    .query(
      `SELECT prospect_id, outcome, recorded_at, named_offer_id, named_offer_version
         FROM deal_outcomes WHERE outcome IN ('pilot_paid', 'deal_won', 'deal_lost', 'ghosted')
        ORDER BY recorded_at ASC, id ASC`,
    )
    .all() as OutcomeRow[];

  const buckets = new Map<string, Bucket>();
  const bucketOf = (named: NamedOfferRef | null): Bucket => {
    const key = keyOf(named);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        named,
        attempts: 0,
        conversations: 0,
        objections: new Map(),
        nextSteps: new Map(),
        pilots: new Map(),
        contracts: new Map(),
        losses: new Set(),
      };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  /** Offer and prospect → when their first logged call with it started. */
  const firstCall = new Map<string, number>();
  for (const call of calls) {
    const stored = call.offer_key ? parseObject(call.offer_json) : null;
    const named = typeof stored?.["offer"] === "string" ? namedOf(stored["named"]) : null;
    const first = `${keyOf(named)}\n${call.prospect_id}`;
    if (!firstCall.has(first)) firstCall.set(first, Date.parse(call.started_at));
    if (opts.sinceIso && call.started_at < opts.sinceIso) continue;
    const bucket = bucketOf(named);
    bucket.attempts += 1;
    if (isCallConversation(call.outcome as CallOutcome)) bucket.conversations += 1;
    addNote(bucket.objections, call.objection, call.started_at);
    addNote(bucket.nextSteps, call.next_step, call.started_at);
  }

  // Positions in `outcomes` are the order they were recorded in. Per prospect:
  // their last pilot, last loss, and last won deal.
  const lastPilot = new Map<number, number>();
  const lastLoss = new Map<number, number>();
  const lastWon = new Map<number, number>();
  for (const [at, o] of outcomes.entries()) {
    const kind =
      o.outcome === "pilot_paid" ? lastPilot : o.outcome === "deal_won" ? lastWon : lastLoss;
    kind.set(o.prospect_id, at);
  }
  const pilotAt = (p: number): number => lastPilot.get(p) ?? -1;
  const lossAt = (p: number): number => lastLoss.get(p) ?? -1;
  const wonAt = (p: number): number => lastWon.get(p) ?? -1;
  // Only a prospect's latest pilot can be open, and only with no contract or loss since.
  const pilotOpen = (p: number, at: number): boolean =>
    pilotAt(p) === at && at > wonAt(p) && at > lossAt(p);
  // Lost only while no pilot or contract came after their last loss.
  const lost = (p: number): boolean => lossAt(p) > Math.max(pilotAt(p), wonAt(p));

  const since = opts.sinceIso ? toSqliteUtc(opts.sinceIso) : null;
  for (const [at, o] of outcomes.entries()) {
    if (since && o.recorded_at < since) continue;
    const bucket = bucketOf(namedOf({ id: o.named_offer_id, version: o.named_offer_version }));
    if (o.outcome === "pilot_paid") bucket.pilots.set(o.prospect_id, at);
    else if (o.outcome !== "deal_won") bucket.losses.add(o.prospect_id);
    else if (!bucket.contracts.has(o.prospect_id)) {
      bucket.contracts.set(o.prospect_id, Date.parse(sqliteToIso(o.recorded_at)));
    }
  }

  const rows: OfferVersionStats[] = [];
  for (const [key, b] of buckets) {
    const days: number[] = [];
    for (const [prospectId, signed] of b.contracts) {
      const first = firstCall.get(`${key}\n${prospectId}`);
      if (first !== undefined && signed >= first) days.push((signed - first) / DAY_MS);
    }
    const row: OfferVersionStats = {
      named: b.named,
      attempts: b.attempts,
      conversations: b.conversations,
      objections: topNotes(b.objections),
      nextSteps: topNotes(b.nextSteps),
      paidPilots: b.pilots.size,
      openPilots: [...b.pilots].filter(([p, at]) => pilotOpen(p, at)).length,
      contracts: b.contracts.size,
      losses: [...b.losses].filter(lost).length,
      medianDaysToContract: median(days),
    };
    if (row.attempts + row.paidPilots + row.contracts + row.losses > 0) rows.push(row);
  }
  return rows.toSorted((a, b) => {
    if (!a.named || !b.named) return a.named ? -1 : b.named ? 1 : 0;
    return a.named.id.localeCompare(b.named.id) || a.named.version - b.named.version;
  });
}
