import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";
import {
  adoptLegacyWriteCount,
  countsTriggerWrites,
  LEDGER_MIGRATIONS,
  LEDGER_SCHEMA_VERSION,
  runLedgerMigrations,
  type LedgerMigration,
} from "../src/ledger-schema.ts";

let dbPath: string;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-test-migrations-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
});

afterEach(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

function userVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function columns(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
}

function triggers(db: Database): unknown[] {
  return db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all();
}

function withRaw<T>(fn: (db: Database) => T): T {
  const db = new Database(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe("runLedgerMigrations", () => {
  it("stamps a fresh ledger with the latest schema version", () => {
    new Ledger(dbPath).close();
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    // Versions are strictly increasing, which the gate relies on.
    const versions = LEDGER_MIGRATIONS.map((m) => m.version);
    expect(versions.every((v, i) => i === 0 || v > versions[i - 1]!)).toBe(true);
  });

  it("adds provider key generations to an existing ledger without changing its sends", () => {
    const ledger = new Ledger(dbPath);
    ledger.outboundSends.claim({
      key: "retry",
      identityId: "sender",
      transport: "oneshot",
      recipient: "a@b.example",
      subject: "s",
      body: "b",
      messageId: null,
      sentEvidence: false,
    });
    ledger.outboundSends.mark("retry", "uncertain");
    ledger.close();
    withRaw((db) => {
      db.exec("ALTER TABLE outbound_sends DROP COLUMN provider_key_generation");
      db.exec("PRAGMA user_version = 36");
    });
    adoptLedgerBunRelease(dbPath);
    const upgraded = new Ledger(dbPath);
    expect(upgraded.outboundSends.get("retry")).toMatchObject({
      status: "uncertain",
      exactResend: true,
      providerKeyGeneration: 0,
    });
    upgraded.close();
    withRaw((db) => LEDGER_MIGRATIONS.find((m) => m.version === 37)!.up(db));
  });

  it("adds payment claim correlation without changing existing receipts", () => {
    withRaw((db) => {
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version < 53),
      );
      db.prepare("INSERT INTO receipts(play_name, call_type, cost_usd) VALUES(?, ?, ?)").run(
        "test",
        "research.following",
        0.02,
      );
      runLedgerMigrations(db);
      expect(db.query("SELECT cost_usd, payment_claim_token FROM receipts").get()).toEqual({
        cost_usd: 0.02,
        payment_claim_token: null,
      });
      LEDGER_MIGRATIONS.find((m) => m.version === 53)!.up(db);
      expect(db.query("SELECT COUNT(*) AS n FROM receipts").get()).toEqual({ n: 1 });
      expect(
        db.query("SELECT name FROM sqlite_master WHERE name = 'idx_receipts_payment_claim'").get(),
      ).not.toBeNull();
    });
  });

  it("keeps a v64 admission and fences late adoption after cleanup restarts", () => {
    withRaw((db) => {
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version <= 64),
      );
      db.exec(
        "INSERT INTO bridge_starts(key, prospect_id, member, started_at) VALUES ('old', 1, '', '2026-01-01')",
      );
    });
    const ledger = new Ledger(dbPath);
    const prospectId = ledger.upsertProspect({ name: "One", email: "old@a.test" });
    expect(prospectId).toBe(1);
    expect(ledger.untrackedBridgeStart("old")).toBe(true);
    expect(ledger.claimBridgeCleanup("old", "br", "2025")).toBe(false);
    expect(ledger.claimBridgeCleanup("old", "br", "2027")).toBe(true);
    ledger.close();
    const reopened = new Ledger(dbPath);
    try {
      const row = {
        prospectId,
        startedAt: "2026-01-01",
        provider: "oneshot" as const,
        bridgeStartKey: "old",
        callRef: "br",
      };
      expect(reopened.untrackedBridgeStart("old")).toBe(false);
      expect(() => reopened.insertCall(row)).toThrow(/reservation/);
      reopened.finishBridgeStart("old");
      reopened.finishBridgeStart("old", "different");
      expect(reopened.claimBridgeCleanup("old", "different", "2027")).toBe(false);
      expect(reopened.claimBridgeCleanup("old", "br", "2027")).toBe(true);
      reopened.finishBridgeStart("old", "br");
      expect(reopened.pendingBridgeStarts("9999")).toEqual([]);
      expect(() => reopened.insertCall(row)).toThrow(/reservation/);
    } finally {
      reopened.close();
    }
  });

  it("does not re-run migrations on a ledger that is up to date", () => {
    new Ledger(dbPath).close();
    withRaw((db) => db.exec("ALTER TABLE prospects DROP COLUMN angle_json"));
    new Ledger(dbPath).close();
    expect(withRaw((db) => columns(db, "prospects"))).not.toContain("angle_json");
  });

  it("keeps the recorded Bun release when the adoption's migration fails", () => {
    const other = { direct_count: countsTriggerWrites() ? 1 : 0 };
    withRaw((db) => {
      runLedgerMigrations(db);
      db.query("UPDATE queue_revision SET direct_count = ?").run(other.direct_count);
    });
    const failing: LedgerMigration = {
      version: LEDGER_SCHEMA_VERSION + 1,
      name: "interrupted",
      up: () => {
        throw new Error("interrupted");
      },
    };
    expect(() =>
      withRaw((db) => adoptLegacyWriteCount(db, [...LEDGER_MIGRATIONS, failing])),
    ).toThrow("interrupted");
    expect(withRaw((db) => db.query("SELECT direct_count FROM queue_revision").get())).toEqual(
      other,
    );
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
  });

  it("adopting a ledger at the last released version installs a fresh ledger's triggers", () => {
    new Ledger(dbPath).close();
    const fresh = withRaw(triggers);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    withRaw((db) =>
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version <= 36),
      ),
    );
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    expect(withRaw(triggers)).toEqual(fresh);
  });

  it("upgrades a ledger at schema 48 to record moves, with a fresh ledger's triggers", () => {
    new Ledger(dbPath).close();
    const fresh = withRaw(triggers);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    withRaw((db) =>
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version <= 48),
      ),
    );
    expect(withRaw((db) => columns(db, "queue_moves"))).toEqual([]);
    new Ledger(dbPath).close();
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    expect(withRaw(triggers)).toEqual(fresh);
    expect(withRaw((db) => columns(db, "queue_moves"))).toEqual([
      "move_id",
      "queue_id",
      "state",
      "started_at",
      "restore_json",
      "reserved_note",
      "destination",
      "destination_ledger",
      "destination_session",
    ]);
  });

  it("migrates literal unresolved outcomes to holds older workers understand", () => {
    withRaw((db) => {
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version < 40),
      );
      db.query(`INSERT INTO outbound_sends
        (key, identity_id, transport, recipient, subject, body, status, first_attempt_at, last_attempt_at)
        VALUES ('legacy', 'sender', 'oneshot', 'a@b.example', 'Re: hello', 'body', 'unresolved', ?, ?)`).run(
        new Date().toISOString(),
        new Date().toISOString(),
      );
    });
    adoptLedgerBunRelease(dbPath);
    const upgraded = new Ledger(dbPath);
    try {
      expect(upgraded.outboundSends.get("legacy")?.status).toBe("unresolved");
      expect(upgraded.outboundSends.listUnconfirmed({ minAgeMs: 0, limit: 10 })).toEqual([]);
      withRaw((db) => {
        const migration = LEDGER_MIGRATIONS.find((m) => m.version === 40)!;
        migration.up(db);
        expect(
          db.query("SELECT status, unresolved FROM outbound_sends WHERE key = 'legacy'").get(),
        ).toEqual({ status: "uncertain", unresolved: 1 });
      });
    } finally {
      upgraded.close();
    }
  });

  it("adds columns introduced after v2 to a ledger already at v2", () => {
    // A shipped step never re-runs: a column added by editing the baseline
    // would never reach an install already past it.
    new Ledger(dbPath).close();
    withRaw((db) => {
      db.exec("ALTER TABLE triggers DROP COLUMN company_batch_seq");
      db.exec("PRAGMA user_version = 2");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    expect(withRaw((db) => columns(db, "triggers"))).toContain("company_batch_seq");
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
  });

  it("v9 adds the reply-intent detail columns to a v8 ledger and keeps existing labels", () => {
    const v9 = [
      "intent_confidence",
      "intent_probs",
      "intent_classifier",
      "intent_cost_micros",
      "intent_classified_at",
      "intent_review",
    ];
    new Ledger(dbPath).close();
    withRaw((db) => {
      for (const col of v9) db.exec(`ALTER TABLE inbox_replies DROP COLUMN ${col}`);
      db.exec(
        `INSERT INTO inbox_replies (id, thread_key, prospect_id, from_email, body, received_at, intent)
         VALUES ('r1', 't1', 1, 'a@b.c', 'hi', '2026-09-30T00:00:00.000Z', 'objection')`,
      );
      db.exec("PRAGMA user_version = 8");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      expect(columns(db, "inbox_replies")).toEqual(expect.arrayContaining(v9));
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
      const row = db.query("SELECT intent, intent_review FROM inbox_replies WHERE id = 'r1'").get();
      expect(row).toEqual({ intent: "objection", intent_review: 0 });
    });
  });

  it("v9's step is idempotent (re-running it on a migrated file is a no-op)", () => {
    new Ledger(dbPath).close();
    const step = LEDGER_MIGRATIONS.find((m) => m.name === "inbox-reply-intent-details")!;
    withRaw((db) => {
      expect(() => step.up(db)).not.toThrow();
      expect(() => step.up(db)).not.toThrow();
    });
  });

  it("v13 copies the #750 ICP proposals into learning_proposals as kind icp, idempotently", () => {
    new Ledger(dbPath).close();
    withRaw((db) => {
      db.exec("DROP TABLE learning_proposals");
      db.exec(
        `INSERT INTO icp_proposals (id, current_icp, proposed_icp, evidence_summary, created_at, status, decided_at)
         VALUES ('p1', 'B2B fintech founders', 'B2B fintech CTOs!', 'skews technical', '2026-09-29T00:00:00Z', 'approved', '2026-09-30T00:00:00Z'),
                ('p2', 'B2B fintech CTOs!', 'Series A CTOs', 'later', '2026-10-01T00:00:00Z', 'pending', NULL)`,
      );
      db.exec("PRAGMA user_version = 12");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
      const rows = db
        .query(
          "SELECT id, kind, current_json, proposed_json, baseline_key, dedupe_key, status, decided_at, applied_at FROM learning_proposals ORDER BY created_at",
        )
        .all();
      expect(rows).toEqual([
        {
          id: "p1",
          kind: "icp",
          current_json: JSON.stringify("B2B fintech founders"),
          proposed_json: JSON.stringify("B2B fintech CTOs!"),
          baseline_key: "b2b fintech founders",
          dedupe_key: "b2b fintech ctos",
          status: "approved",
          decided_at: "2026-09-30T00:00:00Z",
          applied_at: "2026-09-30T00:00:00Z",
        },
        {
          id: "p2",
          kind: "icp",
          current_json: JSON.stringify("B2B fintech CTOs!"),
          proposed_json: JSON.stringify("Series A CTOs"),
          baseline_key: "b2b fintech ctos",
          dedupe_key: "series a ctos",
          status: "pending",
          decided_at: null,
          applied_at: null,
        },
      ]);
      expect(columns(db, "draft_versions")).toContain("learning_key");
      expect(columns(db, "target_queue")).toContain("decision_reason");
      expect(columns(db, "prospects")).toEqual(
        expect.arrayContaining(["angle_approved_at", "angle_proposed_at"]),
      );
      const step = LEDGER_MIGRATIONS.find((m) => m.name === "learning-proposals")!;
      expect(() => step.up(db)).not.toThrow();
      expect(db.query("SELECT COUNT(*) AS n FROM learning_proposals").get()).toEqual({ n: 2 });
    });
    // The copied pending row is live on the compatibility surface.
    const ledger = new Ledger(dbPath);
    expect(ledger.icpProposals.list("pending").map((p) => p.id)).toEqual(["p2"]);
    expect(ledger.icpProposals.hasPendingDuplicate("series a ctos")).toBe(true);
    ledger.close();
  });

  it("v14 settles duplicate pending angle revisions (newest kept) before building the unique index", () => {
    new Ledger(dbPath).close();
    withRaw((db) => {
      db.exec("DROP INDEX idx_learning_proposals_pending_scope");
      const insert = db.prepare(
        `INSERT INTO learning_proposals(id, kind, scope_json, scope_key, proposed_json, evidence_json, evidence_summary, baseline_key, dedupe_key, status, created_at)
         VALUES (?, 'prospect_angle', '{"prospectId":7}', 'prospect:7', ?, '{"refs":[]}', '', '', ?, 'pending', ?)`,
      );
      insert.run("older", JSON.stringify({ hook: "a" }), "7:a", "2026-10-01T00:00:00Z");
      insert.run("newer", JSON.stringify({ hook: "b" }), "7:b", "2026-10-02T00:00:00Z");
      db.exec("PRAGMA user_version = 13");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
      const rows = db
        .query("SELECT id, status FROM learning_proposals ORDER BY id")
        .all() as Array<{ id: string; status: string }>;
      expect(rows).toEqual([
        { id: "newer", status: "pending" },
        { id: "older", status: "stale" },
      ]);
      expect(
        db
          .query("SELECT name FROM sqlite_master WHERE name='idx_learning_proposals_pending_scope'")
          .get(),
      ).toBeTruthy();
    });
  });

  it("v23 keeps the newest pending preference per area, then builds its unique index and the draft writer column", () => {
    new Ledger(dbPath).close();
    withRaw((db) => {
      db.exec("DROP INDEX idx_learning_proposals_pending_preference");
      db.exec("ALTER TABLE draft_versions DROP COLUMN writer");
      const insert = db.prepare(
        `INSERT INTO learning_proposals(id, kind, scope_json, scope_key, proposed_json, evidence_json, evidence_summary, baseline_key, dedupe_key, status, created_at)
         VALUES (?, 'preference', '{}', ?, '{}', '{"refs":[]}', '', '', ?, ?, ?)`,
      );
      insert.run("a-old", "pref:linkedin:follow_up", "a", "pending", "2026-10-01T00:00:00Z");
      insert.run("a-new", "pref:linkedin:follow_up", "b", "pending", "2026-10-03T00:00:00Z");
      insert.run("a-mid", "pref:linkedin:follow_up", "c", "pending", "2026-10-02T00:00:00Z");
      insert.run("a-done", "pref:linkedin:follow_up", "d", "dismissed", "2026-10-04T00:00:00Z");
      insert.run("b-only", "pref:email:reply", "e", "pending", "2026-10-01T00:00:00Z");
      db.exec("PRAGMA user_version = 22");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
      const rows = db
        .query("SELECT id, status, decided_json AS d FROM learning_proposals ORDER BY id")
        .all();
      expect(rows).toEqual([
        { id: "a-done", status: "dismissed", d: null },
        { id: "a-mid", status: "stale", d: '{"reason":"superseded"}' },
        { id: "a-new", status: "pending", d: null },
        { id: "a-old", status: "stale", d: '{"reason":"superseded"}' },
        { id: "b-only", status: "pending", d: null },
      ]);
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE name='idx_learning_proposals_pending_preference'",
          )
          .get(),
      ).toBeTruthy();
      expect(columns(db, "draft_versions")).toContain("writer");
    });
  });

  it("v24 adds finder_runs and its finished_at index to a v23 ledger", () => {
    new Ledger(dbPath).close();
    withRaw((db) => {
      db.exec("DROP TABLE finder_runs");
      db.exec("PRAGMA user_version = 23");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
      expect(columns(db, "finder_runs")).toEqual([
        "id",
        "name",
        "source",
        "started_at",
        "finished_at",
        "candidates",
        "enqueued",
        "dropped_dup",
        "dropped_enrich",
        "dropped_role",
        "dropped_icp",
        "cost_usd",
        "halted",
      ]);
      expect(
        db.query("SELECT name FROM sqlite_master WHERE name='idx_finder_runs_finished'").get(),
      ).toBeTruthy();
    });
  });

  describe("v16 gives every cadence its offer and its queue row", () => {
    const PLAY = "seq-play";
    const full = {
      offer: "Get every Leeds job quoted the same day.",
      steps: "drafts the quote",
      angles: ["a", "b"],
      relevance: "relevant",
    };
    const second = { offer: "get every invoice chased", steps: "chases it" };

    /** Writes through a current ledger, then takes the file back to v15. */
    function seedV15(seed: (l: Ledger) => void, after?: (db: Database) => void): void {
      const ledger = new Ledger(dbPath);
      seed(ledger);
      ledger.close();
      withRaw((db) => {
        db.exec("ALTER TABLE cadence_state DROP COLUMN offer_json");
        db.exec("ALTER TABLE cadence_state DROP COLUMN queue_id");
        db.exec("PRAGMA user_version = 15");
        after?.(db);
      });
    }

    function sent(l: Ledger, payload: Record<string, unknown>, prospectId?: number): number {
      const id = l.enqueueTarget({
        playName: PLAY,
        payload,
        dedupeKey: `k-${Math.random().toString(36).slice(2)}`,
        source: "find:test",
      })!;
      l.setQueueStatus({ id, status: "sent" });
      if (prospectId != null) l.setQueueProspectId(id, prospectId);
      return id;
    }

    function cadence(l: Ledger, email: string, step0?: Record<string, unknown>): number {
      const id = l.upsertProspect({ name: "P", email });
      l.recordSequenceEvent({
        prospectId: id,
        playName: PLAY,
        stepIndex: 0,
        channel: "email",
        status: "sent",
        metadata: { subject: "s", body: "b", ...step0 },
      });
      l.enrollCadence({ prospectId: id, playName: PLAY, nextDueAt: "2026-10-25T00:00:00Z" });
      return id;
    }

    function migrated(): Map<number, { queue_id: number | null; offer: unknown }> {
      adoptLedgerBunRelease(dbPath);
      new Ledger(dbPath).close();
      return withRaw((db) => {
        expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
        expect(LEDGER_MIGRATIONS.find((m) => m.name === "cadence-offer")?.version).toBe(16);
        const rows = db
          .query("SELECT prospect_id, queue_id, offer_json FROM cadence_state")
          .all() as Array<{
          prospect_id: number;
          queue_id: number | null;
          offer_json: string | null;
        }>;
        return new Map(
          rows.map((r) => [
            r.prospect_id,
            { queue_id: r.queue_id, offer: r.offer_json ? JSON.parse(r.offer_json) : null },
          ]),
        );
      });
    }

    const prospectIdOf = (rowId: number) =>
      withRaw(
        (db) =>
          (
            db.query("SELECT prospect_id FROM target_queue WHERE id = ?").get(rowId) as {
              prospect_id: number | null;
            }
          ).prospect_id,
      );

    it("the intro's text wins: the row's whole offer when it is the same text, else the text", () => {
      const ids: Record<string, number> = {};
      seedV15((l) => {
        ids["sameRow"] = sent(l, {
          email: "same@x.dev",
          offer: full,
          offerCandidates: [full, second, { offer: "" }],
        });
        ids["same"] = cadence(l, "same@x.dev", {
          offer: "get every leeds job quoted the same day",
        });
        ids["textRow"] = sent(l, { email: "text@x.dev", offer: second, offerCandidates: [second] });
        ids["text"] = cadence(l, "text@x.dev", { offer: full.offer, offerSteps: "quotes" });
      });
      const out = migrated();
      expect(out.get(ids["same"]!)).toEqual({
        queue_id: ids["sameRow"],
        offer: { offer: full, candidates: [full, second], origin: "intro" },
      });
      expect(out.get(ids["text"]!)).toEqual({
        queue_id: ids["textRow"],
        offer: { offer: { offer: full.offer, steps: "quotes" }, candidates: [], origin: "intro" },
      });
      // The matched rows are linked to their prospects.
      expect(prospectIdOf(ids["sameRow"]!)).toBe(ids["same"]);
      expect(prospectIdOf(ids["textRow"]!)).toBe(ids["text"]);
    });

    it("else the row's own offer, as derived; else none, still linked", () => {
      const ids: Record<string, number> = {};
      seedV15((l) => {
        ids["rowRow"] = sent(l, { email: "row@x.dev", offer: second, offerCandidates: [second] });
        ids["row"] = cadence(l, "row@x.dev");
        ids["noneRow"] = sent(l, { email: "none@x.dev", signal: "s" });
        ids["none"] = cadence(l, "none@x.dev");
        ids["lone"] = cadence(l, "lone@x.dev", { offer: full.offer });
      });
      const out = migrated();
      expect(out.get(ids["row"]!)).toEqual({
        queue_id: ids["rowRow"],
        offer: { offer: second, candidates: [second], origin: "derived" },
      });
      expect(out.get(ids["none"]!)).toEqual({ queue_id: ids["noneRow"], offer: null });
      // No row at all: the intro's text alone.
      expect(out.get(ids["lone"]!)).toEqual({
        queue_id: null,
        offer: { offer: { offer: full.offer, steps: "" }, candidates: [], origin: "intro" },
      });
    });

    it("links a row that names the person only by founderEmail, and prefers the prospect link", () => {
      const ids: Record<string, number> = {};
      seedV15((l) => {
        ids["hnRow"] = sent(l, { founderEmail: " HN@x.dev", offer: second });
        ids["hn"] = cadence(l, "hn@x.dev");
        ids["linked"] = cadence(l, "linked@x.dev");
        ids["linkedRow"] = sent(l, { email: "elsewhere@x.dev", offer: full }, ids["linked"]);
        // Newer, by address, but the prospect link wins.
        sent(l, { email: "linked@x.dev", offer: second });
        // A row linked to someone else is not this person's.
        ids["takenOwner"] = l.upsertProspect({ name: "O", email: "owner@x.dev" });
        ids["taken"] = cadence(l, "taken@x.dev");
        sent(l, { email: "taken@x.dev", offer: second }, ids["takenOwner"]);
      });
      const out = migrated();
      expect(out.get(ids["hn"]!)).toMatchObject({
        queue_id: ids["hnRow"],
        offer: { offer: second, origin: "derived" },
      });
      expect(prospectIdOf(ids["hnRow"]!)).toBe(ids["hn"]);
      expect(out.get(ids["linked"]!)).toMatchObject({
        queue_id: ids["linkedRow"],
        offer: { offer: full, origin: "derived" },
      });
      expect(out.get(ids["taken"]!)).toEqual({ queue_id: null, offer: null });
    });

    it("prefers the row the intro recorded it went out from over a newer one", () => {
      const ids: Record<string, number> = {};
      seedV15((l) => {
        ids["origin"] = sent(l, { email: "rec@x.dev", offer: full });
        ids["rec"] = cadence(l, "rec@x.dev", { queueId: ids["origin"] });
        // Newer and linked to the same person, but not the row the intro used.
        sent(l, { email: "rec@x.dev", offer: second }, ids["rec"]);
      });
      expect(migrated().get(ids["rec"]!)).toMatchObject({
        queue_id: ids["origin"],
        offer: { offer: full, origin: "derived" },
      });
    });

    it("is idempotent, and never overwrites a link or an offer already there", () => {
      const ids: Record<string, number> = {};
      seedV15(
        (l) => {
          ids["row"] = sent(l, { email: "a@x.dev", offer: second, offerCandidates: [second] });
          ids["a"] = cadence(l, "a@x.dev");
          ids["kept"] = cadence(l, "kept@x.dev", { offer: full.offer });
          sent(l, { email: "kept@x.dev", offer: second });
        },
        (db) => {
          db.exec("ALTER TABLE cadence_state ADD COLUMN offer_json TEXT");
          db.exec("ALTER TABLE cadence_state ADD COLUMN queue_id INTEGER");
          db.query(
            "UPDATE cadence_state SET offer_json = ?, queue_id = 777 WHERE prospect_id = ?",
          ).run(JSON.stringify({ offer: full, candidates: [], origin: "derived" }), ids["kept"]!);
        },
      );
      const first = migrated();
      expect(first.get(ids["kept"]!)).toEqual({
        queue_id: 777,
        offer: { offer: full, candidates: [], origin: "derived" },
      });
      const step = LEDGER_MIGRATIONS.find((m) => m.name === "cadence-offer")!;
      const dump = () =>
        withRaw((db) => [
          db.query("SELECT * FROM cadence_state ORDER BY prospect_id").all(),
          db.query("SELECT id, prospect_id, payload_json FROM target_queue ORDER BY id").all(),
        ]);
      const before = dump();
      withRaw((db) => {
        step.up(db);
        step.up(db);
      });
      expect(dump()).toEqual(before);
      expect(first.get(ids["a"]!)).toMatchObject({ queue_id: ids["row"] });
    });
  });

  it("migrates a pre-versioning ledger (user_version 0)", () => {
    new Ledger(dbPath).close();
    withRaw((db) => {
      db.exec("ALTER TABLE prospects DROP COLUMN angle_json");
      db.exec("PRAGMA user_version = 0");
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      expect(columns(db, "prospects")).toContain("angle_json");
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
    });
  });

  it("rolls every step back when one fails, leaving the version unchanged", () => {
    const migrations: LedgerMigration[] = [
      ...LEDGER_MIGRATIONS,
      {
        version: LEDGER_SCHEMA_VERSION + 1,
        name: "adds a table",
        up: (db) => db.exec("CREATE TABLE migration_probe (x)"),
      },
      {
        version: LEDGER_SCHEMA_VERSION + 2,
        name: "fails",
        up: () => {
          throw new Error("boom");
        },
      },
    ];
    withRaw((db) => {
      expect(() => runLedgerMigrations(db, migrations)).toThrow("boom");
      expect(userVersion(db)).toBe(0);
      expect(db.inTransaction).toBe(false);
      const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      expect(tables).toEqual([]);
    });
  });

  it("reports the step's own error when the step already ended the transaction", () => {
    const migrations: LedgerMigration[] = [
      ...LEDGER_MIGRATIONS,
      {
        version: LEDGER_SCHEMA_VERSION + 1,
        name: "ends the transaction, then fails",
        up: (db) => {
          db.exec("ROLLBACK");
          throw new Error("the real cause");
        },
      },
    ];
    withRaw((db) => {
      expect(() => runLedgerMigrations(db, migrations)).toThrow("the real cause");
      expect(db.inTransaction).toBe(false);
    });
  });

  it("runs only the steps after the file's version", () => {
    new Ledger(dbPath).close();
    const ran: number[] = [];
    const migrations: LedgerMigration[] = [
      ...LEDGER_MIGRATIONS.map((m) => ({
        version: m.version,
        name: m.name,
        up: () => ran.push(m.version),
      })),
      { version: LEDGER_SCHEMA_VERSION + 1, name: "next", up: () => ran.push(-1) },
    ];
    withRaw((db) => {
      runLedgerMigrations(db, migrations);
      expect(ran).toEqual([-1]);
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION + 1);
    });
  });

  it("leaves a ledger from a newer build alone", () => {
    new Ledger(dbPath).close();
    withRaw((db) => db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION + 5}`));
    new Ledger(dbPath).close();
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION + 5);
  });

  it("rebuilds an old runs table inside the migration transaction", () => {
    // widenRunsStatusCheck used to open its own BEGIN, which would throw
    // inside runLedgerMigrations' transaction. An old narrow CHECK forces it
    // to rebuild.
    withRaw((db) => {
      db.exec(`CREATE TABLE runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, play_name TEXT NOT NULL, dry_run INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','done','interrupted')),
        started_at TEXT NOT NULL, completed_at TEXT, target_count INTEGER NOT NULL,
        drafted_count INTEGER NOT NULL DEFAULT 0, sent_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0, targets_json TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '[]', prospect_emails_json TEXT NOT NULL DEFAULT '[]'
      )`);
    });
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    withRaw((db) => {
      const sql = (
        db.query("SELECT sql FROM sqlite_master WHERE name = 'runs'").get() as { sql: string }
      ).sql;
      expect(sql).toContain("'cancelled'");
      expect(userVersion(db)).toBe(LEDGER_SCHEMA_VERSION);
    });
  });

  it("a second opener of the same fresh file finds it migrated", () => {
    const a = new Ledger(dbPath);
    const b = new Ledger(dbPath);
    b.close();
    a.close();
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
  });
});

it("v25 reads pre-member decisions as unattributed without changing their kind", () => {
  withRaw((db) => {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version < 25),
    );
    db.exec(`INSERT INTO target_queue(play_name, payload_json, dedupe_key, source, status, decision, decided_by)
      VALUES ('show-hn', '{}', 'legacy-member', 'manual', 'approved', 'approve', 'human')`);
    expect(columns(db, "target_queue")).not.toContain("decided_by_member");
  });
  adoptLedgerBunRelease(dbPath);
  const ledger = new Ledger(dbPath);
  try {
    expect(ledger.listQueue({ status: "approved" })[0]).toMatchObject({
      decided_by: "human",
      decided_by_member: null,
      decision: "approve",
    });
  } finally {
    ledger.close();
  }
  // Reopening cannot backfill a guessed member.
  const reopened = new Ledger(dbPath);
  try {
    expect(reopened.listQueue({ status: "approved" })[0]?.decided_by_member).toBeNull();
  } finally {
    reopened.close();
  }
});

it("v26 leaves old senders unknown while preserving approval attribution", () => {
  withRaw((db) => {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version < 26),
    );
    db.exec(`INSERT INTO target_queue(play_name, payload_json, dedupe_key, source, status, decision, decided_by, decided_by_member)
      VALUES ('show-hn', '{}', 'legacy-sender', 'manual', 'sent', 'approve', 'human', 'mia@example.com')`);
    expect(columns(db, "target_queue")).not.toContain("sent_by_member");
  });
  adoptLedgerBunRelease(dbPath);
  const ledger = new Ledger(dbPath);
  try {
    expect(ledger.listQueue({ status: "sent" })[0]).toMatchObject({
      decided_by_member: "mia@example.com",
      sent_by_member: null,
    });
  } finally {
    ledger.close();
  }
  withRaw((db) => {
    const step = LEDGER_MIGRATIONS.find((m) => m.version === 26)!;
    step.up(db);
    expect(db.query("SELECT decided_by_member, sent_by_member FROM target_queue").get()).toEqual({
      decided_by_member: "mia@example.com",
      sent_by_member: null,
    });
  });
});

it("v68 adds sender_assignments.first_send_holds when upgrading an existing v67 ledger", () => {
  withRaw((db) => {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version <= 67),
    );
    db.exec(
      `INSERT INTO sender_assignments(email, identity_id) VALUES ('settled@acme.example', 'smartlead:a@example.com')`,
    );
    expect(columns(db, "sender_assignments")).not.toContain("first_send_holds");
    expect(userVersion(db)).toBe(67);
  });
  const ledger = new Ledger(dbPath);
  try {
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    expect(withRaw((db) => columns(db, "sender_assignments"))).toContain("first_send_holds");
    expect(ledger.joinSenderAssignment("settled@acme.example")).toEqual({
      identityId: "smartlead:a@example.com",
      held: false,
    });
    expect(
      ledger.assignSender("fresh@acme.example", "smartlead:a@example.com", { firstSendHold: true }),
    ).toBe("smartlead:a@example.com");
    expect(ledger.joinSenderAssignment("fresh@acme.example")).toEqual({
      identityId: "smartlead:a@example.com",
      held: true,
    });
    expect(ledger.clearSenderAssignment("fresh@acme.example", "smartlead:a@example.com")).toBe(
      false,
    );
    expect(ledger.clearSenderAssignment("fresh@acme.example", "smartlead:a@example.com")).toBe(
      true,
    );
    expect(ledger.getSenderAssignment("fresh@acme.example")).toBeNull();
  } finally {
    ledger.close();
  }
});

it("v69 adds cadence_state.credentials_wait_identity when upgrading an existing v68 ledger", async () => {
  const { CADENCE_MAILBOX_CREDENTIALS_MISSING } = await import("@oneshot-gtm/shared-types");
  withRaw((db) => {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version <= 68),
    );
    expect(columns(db, "cadence_state")).not.toContain("credentials_wait_identity");
    expect(userVersion(db)).toBe(68);
  });
  const ledger = new Ledger(dbPath);
  try {
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    expect(withRaw((db) => columns(db, "cadence_state"))).toContain("credentials_wait_identity");
    const prospectId = ledger.upsertProspect({ email: "wait-col@acme.example" });
    ledger.enrollCadence({
      prospectId,
      playName: "show-hn",
      nextDueAt: new Date(Date.now() - 60_000).toISOString(),
    });
    ledger.recordCadenceSendError({
      prospectId,
      playName: "show-hn",
      error: CADENCE_MAILBOX_CREDENTIALS_MISSING,
      waitIdentityId: "smartlead:missing@acme.example",
    });
    expect(ledger.getCadence(prospectId, "show-hn")?.credentials_wait_identity).toBe(
      "smartlead:missing@acme.example",
    );
  } finally {
    ledger.close();
  }
});

it("v70 fences older schedulers from settling direct-SMTP confirmations as not_found without reading Sent", () => {
  withRaw((db) => {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version <= 69),
    );
    expect(columns(db, "outbound_sends")).not.toContain("confirm_write");
  });
  const ledger = new Ledger(dbPath);
  const t0 = new Date("2026-10-01T10:00:00.000Z");
  try {
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    expect(withRaw((db) => columns(db, "outbound_sends"))).toContain("confirm_write");
    for (const [key, status] of [
      ["smtp-submitted", "submitted"],
      ["smtp-uncertain", "uncertain"],
    ] as const) {
      ledger.outboundSends.claim({
        key,
        identityId: "smartlead:a@example.com",
        transport: "smtp",
        recipient: "alice@acme.example",
        subject: "Hi",
        body: "Body",
        messageId: `<${key}@example.com>`,
        sentEvidence: true,
        now: t0,
      });
      ledger.outboundSends.mark(key, status, { now: t0 });
    }
    // Simulate a merge-base scheduler writing terminal not_found without touching confirm_write.
    const legacyMark = (key: string, observed: number | null, error: string) =>
      withRaw((db) =>
        db
          .query(
            `UPDATE outbound_sends
                SET status = 'not_found',
                    error = ?,
                    observed = COALESCE(?, observed),
                    checked_at = ?
              WHERE key = ?`,
          )
          .run(error, observed, new Date(t0.getTime() + 40 * 60_000).toISOString(), key),
      );
    const missingCredsMsg =
      "Direct mailbox credentials are unavailable. Connect IMAP and SMTP in the inbox's mailbox settings.";
    expect(() => legacyMark("smtp-submitted", null, missingCredsMsg)).toThrow(/upgrade/);
    expect(() => legacyMark("smtp-uncertain", null, missingCredsMsg)).toThrow(/upgrade/);
    // Even if an earlier attempt left observed = 0, missing-credentials settlement is still fenced.
    withRaw((db) =>
      db.query("UPDATE outbound_sends SET observed = 0 WHERE key = 'smtp-uncertain'").run(),
    );
    expect(() => legacyMark("smtp-uncertain", null, missingCredsMsg)).toThrow(/upgrade/);
    // Both rows remain selectable for confirmation once credentials are restored.
    expect(ledger.outboundSends.get("smtp-submitted")?.status).toBe("submitted");
    expect(ledger.outboundSends.get("smtp-uncertain")?.status).toBe("uncertain");
    expect(
      ledger.outboundSends
        .listUnconfirmed({ minAgeMs: 0, limit: 10, now: new Date(t0.getTime() + 40 * 60_000) })
        .map((r) => r.key)
        .toSorted(),
    ).toEqual(["smtp-submitted", "smtp-uncertain"]);
    // An older scheduler that actually read Sent (observed = 0) can still settle missing mail.
    legacyMark("smtp-submitted", 0, "accepted by the mail server but not found in Sent");
    expect(ledger.outboundSends.get("smtp-submitted")).toMatchObject({
      status: "not_found",
      observed: 0,
    });
    // The current build's mark() advances confirm_write so genuine permanent errors still settle.
    ledger.outboundSends.mark("smtp-uncertain", "not_found", {
      error: "sender identity no longer configured",
      observed: null,
      now: new Date(t0.getTime() + 45 * 60_000),
    });
    expect(ledger.outboundSends.get("smtp-uncertain")?.status).toBe("not_found");
  } finally {
    ledger.close();
  }
});

it("v71 isolates tentative first-send pins from older senders and fences their inserts until settled", () => {
  withRaw((db) => {
    runLedgerMigrations(
      db,
      LEDGER_MIGRATIONS.filter((m) => m.version <= 70),
    );
    db.exec(`
      INSERT INTO sender_assignments(email, identity_id, first_send_holds)
        VALUES ('settled@acme.example', 'smartlead:a@example.com', NULL),
               ('inflight@acme.example', 'smartlead:a@example.com', 1);
    `);
  });
  const ledger = new Ledger(dbPath);
  try {
    expect(withRaw(userVersion)).toBe(LEDGER_SCHEMA_VERSION);
    // Settled pins stay in sender_assignments; tentative holds move out of it.
    expect(
      withRaw((db) =>
        db
          .query("SELECT identity_id FROM sender_assignments WHERE email = ?")
          .get("settled@acme.example"),
      ),
    ).toEqual({ identity_id: "smartlead:a@example.com" });
    expect(
      withRaw((db) =>
        db
          .query("SELECT identity_id FROM sender_assignments WHERE email = ?")
          .get("inflight@acme.example"),
      ),
    ).toBeNull();
    // An older sender cannot adopt the tentative pin or insert a competing pin while held.
    expect(() =>
      withRaw((db) =>
        db
          .prepare("INSERT OR IGNORE INTO sender_assignments(email, identity_id) VALUES(?, ?)")
          .run("inflight@acme.example", "smartlead:b@example.com"),
      ),
    ).toThrow(/upgrade/);
    // A current sender joins the hold cleanly; releasing both clears it and lifts the fence.
    expect(ledger.joinSenderAssignment("inflight@acme.example")).toEqual({
      identityId: "smartlead:a@example.com",
      held: true,
    });
    expect(ledger.clearSenderAssignment("inflight@acme.example", "smartlead:a@example.com")).toBe(
      false,
    );
    expect(ledger.clearSenderAssignment("inflight@acme.example", "smartlead:a@example.com")).toBe(
      true,
    );
    expect(ledger.getSenderAssignment("inflight@acme.example")).toBeNull();
    withRaw((db) =>
      db
        .prepare("INSERT OR IGNORE INTO sender_assignments(email, identity_id) VALUES(?, ?)")
        .run("inflight@acme.example", "smartlead:b@example.com"),
    );
    expect(ledger.getSenderAssignment("inflight@acme.example")).toBe("smartlead:b@example.com");

    // Settling a fresh hold moves it atomically into sender_assignments.
    expect(
      ledger.assignSender("settle@acme.example", "smartlead:a@example.com", {
        firstSendHold: true,
      }),
    ).toBe("smartlead:a@example.com");
    expect(
      withRaw((db) =>
        db
          .query("SELECT identity_id FROM sender_assignments WHERE email = ?")
          .get("settle@acme.example"),
      ),
    ).toBeNull();
    expect(() =>
      withRaw((db) =>
        db
          .prepare("INSERT OR IGNORE INTO sender_assignments(email, identity_id) VALUES(?, ?)")
          .run("settle@acme.example", "smartlead:b@example.com"),
      ),
    ).toThrow(/upgrade/);
    ledger.settleSenderAssignment("settle@acme.example");
    expect(
      withRaw((db) =>
        db
          .query("SELECT identity_id FROM sender_assignments WHERE email = ?")
          .get("settle@acme.example"),
      ),
    ).toEqual({ identity_id: "smartlead:a@example.com" });
    expect(ledger.clearSenderAssignment("settle@acme.example", "smartlead:a@example.com")).toBe(
      false,
    );
  } finally {
    ledger.close();
  }
});
