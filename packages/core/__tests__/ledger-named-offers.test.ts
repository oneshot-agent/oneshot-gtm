import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";
import { LEDGER_MIGRATIONS } from "../src/ledger-schema.ts";
import { namedOfferBodyHash } from "../src/ledger-named-offers.ts";

// A named offer's versions are snapshots of its body: the founder edits the
// config, and the edit becomes the next number the first time it is read.

const offer = {
  id: "stalled-deals",
  name: "Stalled deals",
  problem: "deals that went quiet for timing are never picked up again",
  question: "when a deal stalls on timing, who goes back to it later?",
  work: "review an agreed batch of stalled deals and reopen the ones whose timing changed",
  verify: "reopened deals, counted against a definition agreed before the start",
};

let path: string;
let ledger: Ledger;

beforeEach(() => {
  path = join(
    tmpdir(),
    `named-offers-${process.pid}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(path);
});

afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
});

describe("named offer versions", () => {
  it("migration 71 adds the table, one row per offer and version", () => {
    expect(LEDGER_MIGRATIONS.find((m) => m.name === "named-offer-versions")?.version).toBe(71);
    const db = new Database(path);
    try {
      const columns = (
        db.query("PRAGMA table_info(named_offer_versions)").all() as { name: string; pk: number }[]
      ).map((c) => [c.name, c.pk]);
      expect(columns).toEqual([
        ["offer_id", 1],
        ["version", 2],
        ["body_json", 0],
        ["body_hash", 0],
        ["created_at", 0],
      ]);
    } finally {
      db.close();
    }
  });

  it("is version 1, then 2 after a body edit, and the same after a rename", () => {
    expect(ledger.ensureNamedOfferVersion(offer)).toBe(1);
    expect(ledger.ensureNamedOfferVersion(offer)).toBe(1);
    expect(ledger.ensureNamedOfferVersion({ ...offer, name: "Dormant pipeline" })).toBe(1);
    const edited = { ...offer, question: "who owns a deal once it goes quiet?" };
    expect(ledger.ensureNamedOfferVersion(edited)).toBe(2);
    expect(ledger.ensureNamedOfferVersion({ ...edited, audience: "sales leaders" })).toBe(3);
    // Put back to its first wording, it is that version again, not a fourth.
    expect(ledger.ensureNamedOfferVersion(offer)).toBe(1);
    expect(ledger.getNamedOfferVersion({ id: offer.id, version: 3 })?.body.audience).toBe(
      "sales leaders",
    );
    expect(ledger.getNamedOfferVersion({ id: offer.id, version: 4 })).toBeNull();
  });

  it("keeps an old version readable as it was written", () => {
    ledger.ensureNamedOfferVersion(offer);
    ledger.ensureNamedOfferVersion({ ...offer, work: "reopen every stalled deal" });
    const first = ledger.getNamedOfferVersion({ id: offer.id, version: 1 });
    expect(first?.body).toEqual({
      problem: offer.problem,
      question: offer.question,
      work: offer.work,
      verify: offer.verify,
    });
    expect(first?.body).not.toHaveProperty("name");
    expect(ledger.getNamedOfferVersion({ id: offer.id, version: 2 })?.body.work).toBe(
      "reopen every stalled deal",
    );
    expect(ledger.getNamedOfferVersion({ id: offer.id, version: 9 })).toBeNull();
    expect(ledger.getNamedOfferVersion({ id: "another", version: 1 })).toBeNull();
  });

  it("numbers each offer on its own", () => {
    expect(ledger.ensureNamedOfferVersion(offer)).toBe(1);
    expect(ledger.ensureNamedOfferVersion({ ...offer, id: "renewals" })).toBe(1);
    expect(ledger.ensureNamedOfferVersion({ ...offer, id: "renewals", verify: "v" })).toBe(2);
  });

  it("gives two connections the same number for the same body, and no number twice", () => {
    const other = new Ledger(path);
    try {
      const edits = Array.from({ length: 6 }, (_, i) => ({ ...offer, work: `work ${i}` }));
      const seen = edits.map((edit, i) => [
        (i % 2 === 0 ? ledger : other).ensureNamedOfferVersion(edit),
        (i % 2 === 0 ? other : ledger).ensureNamedOfferVersion(edit),
      ]);
      expect(seen).toEqual(edits.map((_, i) => [i + 1, i + 1]));
    } finally {
      other.close();
    }
  });

  it("takes the next number when another body was stored since the read", () => {
    // What a caller racing another finds: the number it computed is taken.
    const db = new Database(path);
    try {
      db.prepare(
        "INSERT INTO named_offer_versions (offer_id, version, body_json, body_hash, created_at) VALUES (?, 1, '{}', 'other-body', ?)",
      ).run(offer.id, new Date().toISOString());
    } finally {
      db.close();
    }
    expect(ledger.ensureNamedOfferVersion(offer)).toBe(2);
    expect(namedOfferBodyHash(offer)).toBe(namedOfferBodyHash({ ...offer }));
  });
});
