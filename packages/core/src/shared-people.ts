import { Database } from "bun:sqlite";
import { openStateDatabase } from "./sqlite-open.ts";
import { randomUUID } from "node:crypto";

/** Canonical person identity. Workspace prospect IDs remain stable history/membership keys. */
export interface SharedPerson {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  company: string | null;
  linkedin_url: string | null;
  source_profile_url: string | null;
  title: string | null;
}
const fields = [
  "name",
  "email",
  "phone",
  "company",
  "linkedin_url",
  "source_profile_url",
  "title",
] as const;
export function personAliases(input: Partial<Omit<SharedPerson, "id">>): string[] {
  const keys: string[] = [];
  if (input.email?.trim()) keys.push(`email:${input.email.trim().toLowerCase()}`);
  for (const raw of [input.linkedin_url, input.source_profile_url]) {
    if (!raw) continue;
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      const match = /^\/in\/([^/]+)\/?$/i.exec(url.pathname);
      if (/^(?:[a-z]+\.)?linkedin\.com$/i.test(url.hostname) && match?.[1])
        keys.push(`linkedin:${decodeURIComponent(match[1]).toLowerCase()}`);
    } catch {
      /* An invalid or non-person URL is not an identity key. */
    }
  }
  return [...new Set(keys)];
}

export class SharedPeople {
  private db: Database;
  constructor(path: string) {
    // person_aliases.person_id references shared_people(id).
    this.db = openStateDatabase(path, { busyTimeoutMs: 10000, foreignKeys: true });
    SharedPeople.ensureSchema(this.db);
  }
  /** SharedDb also needs aliases, even when it opens before the first ledger. */
  static ensureSchema(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shared_people (
        id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, company TEXT,
        linkedin_url TEXT, source_profile_url TEXT, title TEXT
      );
      CREATE TABLE IF NOT EXISTS person_aliases (
        alias TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES shared_people(id)
      );
      CREATE TABLE IF NOT EXISTS person_memberships (
        ledger_path TEXT NOT NULL, prospect_id INTEGER NOT NULL, person_id TEXT NOT NULL,
        PRIMARY KEY(ledger_path, prospect_id)
      );
      CREATE INDEX IF NOT EXISTS person_memberships_person ON person_memberships(person_id);
      CREATE INDEX IF NOT EXISTS person_aliases_person ON person_aliases(person_id);
      CREATE TABLE IF NOT EXISTS shared_people_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL DEFAULT 1
      );
      INSERT OR IGNORE INTO shared_people_meta(id, version) VALUES (1, 1);
      CREATE TRIGGER IF NOT EXISTS shared_people_bump_ins AFTER INSERT ON shared_people
      BEGIN
        UPDATE shared_people_meta SET version = version + 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS shared_people_bump_upd AFTER UPDATE ON shared_people
      BEGIN
        UPDATE shared_people_meta SET version = version + 1 WHERE id = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS shared_people_bump_del AFTER DELETE ON shared_people
      BEGIN
        UPDATE shared_people_meta SET version = version + 1 WHERE id = 1;
      END;
    `);
  }
  version(): string {
    const row = this.db.query("SELECT version FROM shared_people_meta WHERE id = 1").get() as {
      version: number;
    } | null;
    return String(row?.version ?? 0);
  }
  get(id: string): SharedPerson | null {
    return this.db.query("SELECT * FROM shared_people WHERE id=?").get(id) as SharedPerson | null;
  }
  getMany(ids: readonly string[]): Map<string, SharedPerson> {
    const out = new Map<string, SharedPerson>();
    const unique = [...new Set(ids)];
    const chunk = 400;
    for (let i = 0; i < unique.length; i += chunk) {
      const slice = unique.slice(i, i + chunk);
      const placeholders = slice.map(() => "?").join(",");
      const rows = this.db
        .query(`SELECT * FROM shared_people WHERE id IN (${placeholders})`)
        .all(...slice) as SharedPerson[];
      for (const row of rows) out.set(row.id, row);
    }
    return out;
  }
  find(input: Partial<Omit<SharedPerson, "id">>): SharedPerson | null {
    const ids = new Set(
      personAliases(input).flatMap((alias) => {
        const row = this.db
          .query("SELECT person_id FROM person_aliases WHERE alias=?")
          .get(alias) as { person_id: string } | null;
        return row ? [row.person_id] : [];
      }),
    );
    return ids.size === 1 ? this.get([...ids][0]!) : null;
  }
  /** Never merge two existing people based on a contradictory incoming identifier. */
  resolve(input: Partial<Omit<SharedPerson, "id">>, knownId?: string): SharedPerson {
    return this.db
      .transaction(() => {
        const keys = personAliases(input);
        const matches = new Set(
          keys.flatMap((key) => {
            const row = this.db
              .query("SELECT person_id FROM person_aliases WHERE alias=?")
              .get(key) as { person_id: string } | null;
            return row ? [row.person_id] : [];
          }),
        );
        if (knownId) {
          if (!this.get(knownId)) throw Error("Shared person does not exist");
          matches.add(knownId);
        }
        if (matches.size > 1)
          throw Error(
            "Conflicting person identifiers; review the existing people before linking them",
          );
        const id = [...matches][0] ?? randomUUID();
        this.db.query("INSERT OR IGNORE INTO shared_people(id) VALUES (?)").run(id);
        for (const field of fields) {
          const value = input[field]?.trim();
          if (value)
            this.db
              .query(`UPDATE shared_people SET ${field}=COALESCE(NULLIF(${field},''),?) WHERE id=?`)
              .run(field === "email" ? value.toLowerCase() : value, id);
        }
        for (const key of keys)
          this.db
            .query("INSERT OR IGNORE INTO person_aliases(alias,person_id) VALUES (?,?)")
            .run(key, id);
        return this.get(id)!;
      })
      .immediate();
  }
  link(ledgerPath: string, prospectId: number, personId: string): void {
    this.db
      .query(
        "INSERT INTO person_memberships VALUES (?,?,?) ON CONFLICT(ledger_path,prospect_id) DO UPDATE SET person_id=excluded.person_id",
      )
      .run(ledgerPath, prospectId, personId);
  }
  membership(ledgerPath: string, prospectId: number): string | undefined {
    return (
      this.db
        .query("SELECT person_id FROM person_memberships WHERE ledger_path=? AND prospect_id=?")
        .get(ledgerPath, prospectId) as { person_id: string } | null
    )?.person_id;
  }
  setRole(id: string, patch: { company?: string; title?: string }): void {
    for (const field of ["company", "title"] as const)
      if (patch[field]?.trim())
        this.db
          .query(`UPDATE shared_people SET ${field}=? WHERE id=?`)
          .run(patch[field]!.trim(), id);
  }
  /** Clear the person's number while it is still `phone`, as stored: a replacement saved since stays. */
  clearPhone(id: string, phone: string): boolean {
    return (
      this.db.query("UPDATE shared_people SET phone=NULL WHERE id=? AND phone=?").run(id, phone)
        .changes > 0
    );
  }
  close(): void {
    this.db.close();
  }
}
