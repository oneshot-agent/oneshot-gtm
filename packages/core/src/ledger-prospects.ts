import { Database } from "bun:sqlite";
import { mergeCountry, parseCountryEntry, type CountrySource } from "@oneshot-gtm/shared-types";
import type { PostalAddress } from "./direct-mail.ts";
import { hasPersonSignal, mergePersonDossier, mergeProductDossier } from "./dossier.ts";
import type { ProductResearchDossier } from "./dossier.ts";
import { classifyReply } from "./reply-classify.ts";
import type { SharedPerson } from "./shared-people.ts";
import type { ProspectRecord } from "./types.ts";

/** How many ids one `IN (...)` statement binds: well under SQLite's variable limit. */
const IN_CHUNK = 400;

/** Schema name the shared person registry is attached under on the joined reader (#935). */
const PEOPLE_DB = "people_db";
/** Prefix of a shared person's columns in a joined prospect row, so none shadows a prospect column. */
const PERSON_PREFIX = "person__";
/** Every column of a shared person row: what `SharedPeople.get`'s `SELECT *` returns, as a join's select list. */
const PERSON_COLUMNS = Object.keys({
  id: 0,
  name: 0,
  email: 0,
  phone: 0,
  company: 0,
  linkedin_url: 0,
  source_profile_url: 0,
  title: 0,
} satisfies Record<keyof SharedPerson, 0>) as Array<keyof SharedPerson>;

/**
 * Prospect persistence, dossier updates, ICP verdicts, AND shared-person
 * identity resolution (issue #751 round-1 correction: this used to say
 * identity resolution "belongs to Ledger", but that left the
 * `refreshSharedPeople`/`upsertProspect` transaction bodies inline in
 * `ledger.ts`, which is exactly the SQL-in-the-facade problem #751 exists to
 * remove). Queries here touch only prospects; cross-domain joins still
 * belong to Ledger. The mail-address accessor supplies businessAddress
 * fields; the shared-identity accessor (`ProspectSharedIdentity`, below)
 * supplies the `SharedPeople` operations, both scoped to whichever ledger
 * constructed this store. Ledger creates one store after migration.
 */
export interface ProspectMailAddress {
  get(key: string): PostalAddress | null;
  set(key: string, address: PostalAddress, source?: string): void;
  getMetadata(key: string): Record<string, unknown> | null;
}

/**
 * The `SharedPeople` (shared-people.ts) operations this store needs, scoped
 * to one ledger's `path` by the closures `Ledger`'s constructor passes in.
 * Keeping this as an interface (not an import of `SharedPeople` itself)
 * means `ProspectStore` never needs to know `Ledger`'s `path` field or reach
 * into `SharedPeople`'s constructor; `Ledger` remains the only thing that
 * decides whether shared-person resolution is enabled for a given database
 * (demo homes and arbitrary fixture databases pass `null`).
 */
export interface ProspectSharedIdentity {
  get(id: string): SharedPerson | null;
  getMany?(ids: readonly string[]): Map<string, SharedPerson>;
  resolve(input: Partial<ProspectRecord>, knownId?: string): SharedPerson;
  membership(prospectId: number): string | undefined;
  link(prospectId: number, personId: string): void;
  version(): string;
}

/**
 * The identity columns backfilled from a resolved shared person, used by
 * both `bindSharedPerson` and the `refreshSharedIdentity` sweep below.
 */
const SHARED_IDENTITY_FIELDS: readonly ProspectSharedIdentityField[] = [
  "name",
  "email",
  "phone",
  "company",
  "linkedin_url",
  "title",
];

/**
 * Normalize stored and queried emails the same way as inbound replies so
 * mixed-case addresses match across the ledger.
 */
function canonEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Stable LinkedIn profile key across www/mobile/country hosts, schemes, query
 * strings, trailing slashes and a trailing locale segment (`/in/<slug>/en`,
 * `/pt-br`), which LinkedIn appends to shared profile links.
 */
export function canonicalLinkedInProfileKey(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!/(^|\.)linkedin\.com$/i.test(url.hostname)) return null;
    const match = /^\/in\/([^/]+)(?:\/[a-z]{2}(?:[-_][a-z]{2})?)?\/?$/i.exec(url.pathname);
    if (!match?.[1]) return null;
    return `linkedin.com/in/${decodeURIComponent(match[1]).toLowerCase()}`;
  } catch {
    return null;
  }
}

/**
 * The identity columns `Ledger.refreshSharedPeople`/`bindSharedPerson`
 * backfill from a resolved shared person. Kept as its own union (not
 * imported from `shared-people.ts`) so this module's SQL surface stays
 * self-contained; `Ledger` picks the fields off its own `SharedPerson`
 * value, which is a structural superset.
 */
export type ProspectSharedIdentityField =
  | "name"
  | "email"
  | "phone"
  | "company"
  | "linkedin_url"
  | "title";

export class ProspectStore {
  private sharedIdentity: ProspectSharedIdentity | null = null;
  private peopleVersion = "";
  /** Read-only connection joining prospects to the attached shared person registry (#935). */
  private peopleReader: Database | null = null;

  constructor(
    private readonly db: Database,
    private readonly mailAddress: ProspectMailAddress,
  ) {}

  /**
   * Enable shared-person identity resolution for this store. `Ledger`'s
   * constructor calls this once, right after `ensureSharedPersonColumn`,
   * only for the databases that participate in the shared registry (the
   * live home/named-workspace database, or an explicit `sharedPeoplePath`
   * option); demo homes and arbitrary fixture databases never call this, so
   * `refreshSharedIdentity`/`withSharedIdentity`/`upsertProspectWithIdentity`
   * all degrade to plain prospect CRUD, matching the pre-#751 inline
   * behavior exactly (`if (!this.people) return`).
   */
  attachSharedIdentity(identity: ProspectSharedIdentity): void {
    this.sharedIdentity = identity;
  }

