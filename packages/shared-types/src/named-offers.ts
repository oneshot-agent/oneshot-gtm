/**
 * Named offers: the reusable offers a founder defines once (`offers` in the
 * workspace config). Each prospect's offer is fitted from one, and each edit
 * to a named offer's body is kept as its next version.
 */
export interface NamedOffer {
  /** Slug-like and unique: what a fitted offer, a call and the results refer to. */
  id: string;
  /** The founder's label. Never read by a prompt, and not part of a version. */
  name: string;
  /** The business problem to test: a hypothesis until the buyer confirms it. */
  problem: string;
  /** One short discovery question that tests the problem. */
  question: string;
  /** The work proposed if the buyer confirms the problem. */
  work: string;
  /** How the buyer checks the work succeeded. */
  verify: string;
  /** Who it is for, in plain words. */
  audience?: string;
}

/** The named offer version a prospect's offer was fitted from. */
export interface NamedOfferRef {
  id: string;
  version: number;
}

/** The fields of a named offer that make up a version (`name` is a label only). */
export const NAMED_OFFER_BODY_FIELDS = [
  "problem",
  "question",
  "work",
  "verify",
  "audience",
] as const;

/** Most named offers and approved terms a workspace holds, and their longest texts. */
export const NAMED_OFFER_LIMITS = {
  offers: 12,
  id: 40,
  name: 80,
  text: 400,
  terms: 12,
  term: 300,
} as const;

/** `a-z`, digits and single hyphens, starting with a letter or digit. */
export const NAMED_OFFER_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isNamedOfferRef(value: unknown): value is NamedOfferRef {
  const v = value as Partial<NamedOfferRef> | null;
  return (
    !!v &&
    typeof v === "object" &&
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.version === "number" &&
    Number.isInteger(v.version) &&
    v.version > 0
  );
}

/**
 * How a price or a commercial term is said: a currency sign, code or word
 * with a number, an amount per month, year, week, day, hour, seat or user, an amount "flat",
 * a percentage off, a discount, a free trial or a free month. A bare count
 * or a year is none of these. Repeats are bounded, so no text makes one slow.
 */
const PRICE_SAID: readonly RegExp[] = [
  /[\p{Sc}\u{1F4B2}]\s?\d/u,
  /\d\s?[km]?\s?[\p{Sc}\u{1F4B2}]/iu,
  /\b(?:usd|eur|gbp|cad|aud|chf|dollars?|euros?|pounds?)\s?\d/i,
  // With its billing unit when one follows, so "100 USD per month" is one price.
  /\b\d[\d,.]{0,12}\s?[km]?\s?(?:usd|eur|gbp|cad|aud|chf|dollars?|euros?|pounds?|bucks)\b(?:\s{0,3}(?:per|a|an|each|every|\/)\s{0,3}(?:month|mo|year|yr|week|wk|day|hour|hr|seat|user)\b)?/i,
  /\b\d[\d,.]{0,12}\s?[km]?\s{0,3}(?:per|a|an|each|every|\/)\s{0,3}(?:month|mo|year|yr|week|wk|day|hour|hr|seat|user)\b/i,
  /\b\d[\d,.]{0,12}\s?[km]?\s{1,3}(?:monthly|yearly|annually|weekly|daily|hourly)\b/i,
  /\b\d[\d,.]{0,12}\s?[km]?\s{1,3}flat\b/i,
  /\b\d[\d,.]{0,12}\s?(?:%|percent)\s{1,3}(?:off|discount)\b/i,
];

/** Commercial terms said without an amount. A named offer may be about these; a spoken line may not offer them. */
const TERMS_SAID =
  /\bdiscount\w{0,6}\b|\bfree\s{1,3}(?:trial|month|year)\b|\b(?:month|year)s?\s{1,3}free\b/i;

/** A text as the price patterns read it: fullwidth digits and signs as plain ones, and no invisible character splitting an amount. */
export function plainPriceText(text: string): string {
  return text.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
}

/** Each stretch of `plain` (a `plainPriceText`) that names a price or a commercial term, as [start, end). */
export function priceSpans(plain: string): Array<[number, number]> {
  return [...PRICE_SAID, TERMS_SAID].flatMap((pattern) =>
    [...plain.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].map(
      (found): [number, number] => [found.index, found.index + found[0].length],
    ),
  );
}

/** True when the text names an amount of money (`PRICE_SAID`) or, unless `amountsOnly`, a discount or free period. */
export function saysPrice(text: string, amountsOnly = false): boolean {
  const plain = plainPriceText(text);
  return (
    PRICE_SAID.some((pattern) => pattern.test(plain)) || (!amountsOnly && TERMS_SAID.test(plain))
  );
}
