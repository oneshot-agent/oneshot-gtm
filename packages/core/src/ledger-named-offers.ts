/**
 * Versions of the workspace's named offers (`offers` in config). A version is
 * a snapshot of a named offer's body: the founder edits the config, and the
 * next time the offer is fitted or shown its new body is kept as the next
 * number. Old versions stay readable, so a fitted offer, a call and the
 * results can say which wording they were made with.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  NAMED_OFFER_BODY_FIELDS,
  type NamedOffer,
  type NamedOfferRef,
} from "@oneshot-gtm/shared-types";

/** What a version keeps of a named offer: everything a prompt reads. `name` is a label only. */
export type NamedOfferBody = Pick<NamedOffer, (typeof NAMED_OFFER_BODY_FIELDS)[number]>;

export interface NamedOfferVersion extends NamedOfferRef {
  body: NamedOfferBody;
  createdAt: string;
}

/** The body of a named offer, in a fixed field order, without its id and name. */
export function namedOfferBody(offer: NamedOfferBody): NamedOfferBody {
  return {
    problem: offer.problem,
    question: offer.question,
    work: offer.work,
    verify: offer.verify,
    ...(offer.audience ? { audience: offer.audience } : {}),
  };
}

/** Hash of a named offer's body: the same for the same texts, whatever its name. */
export function namedOfferBodyHash(offer: NamedOfferBody): string {
  return createHash("sha256")
    .update(JSON.stringify(namedOfferBody(offer)))
    .digest("hex")
    .slice(0, 16);
}

/** The stored version of this named offer's current body; null when it was never recorded. Reads only. */
export function namedOfferVersionOf(db: Database, offer: NamedOffer): number | null {
  const row = db
    .query("SELECT version FROM named_offer_versions WHERE offer_id = ? AND body_hash = ?")
    .get(offer.id, namedOfferBodyHash(offer)) as { version: number } | null;
  return row?.version ?? null;
}

/**
 * The version of this named offer's current body, adding the next number when
 * the body is new. A rename alone adds none, and a body put back to an
 * earlier wording reads as that earlier version. One statement checks and
 * inserts under the write lock, so two callers never add the same body twice
 * or the same number to two bodies.
 */
export function ensureNamedOfferVersion(db: Database, offer: NamedOffer): number {
  const hash = namedOfferBodyHash(offer);
  const read = (): number | null => namedOfferVersionOf(db, offer);
  // A second pass only if another body took the number between the read and the write.
  for (let attempt = 0; attempt < 3; attempt++) {
    const known = read();
    if (known !== null) return known;
    db.prepare(
      `INSERT INTO named_offer_versions (offer_id, version, body_json, body_hash, created_at)
       SELECT ?, COALESCE((SELECT MAX(version) FROM named_offer_versions WHERE offer_id = ?), 0) + 1,
              ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM named_offer_versions WHERE offer_id = ? AND body_hash = ?)
       ON CONFLICT DO NOTHING`,
    ).run(
      offer.id,
      offer.id,
      JSON.stringify(namedOfferBody(offer)),
      hash,
      new Date().toISOString(),
      offer.id,
      hash,
    );
  }
  const version = read();
  if (version === null) throw new Error(`named offer ${offer.id}: version not stored`);
  return version;
}

interface VersionRow {
  offer_id: string;
  version: number;
  body_json: string;
  created_at: string;
}

function toVersion(row: VersionRow): NamedOfferVersion | null {
  try {
    const body = JSON.parse(row.body_json) as NamedOfferBody;
    return { id: row.offer_id, version: row.version, body, createdAt: row.created_at };
  } catch {
    return null;
  }
}

/** One stored version of a named offer; null when there is none. */
export function getNamedOfferVersion(db: Database, ref: NamedOfferRef): NamedOfferVersion | null {
  const row = db
    .query(
      "SELECT offer_id, version, body_json, created_at FROM named_offer_versions WHERE offer_id = ? AND version = ?",
    )
    .get(ref.id, ref.version) as VersionRow | null;
  return row ? toVersion(row) : null;
}

/** Every stored version of a named offer, oldest first. */
export function listNamedOfferVersions(db: Database, offerId: string): NamedOfferVersion[] {
  const rows = db
    .query(
      "SELECT offer_id, version, body_json, created_at FROM named_offer_versions WHERE offer_id = ? ORDER BY version",
    )
    .all(offerId) as VersionRow[];
  return rows.flatMap((row) => toVersion(row) ?? []);
}
