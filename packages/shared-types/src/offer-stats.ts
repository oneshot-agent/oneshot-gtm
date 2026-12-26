/**
 * Results by offer (`GET /api/measure/offers`): what came of the calls and
 * deals made under each version of a named offer.
 */
import type { NamedOfferRef } from "./named-offers.ts";

/** One confirmed note as the founder wrote it, and how many calls carry it. */
export interface OfferNoteCount {
  text: string;
  count: number;
}

export interface OfferVersionStats {
  /** The named offer version; null for calls and deals made with no named offer. */
  named: NamedOfferRef | null;
  /** Logged calls made with it, whatever their outcome. */
  attempts: number;
  /** Those where the caller spoke with the prospect. */
  conversations: number;
  /** Confirmed objections, most frequent first; five at most. */
  objections: OfferNoteCount[];
  /** Confirmed next steps, most frequent first; five at most. */
  nextSteps: OfferNoteCount[];
  /** Prospects with a paid pilot recorded under it. */
  paidPilots: number;
  /** Of those, the ones with no contract or loss recorded since the pilot. */
  openPilots: number;
  /** Prospects with a won deal recorded under it. */
  contracts: number;
  /** Prospects lost or gone quiet under it. Never one whose pilot is still open. */
  losses: number;
  /** Median days from a prospect's first call with it to their contract; null with none. */
  medianDaysToContract: number | null;
}

/** A row of the Offers panel: the stats with the offer's name as configured now, null once it is gone. */
export interface OfferMeasureRow extends OfferVersionStats {
  name: string | null;
}

export interface OfferMeasureView {
  offers: OfferMeasureRow[];
}