  /**
   * Resolve (or create) the shared person for a prospect row and bind the
   * row to it. Moved here from `Ledger.bindSharedPerson` (issue #751
   * round-1 correction): it only ever called `this.sharedIdentity`
   * (formerly `this.people`) and `setProspectSharedPersonId`, both of which
   * this store already owns, so keeping it in `Ledger` served no purpose
   * beyond leaving a shared-identity method next to the SQL it never
   * touched directly. `membership`/`link` are pre-scoped to this ledger's
   * path by the closure `Ledger`'s constructor passes to
   * `attachSharedIdentity`.
   */
  private bindSharedPerson(row: ProspectRecord): SharedPerson | null {
    if (!this.sharedIdentity) return null;
    const known = row.shared_person_id ?? this.sharedIdentity.membership(row.id);
    const person = this.sharedIdentity.resolve(row, known ?? undefined);
    this.setProspectSharedPersonId(row.id, person.id);
    this.sharedIdentity.link(row.id, person.id);
    return person;
  }

  /**
   * Overlay a prospect row with its resolved shared-person fields. Moved
   * here from `Ledger.withSharedIdentity` alongside `bindSharedPerson`,
   * which it calls: `Ledger.getProspectById` composes this with
   * `attachMailAddress`, same as before the move.
   */
  withSharedIdentity(row: ProspectRecord | null): ProspectRecord | null {
    if (!row || !this.sharedIdentity) return row;
    const person = row.shared_person_id
      ? this.sharedIdentity.get(row.shared_person_id)
      : this.bindSharedPerson(row);
    return ProspectStore.overlaySharedPerson(row, person);
  }

  /**
   * Open the reader `getProspectsByIds` joins prospects to their shared
   * people with (#935): a second, read-only connection to this ledger's
   * file with the shared person registry attached, so a set of rows and
   * their people come back in one statement per chunk of ids. A separate
   * connection on purpose: a database attached to the main connection joins
   * its `BEGIN IMMEDIATE` transactions, which would hold the registry's
   * write lock while `bindSharedPerson` writes to the registry through
   * `SharedPeople`'s own connection, a deadlock. A connection that never
   * writes takes no lock a WAL writer waits on. An anonymous (`:memory:`)
   * ledger has no file a second connection could open, so it keeps the
   * per-row `get`.
   */
  attachSharedPeopleReader(ledgerPath: string, peoplePath: string, busyTimeoutMs: number): void {
    if (ledgerPath === ":memory:") return;
    const reader = new Database(ledgerPath, { readonly: true });
    reader.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
    reader.run(`ATTACH DATABASE ? AS ${PEOPLE_DB}`, [peoplePath]);
    this.peopleReader = reader;
  }

  /** Close the joined reader; `Ledger.close` calls this before the main connection closes. */
  closeSharedPeopleReader(): void {
    this.peopleReader?.close();
    this.peopleReader = null;
  }

