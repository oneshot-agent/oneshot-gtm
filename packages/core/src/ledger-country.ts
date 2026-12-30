import type { Database } from "bun:sqlite";
import { countryCode, countryOfLocation, type CountrySource } from "@oneshot-gtm/shared-types";

export interface CountryRead {
  country: string;
  source: CountrySource;
}

/** The queue row (the one with a country, for a prospect alone) and prospect a country is kept for. */
export interface CountryOf {
  queueId?: number | null | undefined;
  prospectId?: number | null | undefined;
}

/** The person's own country or location first, then their company's. Null: unknown. */
export function readCountry(place: {
  country?: unknown;
  location?: unknown;
  companyCountry?: unknown;
  companyLocation?: unknown;
}): CountryRead | null {
  const own = countryCode(place.country) ?? countryOfLocation(place.location);
  if (own) return { country: own, source: "profile" };
  const company = countryCode(place.companyCountry) ?? countryOfLocation(place.companyLocation);
  return company ? { country: company, source: "company" } : null;
}

/** The country a finder's own row states: an explicit field, or the location in research it paid for. */
export function countryOfFoundRow(payload: unknown): CountryRead | null {
  const row = (payload ?? {}) as Record<string, unknown>;
  const research = row["personResearch"] as { location?: unknown } | null | undefined;
  const own =
    countryCode(row["country"]) ??
    countryOfLocation(row["location"]) ??
    countryOfLocation(research?.location);
  if (own) return { country: own, source: "profile" };
  return readCountry({ companyCountry: row["address_country"] });
}

function queueRowOf(db: Database, queueId: number) {
  return db.query("SELECT country, prospect_id FROM target_queue WHERE id = ?").get(queueId) as {
    country: string | null;
    prospect_id: number | null;
  } | null;
}

/**
 * The only writer of a country: onto the queue row and the prospect, whichever exist. A company's
 * country never replaces one from the person's profile, in whatever order the two arrive.
 */
export function saveCountry(db: Database, who: CountryOf, read: CountryRead): void {
  const set = "SET country = ?1, country_source = ?2";
  const keepProfile = "(?2 = 'profile' OR country_source IS NOT 'profile')";
  const save = db.transaction(() => {
    const prospectId =
      who.prospectId ??
      (who.queueId != null ? queueRowOf(db, who.queueId)?.prospect_id : null) ??
      null;
    if (read.source === "company" && prospectId != null) {
      const p = db.query("SELECT country_source FROM prospects WHERE id = ?").get(prospectId) as {
        country_source: string | null;
      } | null;
      if (p?.country_source === "profile") return;
    }
    db.query(
      `UPDATE target_queue ${set} WHERE (id = ?3 OR prospect_id = ?4) AND ${keepProfile}`,
    ).run(read.country, read.source, who.queueId ?? null, prospectId);
    db.query(`UPDATE prospects ${set} WHERE id = ?3 AND ${keepProfile}`).run(
      read.country,
      read.source,
      prospectId,
    );
  });
  // Takes the write lock before reading: a read upgraded while another process writes fails without waiting.
  save.immediate();
}

/** The only reader: the queue row's saved country, and the prospect's when the row has none. */
export function savedCountry(db: Database, who: CountryOf): string | null {
  let prospectId = who.prospectId ?? null;
  if (who.queueId != null) {
    const row = queueRowOf(db, who.queueId);
    if (row?.country) return row.country;
    prospectId ??= row?.prospect_id ?? null;
  }
  if (prospectId == null) return null;
  const prospect = db.query("SELECT country FROM prospects WHERE id = ?").get(prospectId);
  return (prospect as { country: string | null } | null)?.country ?? null;
}