  /**
   * `withSharedIdentity(getProspectRow(id))` for a set of ids at once
   * (#935), Map keyed by id, a missing id absent. With the registry
   * attached, the rows and their linked people come from one `LEFT JOIN`
   * statement per chunk of ids and are overlaid in memory, so the inbox's
   * conversation list reads its prospects' identities in one statement per
   * chunk, not one per row; each row's result is what `withSharedIdentity`
   * returns for it. Rows not yet linked to a person are bound one by one, as
   * `withSharedIdentity` does: `upsertProspect` links on write and the
   * construction-time sweep links the rest, so none is expected on the read
   * path.
   */
  getProspectsByIds(ids: readonly number[]): Map<number, ProspectRecord> {
    if (!this.sharedIdentity) return this.getProspectRows(ids);
    const reader = this.peopleReader;
    if (!reader) {
      return new Map(
        [...this.getProspectRows(ids)].map(([id, row]) => [
          id,
          this.withSharedIdentity(row) ?? row,
        ]),
      );
    }
    const map = new Map<number, ProspectRecord>();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const rows = reader
        .query(
          `SELECT p.*, ${PERSON_COLUMNS.map((c) => `sp.${c} AS ${PERSON_PREFIX}${c}`).join(", ")}
             FROM prospects p
             LEFT JOIN ${PEOPLE_DB}.shared_people sp ON sp.id = p.shared_person_id
            WHERE p.id IN (${part.map(() => "?").join(",")})`,
        )
        .all(...part) as Array<Record<string, unknown>>;
      for (const joined of rows) {
        const { row, person } = ProspectStore.splitSharedPerson(joined);
        map.set(
          row.id,
          ProspectStore.overlaySharedPerson(
            row,
            row.shared_person_id ? person : this.bindSharedPerson(row),
          ),
        );
      }
    }
    return map;
  }

  /**
   * A joined row's prospect columns and, when the registry still holds the
   * person it is linked to, that person; `null` otherwise, as `get` returns
   * for an unknown id.
   */
  private static splitSharedPerson(joined: Record<string, unknown>): {
    row: ProspectRecord;
    person: SharedPerson | null;
  } {
    const row: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(joined)) {
      if (!key.startsWith(PERSON_PREFIX)) row[key] = value;
    }
    const person = Object.fromEntries(
      PERSON_COLUMNS.map((c) => [c, joined[PERSON_PREFIX + c] ?? null]),
    ) as unknown as SharedPerson;
    return { row: row as unknown as ProspectRecord, person: person.id ? person : null };
  }

  /** The row with its shared person's fields on top; the row alone when it has none. */
  private static overlaySharedPerson(
    row: ProspectRecord,
    person: SharedPerson | null,
  ): ProspectRecord {
    return person
      ? {
          ...row,
          ...person,
          id: row.id,
          shared_person_id: person.id,
          source_profile_url: row.source_profile_url,
        }
      : row;
  }

  /**
   * Link legacy workspace IDs without renumbering any queue, cadence or
   * reply history. Moved here from `Ledger.refreshSharedPeople` (issue #751
   * round-1 correction: the finding was that this transaction body still
   * lived inline in `ledger.ts`). `Ledger.refreshSharedPeople` is now a
   * one-line delegate; behavior, including the version-gate short-circuit
   * and the `.immediate()` transaction boundary, is unchanged.
   */
  refreshSharedIdentity(): void {
    if (!this.sharedIdentity) return;
    const identity = this.sharedIdentity;
    if (this.peopleVersion === identity.version()) return;
    // Project only identity columns: avoids loading multi-KB dossier_json /
    // angle_json blobs for every prospect during a shared-identity sync.
    const rows = this.db
      .query(
        `SELECT id, shared_person_id, name, email, phone, company, linkedin_url, source_profile_url, title
           FROM prospects
          ORDER BY id ASC`,
      )
      .all() as Array<
      Pick<
        ProspectRecord,
        | "id"
        | "shared_person_id"
        | "name"
        | "email"
        | "phone"
        | "company"
        | "linkedin_url"
        | "source_profile_url"
        | "title"
      >
    >;
    const existingIds = rows
      .map((r) => r.shared_person_id)
      .filter((id): id is string => Boolean(id));
    const peopleById = identity.getMany ? identity.getMany(existingIds) : null;
    const lookup = (id: string): SharedPerson | null =>
      peopleById ? (peopleById.get(id) ?? null) : identity.get(id);

    // Check whether anything actually needs binding or updating before taking
    // a BEGIN IMMEDIATE write lock on ledger.sqlite.
    let needsWrite = false;
    for (const row of rows) {
      if (!row.shared_person_id) {
        needsWrite = true;
        break;
      }
      const person = lookup(row.shared_person_id);
      if (!person) throw Error(`Missing shared person for prospect ${row.id}`);
      for (const field of SHARED_IDENTITY_FIELDS) {
        if (row[field] !== person[field]) {
          needsWrite = true;
          break;
        }
      }
      if (needsWrite) break;
    }

    if (needsWrite) {
      this.db
        .transaction(() => {
          for (const row of rows) {
            const person = row.shared_person_id
              ? lookup(row.shared_person_id)
              : this.bindSharedPerson(row as ProspectRecord);
            if (!person) throw Error(`Missing shared person for prospect ${row.id}`);
            for (const field of SHARED_IDENTITY_FIELDS) {
              if (row[field] === person[field]) continue;
              // Legacy aliases can have separate historical IDs in one workspace.
              // Keep their unique email keys; both still resolve to the same shared identity.
              if (
                field === "email" &&
                person.email &&
                this.hasOtherProspectWithEmail(person.email, row.id)
              )
                continue;
              this.setSharedIdentityField(row.id, field, person[field]);
            }
          }
        })
        .immediate();
    }
    this.peopleVersion = identity.version();
  }

  /**
   * Upsert with shared-identity resolution: the transaction body moved here
   * from `Ledger.upsertProspectInTransaction` (issue #751 round-1
   * correction). `Ledger.upsertProspect` is now a one-line delegate that
   * wraps this in the same `.immediate()` transaction boundary; every
   * lookup/write below was already a `ProspectStore` method (or, for
   * `bindSharedPerson`, now is one — see above), so nothing here reaches
   * back into `Ledger`.
   */
  upsertProspectWithIdentity(input: Partial<ProspectRecord> & { email?: string | null }): number {
    return this.db
      .transaction(() => this.upsertProspectWithIdentityInTransaction(input))
      .immediate();
  }

  private upsertProspectWithIdentityInTransaction(
    input: Partial<ProspectRecord> & { email?: string | null },
  ): number {
    // Store the canonical (lowercased) email so reply matching, which
    // normalizes the inbound from-address the same way, always lands.
    const person = this.sharedIdentity?.resolve(input, input.shared_person_id ?? undefined);
    if (person) {
      const membership = this.findExistingForUpsert(person.id, null);
      if (membership) {
        this.seedBusinessAddress(membership.id, input.businessAddress, input.businessAddressSource);
        this.seedDossier(membership.id, input.dossier_json);
        this.seedCountry(membership.id, input.country, input.country_source);
        return membership.id;
      }
      const { id, ...identity } = person;
      input = {
        ...input,
        ...identity,
        shared_person_id: id,
        source_profile_url: input.source_profile_url ?? identity.source_profile_url,
      };
    }
    const existing = this.findExistingForUpsert(null, input.email);
    if (existing) {
      if (person) this.bindSharedPerson({ ...input, id: existing.id } as ProspectRecord);
      this.seedBusinessAddress(existing.id, input.businessAddress, input.businessAddressSource);
      this.seedDossier(existing.id, input.dossier_json);
      this.seedCountry(existing.id, input.country, input.country_source);
      return existing.id;
    }
    const id = this.insertProspect(input);
    if (person) this.bindSharedPerson({ ...input, id } as ProspectRecord);
    this.seedBusinessAddress(id, input.businessAddress, input.businessAddressSource);
    return id;
  }

  findProspectByEmail(email: string): { id: number } | null {
    return (
      (this.db.query("SELECT id FROM prospects WHERE email = ?").get(canonEmail(email)) as {
        id: number;
      }) ?? null
    );
  }

  /**
   * `Ledger.findProspectByEmail`'s shared-person fallback. The same SQL
   * shape as `findExistingForUpsert`'s shared_person_id branch, kept as its
   * own method since it's keyed by a resolved shared-person id, not an email.
   */
  findProspectBySharedPersonId(personId: string): { id: number } | null {
    return (
      (this.db
        .query("SELECT id FROM prospects WHERE shared_person_id=? ORDER BY id LIMIT 1")
        .get(personId) as { id: number }) ?? null
    );
  }

  /** The rows bound to the same shared person as this one (itself included); none when it has none. */
  samePersonIds(id: number): number[] {
    return (
      this.db
        .query(
          `SELECT o.id FROM prospects p JOIN prospects o ON o.shared_person_id = p.shared_person_id
            WHERE p.id = ?`,
        )
        .all(id) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  /** Full prospect record by any verified email alias of the shared person. */
  getProspectByEmail(email: string): ProspectRecord | null {
    return (
      (this.db
        .query("SELECT * FROM prospects WHERE email = ?")
        .get(canonEmail(email)) as ProspectRecord) ?? null
    );
  }

  /**
   * The LinkedIn-URL half of `Ledger.resolveProspectForLinkedInReply`'s
   * matching: prospect ids whose `linkedin_url`/`source_profile_url` resolve
   * to the same canonical LinkedIn profile key. The email half needs
   * `Ledger`'s shared-identity-aware `findProspectByEmail`, so the caller
   * (`Ledger.resolveProspectForLinkedInReply`) combines this with its own
   * email lookup rather than this store re-deriving it.
   */
  resolveProspectForLinkedInReply(
    input: { email?: string; linkedinUrl?: string },
    emailId: number | null,
  ): { status: "matched"; prospectId: number } | { status: "unmatched" } | { status: "conflict" } {
    let linkedinIds: number[] = [];
    if (input.linkedinUrl) {
      const key = canonicalLinkedInProfileKey(input.linkedinUrl);
      if (key) {
        const rows = this.db
          .query(
            `SELECT id, linkedin_url, source_profile_url FROM prospects
             WHERE linkedin_url LIKE '%linkedin.com/in/%'
                OR source_profile_url LIKE '%linkedin.com/in/%'`,
          )
          .all() as Array<{
          id: number;
          linkedin_url: string | null;
          source_profile_url: string | null;
        }>;
        linkedinIds = rows
          .filter(
            (row) =>
              (row.linkedin_url && canonicalLinkedInProfileKey(row.linkedin_url) === key) ||
              (row.source_profile_url &&
                canonicalLinkedInProfileKey(row.source_profile_url) === key),
          )
          .map((row) => row.id);
      }
    }
    const uniqueLinkedIn = [...new Set(linkedinIds)];
    if (uniqueLinkedIn.length > 1) return { status: "conflict" };
    const linkedinId = uniqueLinkedIn[0] ?? null;
    if (emailId && linkedinId && emailId !== linkedinId) return { status: "conflict" };
    const prospectId = emailId ?? linkedinId;
    return prospectId ? { status: "matched", prospectId } : { status: "unmatched" };
  }

  /**
   * Raw prospect row by id (PK seek): no mail address, no shared-identity
   * resolution. `Ledger.getProspectById` wraps this with `withSharedIdentity`
   * (this store's own method, since #751 round-1) then `attachMailAddress`.
   */
  getProspectRow(id: number): ProspectRecord | null {
    return this.db.query("SELECT * FROM prospects WHERE id = ?").get(id) as ProspectRecord | null;
  }

  /**
   * Raw prospect rows for a set of ids at once (#935): one `IN (...)` read
   * per chunk of ids, Map keyed by id, no mail address and no
   * shared-identity resolution (`getProspectsByIds` adds the latter, as
   * `getProspectById` does for one row). A missing id has no entry.
   */
  getProspectRows(ids: readonly number[]): Map<number, ProspectRecord> {
    const map = new Map<number, ProspectRecord>();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const rows = this.db
        .query(`SELECT * FROM prospects WHERE id IN (${part.map(() => "?").join(",")})`)
        .all(...part) as ProspectRecord[];
      for (const r of rows) map.set(r.id, r);
    }
    return map;
  }

  /**
   * Every prospect row, unfiltered: `refreshSharedIdentity`'s backfill
   * sweep needs to walk the whole table once per shared-people version bump.
   * Read OUTSIDE any transaction, matching the original inline call: the
   * sweep itself (each row's resolve + write) is what needs the write lock,
   * not this initial snapshot.
   */
  listAllProspects(): ProspectRecord[] {
    return this.db.query("SELECT * FROM prospects").all() as ProspectRecord[];
  }

  /**
   * ICP-pass prospects, optionally only those who engaged: a human reply that
   * is not an opt-out, or an accepted LinkedIn invite. A LinkedIn reply is
   * recorded before its intent label lands, so an unlabelled one with text is
   * read by the same rule the inbox uses and an opt-out never qualifies; one
   * without text (imported history) still counts.
   */
  listAudienceBuyers(engagedOnly = false): ProspectRecord[] {
    const unlabelled = engagedOnly
      ? (this.db
          .query(`
      SELECT e.prospect_id AS id, e.body FROM channel_events e
      JOIN prospects p ON p.id = e.prospect_id
      WHERE p.icp_verdict = 'pass' AND e.event_type = 'reply'
        AND e.intent IS NULL AND e.body IS NOT NULL
    `)
          .all() as Array<{ id: number; body: string }>)
      : [];
    const replied = [
      ...new Set(
        unlabelled
          .filter((r) => classifyReply({ body: r.body }) !== "unsubscribe")
          .map((r) => r.id),
      ),
    ];
    return this.db
      .query(`
      SELECT p.* FROM prospects p
      WHERE p.icp_verdict = 'pass'
        AND (? = 0
          OR EXISTS (SELECT 1 FROM inbox_replies r WHERE r.prospect_id = p.id
                       AND COALESCE(r.kind, 'human') = 'human'
                       AND COALESCE(r.intent, '') != 'unsubscribe')
          OR EXISTS (SELECT 1 FROM channel_events e
                     WHERE e.prospect_id = p.id AND e.event_type = 'reply'
                       AND (e.intent != 'unsubscribe' OR (e.intent IS NULL AND e.body IS NULL)))
          OR p.id IN (SELECT value FROM json_each(?))
          OR EXISTS (SELECT 1 FROM sequence_events e
                     WHERE e.prospect_id = p.id AND e.channel = 'linkedin'
                       AND json_extract(CASE WHEN json_valid(e.metadata_json)
                         THEN e.metadata_json ELSE '{}' END, '$.acceptedAt') IS NOT NULL))
      ORDER BY p.id
    `)
      .all(engagedOnly ? 1 : 0, JSON.stringify(replied)) as ProspectRecord[];
  }

  /**
   * True when some OTHER prospect already holds `email`. The guard
   * `refreshSharedIdentity` checks before backfilling a shared person's
   * email onto a row, so two legacy aliases with distinct historical IDs
   * that happen to resolve to the same shared person never collide on
   * `prospects.email`'s implicit uniqueness.
   */
  hasOtherProspectWithEmail(email: string, excludingId: number): boolean {
    return (
      this.db.query("SELECT id FROM prospects WHERE email=? AND id<>?").get(email, excludingId) !=
      null
    );
  }

  /**
   * Backfill one shared-identity column onto a prospect row.
   * `refreshSharedIdentity` calls this per changed field, inside its own
   * `db.transaction(...).immediate()`. This method issues a single bound
   * UPDATE and does not open its own transaction, so the caller's lock
   * boundary is unaffected.
   */
  setSharedIdentityField(
    id: number,
    field: ProspectSharedIdentityField,
    value: string | null,
  ): void {
    this.db.query(`UPDATE prospects SET ${field}=? WHERE id=?`).run(value, id);
  }

  /**
   * Idempotently backfill the `shared_person_id` column and its lookup index
   * onto the `prospects` table. `Ledger`'s constructor calls this once, the
   * first time it enables shared-people resolution for a database (a fresh
   * `sharedPeoplePath` option, or the live home/named-workspace database),
   * before its first `refreshSharedIdentity()` sweep: mirroring the original
   * inline `PRAGMA table_info`/`ALTER TABLE`/`CREATE INDEX` sequence exactly,
   * just moved here since all three statements touch `prospects` alone.
   */
  ensureSharedPersonColumn(): void {
    const columns = this.db.query("PRAGMA table_info(prospects)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "shared_person_id")) {
      try {
        this.db.exec("ALTER TABLE prospects ADD COLUMN shared_person_id TEXT");
      } catch (error) {
        if (!/duplicate column/i.test(String(error))) throw error;
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_prospects_person ON prospects(shared_person_id)");
  }

  /**
   * Link a prospect row to its resolved shared person. The `IS NOT ?` guard
   * makes the write a no-op when the row already points at this person:
   * `bindSharedPerson` (this store's own method, since #751 round-1) relies
   * on that to avoid a WAL write (and a `peopleVersion` bump) for rows that
   * are already correct.
   */
  setProspectSharedPersonId(id: number, personId: string): void {
    this.db
      .query("UPDATE prospects SET shared_person_id=? WHERE id=? AND shared_person_id IS NOT ?")
      .run(personId, id, personId);
  }

  /**
   * `getProspectRow` + `attachMailAddress`, no shared-identity resolution.
   * `Ledger.getProspectById` doesn't call this. It needs `withSharedIdentity`
   * in between the two steps, but the pair is useful together for
   * exercising `ProspectStore` standalone (no `Ledger`), same reason
   * `upsertProspect` exists on this store.
   */
  getProspectById(id: number): ProspectRecord | null {
    return this.attachMailAddress(this.getProspectRow(id), id);
  }

  /** Merge the stored business mail address (if any) onto a prospect record. */
  attachMailAddress(prospect: ProspectRecord | null, id: number): ProspectRecord | null {
    return this.withMailAddress(prospect, id);
  }

  private withMailAddress(prospect: ProspectRecord | null, id: number): ProspectRecord | null {
    const address = prospect && this.mailAddress.get(`prospect:${id}`);
    return prospect
      ? {
          ...prospect,
          ...(address
            ? {
                businessAddress: address,
                businessAddressSource: String(
                  this.mailAddress.getMetadata(`prospect:${id}`)?.source ?? "saved address",
                ),
              }
            : {}),
        }
      : null;
  }

  /**
   * Lookup an existing prospect by shared_person_id or email, for the
   * shared-identity resolution in `upsertProspectWithIdentity` (this
   * store's own method, since #751 round-1). Returns the row id only: the
   * caller handles the business-address seeding and shared-person binding
   * around it.
   */
  findExistingForUpsert(
    sharedPersonId: string | null | undefined,
    email: string | null | undefined,
  ): { id: number } | null {
    if (sharedPersonId) {
      const membership = this.db
        .query("SELECT id FROM prospects WHERE shared_person_id=? ORDER BY id LIMIT 1")
        .get(sharedPersonId) as { id: number } | null;
      if (membership) return membership;
    }
    if (email) {
      const canon = canonEmail(email);
      const existing = this.db.query("SELECT id FROM prospects WHERE email = ?").get(canon) as
        | { id: number }
        | undefined;
      if (existing) return existing;
    }
    return null;
  }

  /**
   * Plain INSERT of a new prospect row: no shared-identity resolution, no
   * existing-row lookup (the caller, `Ledger.upsertProspectInTransaction`,
   * already checked via `findExistingForUpsert`). Business-address seeding
   * also stays with the caller, which needs the freshly-inserted id first.
   */
  insertProspect(input: Partial<ProspectRecord> & { email?: string | null }): number {
    const email = input.email ? canonEmail(input.email) : null;
    const country = parseCountryEntry(input.country);
    const countrySource =
      country && (input.country_source === "profile" || input.country_source === "company")
        ? input.country_source
        : country
          ? "profile"
          : null;
    const stmt = this.db.prepare(`
      INSERT INTO prospects(name, email, phone, company, linkedin_url, dossier_json, source,
                            source_profile_url, title, country, country_source)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      input.name ?? null,
      email,
      (input as { phone?: string | null }).phone ?? null,
      input.company ?? null,
      input.linkedin_url ?? null,
      input.dossier_json ?? null,
      input.source ?? null,
      input.source_profile_url ?? null,
      input.title ?? null,
      country,
      countrySource,
    );
    return Number(result.lastInsertRowid);
  }

  /**
   * Plain upsert with no shared-identity resolution. The composition of
   * `findExistingForUpsert` + `insertProspect` + `seedBusinessAddress` that
   * `Ledger.upsertProspectInTransaction` performs around the shared-person
   * merge. Exposed on the store itself (not just as private plumbing) so
   * `ProspectStore` remains exercisable standalone, without constructing a
   * `Ledger`: same precedent as `ledger-receipts.ts`'s "pure function of a
   * raw Database handle" tests. `Ledger.upsertProspect` does NOT call this;
   * it has its own transaction wrapping the shared-identity resolution.
   */
  upsertProspect(input: Partial<ProspectRecord> & { email?: string | null }): number {
    return this.db
      .transaction(() => {
        const existing = this.findExistingForUpsert(input.shared_person_id, input.email);
        if (existing) {
          this.seedBusinessAddress(existing.id, input.businessAddress, input.businessAddressSource);
          this.seedDossier(existing.id, input.dossier_json);
          this.seedCountry(existing.id, input.country, input.country_source);
          return existing.id;
        }
        const id = this.insertProspect(input);
        this.seedBusinessAddress(id, input.businessAddress, input.businessAddressSource);
        return id;
      })
      .immediate();
  }

  seedCountry(
    id: number,
    country: string | null | undefined,
    source: CountrySource | null | undefined,
  ): void {
    const code = parseCountryEntry(country);
    if (!code) return;
    const resolvedSource: CountrySource =
      source === "profile" || source === "company" ? source : "profile";
    this.setProspectCountry(id, code, resolvedSource);
  }

  setProspectCountry(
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
        .query("SELECT country, country_source FROM prospects WHERE id = ?")
        .get(id) as { country: string | null; country_source: CountrySource | null } | null;
      if (!row) return false;
      const next = mergeCountry(
        { country: row.country, source: row.country_source },
        { country: code, source: resolvedSource },
        opts,
      );
      if (next.country === row.country && next.source === row.country_source) return false;
      this.db
        .prepare("UPDATE prospects SET country = ?, country_source = ? WHERE id = ?")
        .run(next.country, next.source, id);
      return true;
    };
    return this.db.inTransaction ? apply() : this.db.transaction(apply).immediate();
  }

  /**
   * Store research on a prospect that has none: a person linked before their
   * first email (a first call) gets the dossier that email's send carries.
   * A stored dossier is never replaced.
   */
  seedDossier(id: number, dossier: string | null | undefined): void {
    if (!dossier?.trim()) return;
    this.db
      .prepare(
        // Blank as `String.trim` reads it: SQLite's own trim strips spaces only.
        "UPDATE prospects SET dossier_json = ? WHERE id = ? AND trim(COALESCE(dossier_json, ''), char(32, 9, 10, 11, 12, 13)) = ''",
      )
      .run(dossier, id);
  }

  /** Seed a prospect's business mail address if it isn't set yet: best-effort helper for upsertProspect callers. */
  seedBusinessAddress(
    id: number,
    address: PostalAddress | null | undefined,
    source: string | undefined,
  ): void {
    if (!address) return;
    if (this.mailAddress.get(`prospect:${id}`)) return;
    this.mailAddress.set(`prospect:${id}`, address, source ?? "prospect input");
  }

  /**
   * Backfill identity columns that are NULL on an existing prospect. The only
   * such path (`upsertProspect` never writes twice). COALESCE on purpose: a
   * backfill must never clobber a URL a finder already resolved, and
   * `undefined`/`null` leaves the column untouched. True when a column changed.
   */
  updateProspectIdentity(
    id: number,
    patch: {
      linkedin_url?: string | null;
      phone?: string | null;
      company?: string | null;
      source_profile_url?: string | null;
      title?: string | null;
    },
  ): boolean {
    const cols = ["linkedin_url", "phone", "company", "source_profile_url", "title"] as const;
    const set: string[] = [];
    const blank: string[] = [];
    const args: Array<string | number> = [];
    for (const col of cols) {
      const value = patch[col];
      if (typeof value !== "string" || value.trim() === "") continue;
      // NULLIF, not a bare COALESCE: the WHERE guard below counts '' as empty
      // (listProspectsMissingLinkedIn selects those rows), so COALESCE alone
      // would match the row, report a change, and leave the '' in place.
      set.push(`${col} = COALESCE(NULLIF(${col}, ''), ?)`);
      // Guard in the WHERE so the statement only matches when at least one
      // target column is actually empty. Without this `changes` would report 1
      // for a pure no-op (it counts matched rows, not modified columns) and
      // every caller would over-report how much it backfilled.
      blank.push(`(${col} IS NULL OR ${col} = '')`);
      args.push(value.trim());
    }
    if (set.length === 0) return false;
    args.push(id);
    const result = this.db
      .prepare(`UPDATE prospects SET ${set.join(", ")} WHERE id = ? AND (${blank.join(" OR ")})`)
      .run(...(args as never[]));
    return Number(result.changes) > 0;
  }

  /**
   * Correct a prospect's current role from research. `updateProspectIdentity`
   * is write-once by design (COALESCE), which is right for identity fields
   * captured at finder time but wrong for a title the LinkedIn history says
   * has changed since. Plain overwrite of the given keys only; the finder's
   * originals live inside the dossier person record, not in new columns.
   */
  setProspectCurrentRole(id: number, patch: { title?: string; company?: string }): boolean {
    const set: string[] = [];
    const args: Array<string | number> = [];
    for (const col of ["title", "company"] as const) {
      const value = patch[col];
      if (typeof value !== "string" || value.trim() === "") continue;
      set.push(`${col} = ?`);
      args.push(value.trim());
    }
    if (set.length === 0) return false;
    args.push(id);
    const result = this.db
      .prepare(`UPDATE prospects SET ${set.join(", ")} WHERE id = ?`)
      .run(...(args as never[]));
    return Number(result.changes) > 0;
  }

  /**
   * Record the person-level ICP verdict for a prospect. Overwrites. A
   * re-audit with better data (a real title instead of a stale event bio)
   * must be able to flip an earlier call in either direction.
   *
   * `unclear` is a real, persisted verdict: qualifyPerson is 4-state, and
   * writing its ambiguity as NULL made "we looked and couldn't tell"
   * indistinguishable from "never judged". It is PROVISIONAL, not settled:
   * _qualify.ts escalates `unclear` rather than dropping a candidate, so a
   * re-audit re-judges those rows (picking up role text that arrived since)
   * and skips only pass/reject. Suppression is unaffected. The cadence gate
   * tests `=== "reject"`, so `unclear` fails open exactly as NULL did.
   * `transient` is never persisted; it stays a retry signal.
   */
  setProspectIcpVerdict(
    id: number,
    verdict: "pass" | "reject" | "unclear",
    reason?: string | null,
  ): void {
    this.db
      .prepare("UPDATE prospects SET icp_verdict = ?, icp_verdict_reason = ? WHERE id = ?")
      .run(verdict, reason ?? null, id);
  }

  /**
   * Persist a research dossier onto an existing prospect.
   *
   * Deliberately NOT part of updateProspectIdentity: that method's column
   * allowlist is write-once (COALESCE(NULLIF(col,''), ?)), which is right for
   * identity fields but wrong here: re-researching a person must be able to
   * refresh a stale dossier. Plain overwrite; callers decide whether to skip
   * rows that already have one. Pass null to clear.
   */
  setProspectDossier(id: number, dossier: string | null): void {
    this.db.prepare("UPDATE prospects SET dossier_json = ? WHERE id = ?").run(dossier, id);
  }

  /**
   * Persist a synthesized per-prospect angle (issue #355) onto an existing
   * prospect. Plain UPDATE, mirroring `setProspectDossier`: NOT
   * `upsertProspect`, which skips existing rows and would silently no-op
   * every backfill call. Pass null to clear both columns together, so
   * `angle_synthesized_at` can never point at a row with no `angle_json`.
   */
  setProspectAngle(
    id: number,
    angle: string | null,
    opts: { approvedAt?: string | null } = {},
  ): void {
    const synthesizedAt = angle == null ? null : new Date().toISOString();
    if (opts.approvedAt !== undefined) {
      this.db
        .prepare(
          "UPDATE prospects SET angle_json = ?, angle_synthesized_at = ?, angle_approved_at = ? WHERE id = ?",
        )
        .run(angle, synthesizedAt, angle == null ? null : opts.approvedAt, id);
      return;
    }
    this.db
      .prepare("UPDATE prospects SET angle_json = ?, angle_synthesized_at = ? WHERE id = ?")
      .run(angle, synthesizedAt, id);
  }

  /** A revision of the angle was proposed for review (#813); the debounce reads this like a synthesis. */
  setProspectAngleProposedAt(id: number, at: string | null): void {
    this.db.prepare("UPDATE prospects SET angle_proposed_at = ? WHERE id = ?").run(at, id);
  }

  /**
   * Write ONE half of a prospect's dossier without clobbering the other.
   *
   * `research-prospects` owns the `person` half and `research-products` owns
   * `product`, and each was doing read → merge → write with the read outside
   * any transaction. Two writers, one column, a wide window between them: the
   * later write silently reverts the earlier one.
   *
   * The race is easy to hit: the workspace server researches a prospect
   * while a script holds a merge in flight, and the curated person half
   * vanishes under an API one, with the reads seconds apart.
   *
   * `.immediate()` takes the write lock (`BEGIN IMMEDIATE`, a RESERVED lock)
   * BEFORE the re-read runs, not on the first write inside the transaction:
   * the default `db.transaction(...)()` call opens a DEFERRED transaction,
   * which only escalates to a write lock at the first write statement, so a
   * second writer's SELECT can still land in the gap between this
   * transaction's own SELECT and its UPDATE. `.immediate()` closes that gap:
   * once this call's SELECT runs, it already holds the write lock, so no
   * other connection's transaction can interleave a write until this one
   * commits. Same pattern as `ledger-queue.ts`'s `dequeueApproved` and
   * `ledger.ts`'s `reserveSpendIfUnderCeiling` (see `daily-spend.test.ts`'s
   * "cross-connection atomicity" tests): proven the same way in
   * `ledger-prospects.test.ts`'s "two independent connections racing"
   * cases below, which open a SECOND real connection to the same on-disk
   * file rather than just calling the method twice on one connection.
   */
  mergeProspectDossierHalf(
    id: number,
    half: "person" | "product",
    value: unknown,
    slice?: number,
  ): void {
    this.db
      .transaction(() => {
        const row = this.db.query("SELECT dossier_json FROM prospects WHERE id = ?").get(id) as
          | { dossier_json: string | null }
          | undefined;
        if (!row) return;
        const merged =
          half === "person"
            ? mergePersonDossier(row.dossier_json, value)
            : mergeProductDossier(row.dossier_json, value as ProductResearchDossier);
        const bounded = slice != null && merged.length > slice ? merged.slice(0, slice) : merged;
        this.db.prepare("UPDATE prospects SET dossier_json = ? WHERE id = ?").run(bounded, id);
      })
      .immediate();
  }

  /**
   * Prospects that could take a LinkedIn URL but don't have one. Rows already
   * holding a GitHub/X URL in `linkedin_url` are skipped (updateProspectIdentity
   * won't overwrite them); a name is required. The lookup searches by name.
   */
  listProspectsMissingLinkedIn(opts: { limit?: number; play?: string } = {}): Array<{
    id: number;
    name: string | null;
    company: string | null;
    email: string | null;
    source: string | null;
    source_profile_url: string | null;
  }> {
    const where = ["(linkedin_url IS NULL OR linkedin_url = '')", "name IS NOT NULL", "name != ''"];
    const args: Array<string | number> = [];
    if (opts.play) {
      where.push("source = ?");
      args.push(opts.play);
    }
    args.push(opts.limit ?? 500);
    return this.db
      .query(
        `SELECT id, name, company, email, source, source_profile_url
           FROM prospects
          WHERE ${where.join(" AND ")}
          ORDER BY id DESC
          LIMIT ?`,
      )
      .all(...(args as never[])) as Array<{
      id: number;
      name: string | null;
      company: string | null;
      email: string | null;
      source: string | null;
      source_profile_url: string | null;
    }>;
  }

  /**
   * Prospects worth buying a research dossier for, by scope:
   *
   * - `active`. A cadence is still running, so a dossier changes what gets sent
   * - `replied`. A live conversation, where reply drafting reads the dossier
   * - `unjudged`: no ICP verdict AND a profile URL to research, so the gate can judge
   * - `all`. Every prospect
   *
   * Scopes union. Rows that already hold a dossier are excluded unless
   * `includeResearched`, so an interrupted run resumes instead of re-buying.
   * A row needs a social URL or an email: deepResearchPerson has nothing to
   * chase otherwise.
   */
  listProspectsForResearch(
    opts: {
      scopes?: ReadonlyArray<"active" | "replied" | "unjudged" | "all">;
      includeResearched?: boolean;
      limit?: number;
    } = {},
  ): Array<{
    id: number;
    name: string | null;
    company: string | null;
    email: string | null;
    source: string | null;
    source_profile_url: string | null;
    linkedin_url: string | null;
    dossier_json: string | null;
  }> {
    const scopes = opts.scopes?.length ? opts.scopes : (["active", "replied", "unjudged"] as const);
    const any: string[] = [];
    if (scopes.includes("all")) {
      any.push("1 = 1");
    } else {
      if (scopes.includes("active")) {
        any.push(
          "EXISTS(SELECT 1 FROM cadence_state cs WHERE cs.prospect_id = p.id AND cs.status = 'active')",
        );
      }
      if (scopes.includes("replied")) {
        any.push("EXISTS(SELECT 1 FROM inbox_replies ir WHERE ir.prospect_id = p.id)");
      }
      if (scopes.includes("unjudged")) {
        any.push(
          "(p.icp_verdict IS NULL AND COALESCE(NULLIF(TRIM(p.source_profile_url), ''), NULLIF(TRIM(p.linkedin_url), '')) IS NOT NULL)",
        );
      }
    }
    if (any.length === 0) return [];

    const where = [`(${any.join(" OR ")})`];
    // Something for deepResearchPerson to key on.
    where.push(
      "(COALESCE(NULLIF(TRIM(p.source_profile_url), ''), NULLIF(TRIM(p.linkedin_url), '')) IS NOT NULL OR (p.email IS NOT NULL AND TRIM(p.email) != ''))",
    );

    const rows = this.db
      .query(
        `SELECT p.id, p.name, p.company, p.email, p.source, p.source_profile_url, p.linkedin_url,
                p.dossier_json
           FROM prospects p
          WHERE ${where.join(" AND ")}
          ORDER BY p.id DESC`,
      )
      .all() as Array<{
      id: number;
      name: string | null;
      company: string | null;
      email: string | null;
      source: string | null;
      source_profile_url: string | null;
      linkedin_url: string | null;
      dossier_json: string | null;
    }>;

    // The "already researched" filter runs here, not in SQL. It used to be
    // `dossier_json IS NULL OR TRIM(...) = ''`, which silently emptied the
    // backlog the moment `research-products` began writing a
    // `{person, product}` wrapper onto every row: a row holding a product half
    // and a null person half looked researched to that test and became
    // permanently unreachable. `hasPersonSignal` asks the question the
    // caller actually means (is there PERSON research here) and matches the
    // gate every other consumer of this column already uses.
    //
    // `limit` is applied AFTER the filter so it keeps meaning "return N rows to
    // research", not "consider N rows". The prospects table is small enough
    // that scanning it whole costs nothing.
    const eligible = opts.includeResearched
      ? rows
      : rows.filter((row) => !hasPersonSignal(row.dossier_json));
    const limit = opts.limit ?? 100_000;
    return eligible.length > limit ? eligible.slice(0, limit) : eligible;
  }

  /**
   * Prospects worth synthesizing a per-prospect angle for (issue #355), by
   * scope. Mirrors `listProspectsForResearch`'s scope semantics exactly:
   *
   * - `active`. A cadence is still running, so a sharper angle changes what
   *                gets sent once drafting reads it (#356)
   * - `replied`. A live conversation; the reply history is itself an input
   *                to the synthesis (corrections, "not what I meant", etc.)
   * - `unjudged`: no ICP verdict yet, so the angle's `relationship` /
   *                `valueMode` read can inform the gate
   * - `all`. Every prospect
   *
   * Scopes union, not intersect. Unlike `listProspectsForResearch`, this does
   * NOT require a social URL or email: reply history alone is enough input
   * for a synthesis, and gatherAngleEvidence degrades gracefully when GitHub
   * lookups have nothing to chase. Rows that already hold an angle are
   * excluded unless `includeSynthesized`, so an interrupted backfill resumes
   * instead of re-synthesizing (and re-billing) rows already done.
   */
  listProspectsForAngle(
    opts: {
      scopes?: ReadonlyArray<"active" | "replied" | "unjudged" | "all">;
      includeSynthesized?: boolean;
      limit?: number;
    } = {},
  ): Array<{
    id: number;
    name: string | null;
    company: string | null;
    email: string | null;
    source: string | null;
    source_profile_url: string | null;
    linkedin_url: string | null;
    dossier_json: string | null;
    angle_json: string | null;
  }> {
    const scopes = opts.scopes?.length ? opts.scopes : (["active", "replied", "unjudged"] as const);
    const any: string[] = [];
    if (scopes.includes("all")) {
      any.push("1 = 1");
    } else {
      if (scopes.includes("active")) {
        any.push(
          "EXISTS(SELECT 1 FROM cadence_state cs WHERE cs.prospect_id = p.id AND cs.status = 'active')",
        );
      }
      if (scopes.includes("replied")) {
        any.push(
          "EXISTS(SELECT 1 FROM inbox_replies ir WHERE ir.prospect_id = p.id) OR " +
            "EXISTS(SELECT 1 FROM channel_events ce WHERE ce.prospect_id = p.id AND ce.event_type = 'reply')",
        );
      }
      if (scopes.includes("unjudged")) {
        any.push(
          "(p.icp_verdict IS NULL AND COALESCE(NULLIF(TRIM(p.source_profile_url), ''), NULLIF(TRIM(p.linkedin_url), '')) IS NOT NULL)",
        );
      }
    }
    if (any.length === 0) return [];

    const where = [
      `(${any.join(" OR ")})`,
      // A revision already waiting for review (#813): synthesizing again
      // would only queue a second proposal behind the first.
      `NOT EXISTS(SELECT 1 FROM learning_proposals lp
                   WHERE lp.kind = 'prospect_angle' AND lp.status = 'pending'
                     AND json_extract(lp.scope_json, '$.prospectId') = p.id)`,
    ];
    const rows = this.db
      .query(
        `SELECT p.id, p.name, p.company, p.email, p.source, p.source_profile_url, p.linkedin_url,
                p.dossier_json, p.angle_json
           FROM prospects p
          WHERE ${where.join(" AND ")}
          ORDER BY p.id DESC`,
      )
      .all() as Array<{
      id: number;
      name: string | null;
      company: string | null;
      email: string | null;
      source: string | null;
      source_profile_url: string | null;
      linkedin_url: string | null;
      dossier_json: string | null;
      angle_json: string | null;
    }>;

    const eligible = opts.includeSynthesized ? rows : rows.filter((row) => !row.angle_json?.trim());
    const limit = opts.limit ?? 100_000;
    return eligible.length > limit ? eligible.slice(0, limit) : eligible;
  }

  /**
   * Every prospect's (id, name, email, company), for the calendar matcher's
   * fuzzy domain/name signals: there's no `company_domain` column, so the
   * matcher derives a domain from `email` and slug-compares `company`
   * against it in JS. A full scan is fine at founder scale (same precedent
   * `resolveProspectForLinkedInReply` already relies on).
   */
  listProspectsForFuzzyMatch(): Array<{
    id: number;
    name: string | null;
    email: string | null;
    company: string | null;
  }> {
    return this.db
      .query(`SELECT id, name, email, company FROM prospects WHERE email IS NOT NULL`)
      .all() as Array<{
      id: number;
      name: string | null;
      email: string | null;
      company: string | null;
    }>;
  }
}
