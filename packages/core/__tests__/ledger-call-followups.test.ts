import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { Ledger } from "../src/ledger.ts";
import {
  LEDGER_MIGRATIONS,
  LEDGER_SCHEMA_VERSION,
  runLedgerMigrations,
} from "../src/ledger-schema.ts";

// The follow-up email of a call, as the ledger keeps it: one row per call,
// every write against the revision it read, one send.

let ledger: Ledger;
let callId: number;
const AT = "2026-03-02T10:00:00.000Z";
const draft = (body: string) => ({ subject: "renewals", body });
const first = (body = "one") =>
  ledger.callFollowups.write({
    callId,
    draft: draft(body),
    offerKey: "0123456789abcdef",
    contextKey: "ctx-1",
    read: null,
    at: AT,
  });

beforeEach(() => {
  ledger = new Ledger(":memory:");
  const prospectId = ledger.upsertProspect({ name: "Dana Reyes", email: "dana@acme.test" });
  callId = ledger.insertCall({ prospectId, startedAt: AT, outcome: "interested" });
});
afterEach(() => ledger.close());

describe("call follow-up drafts", () => {
  it("keeps one follow-up per call: a second first draft loses", () => {
    expect(ledger.callFollowups.get(callId)).toBeNull();
    expect(first()).toBe(1);
    expect(first("two")).toBeNull();
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      callId,
      draft: draft("one"),
      offerKey: "0123456789abcdef",
      contextKey: "ctx-1",
      revision: 1,
      createdAt: AT,
      sendStartedAt: null,
      sentAt: null,
      unconfirmedAt: null,
      noThread: false,
    });
  });

  it("replaces and edits only the revision the writer read", () => {
    first();
    const later = "2026-03-03T10:00:00.000Z";
    const rewrite = { callId, draft: draft("two"), offerKey: null, contextKey: "ctx-2", at: later };
    expect(ledger.callFollowups.write({ ...rewrite, read: 7 })).toBeNull();
    expect(ledger.callFollowups.write({ ...rewrite, read: 1 })).toBe(2);
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      draft: draft("two"),
      offerKey: null,
      contextKey: "ctx-2",
      createdAt: later,
    });
    expect(ledger.callFollowups.edit({ callId, draft: draft("mine"), read: 1 })).toBeNull();
    expect(ledger.callFollowups.edit({ callId, draft: draft("mine"), read: 2 })).toBe(3);
    // An edit changes the text only: what the draft was written from stays.
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      draft: draft("mine"),
      contextKey: "ctx-2",
      createdAt: later,
      revision: 3,
    });
  });
});

describe("call follow-up send claim", () => {
  it("gives the send to one claimant, and refuses every write while it is held", () => {
    first();
    expect(ledger.callFollowups.claimSend({ callId, revision: 2, at: "t1", keyed: true })).toBe(
      false,
    );
    expect(ledger.callFollowups.claimSend({ callId, revision: 1, at: "t1", keyed: true })).toBe(
      true,
    );
    expect(ledger.callFollowups.claimSend({ callId, revision: 1, at: "t2", keyed: true })).toBe(
      false,
    );
    expect(ledger.callFollowups.edit({ callId, draft: draft("late"), read: 1 })).toBeNull();
    expect(
      ledger.callFollowups.write({
        callId,
        draft: draft("late"),
        offerKey: null,
        contextKey: "c",
        read: 1,
        at: AT,
      }),
    ).toBeNull();
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      draft: draft("one"),
      sendStartedAt: "t1",
    });
  });

  it("releases only the claim it took", () => {
    first();
    ledger.callFollowups.claimSend({ callId, revision: 1, at: "t1", keyed: true });
    ledger.callFollowups.releaseSend({ callId, at: "t2" });
    expect(ledger.callFollowups.get(callId)?.sendStartedAt).toBe("t1");
    ledger.callFollowups.releaseSend({ callId, at: "t1" });
    expect(ledger.callFollowups.get(callId)?.sendStartedAt).toBeNull();
    expect(ledger.callFollowups.claimSend({ callId, revision: 1, at: "t3", keyed: true })).toBe(
      true,
    );
  });

  it("a sent follow-up is never written, claimed, released or stamped again", () => {
    first();
    ledger.callFollowups.claimSend({ callId, revision: 1, at: "t1", keyed: true });
    // What went out is kept as the draft: the subject it was sent under.
    const sent = { callId, sentAt: "2026-03-02T11:00:00.000Z", draft: draft("as sent") };
    expect(ledger.callFollowups.markSent({ ...sent, at: "t1" })).toBe(true);
    expect(ledger.callFollowups.markSent({ ...sent, at: "t1", draft: draft("again") })).toBe(false);
    ledger.callFollowups.releaseSend({ callId, at: "t1" });
    ledger.callFollowups.releaseUnconfirmed({ callId, at: "t1" });
    expect(ledger.callFollowups.claimSend({ callId, revision: 1, at: "t3", keyed: true })).toBe(
      false,
    );
    expect(ledger.callFollowups.edit({ callId, draft: draft("late"), read: 1 })).toBeNull();
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      draft: draft("as sent"),
      revision: 1,
      sendStartedAt: "t1",
      sentAt: sent.sentAt,
      unconfirmedAt: null,
    });
  });

  it("gives up an unconfirmed claim, remembers it through an edit and a new draft, and still takes its late record", () => {
    first();
    ledger.callFollowups.claimSend({ callId, revision: 1, at: "t1", keyed: true });
    ledger.callFollowups.releaseUnconfirmed({ callId, at: "t0" });
    expect(ledger.callFollowups.get(callId)).toMatchObject({ sendStartedAt: "t1" });
    ledger.callFollowups.releaseUnconfirmed({ callId, at: "t1" });
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      sendStartedAt: null,
      unconfirmedAt: "t1",
    });
    // Open again: an edit and a new draft both keep the reminder, and a thread found unusable.
    ledger.callFollowups.markNoThread(callId);
    expect(ledger.callFollowups.edit({ callId, draft: draft("mine"), read: 1 })).toBe(2);
    const rewrite = { callId, draft: draft("new"), offerKey: null, contextKey: "c", at: AT };
    expect(ledger.callFollowups.write({ ...rewrite, read: 2 })).toBe(3);
    expect(ledger.callFollowups.get(callId)).toMatchObject({ unconfirmedAt: "t1", noThread: true });
    // The send given up turns out accepted: the email exists, so the row is stamped with it.
    const sent = { callId, at: "t1", sentAt: "2026-03-02T11:00:00.000Z", draft: draft("as sent") };
    expect(ledger.callFollowups.markSent(sent)).toBe(true);
    expect(ledger.callFollowups.get(callId)).toMatchObject({
      draft: draft("as sent"),
      sendStartedAt: "t1",
      sentAt: sent.sentAt,
    });
  });

  it("reads a draft that does not parse as none, without losing the row", () => {
    first();
    (ledger as unknown as { db: Database }).db.exec("UPDATE call_followups SET draft_json = '['");
    expect(ledger.callFollowups.get(callId)).toMatchObject({ draft: null, revision: 1 });
  });
});

describe("migration 72", () => {
  const dbPath = join(tmpdir(), `oneshot-gtm-test-followups-${process.pid}-${Date.now()}.sqlite`);
  afterEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  });

  it("adds call_followups to a ledger at version 69 and leaves its calls alone", () => {
    const db = new Database(dbPath);
    try {
      runLedgerMigrations(
        db,
        LEDGER_MIGRATIONS.filter((m) => m.version <= 69),
      );
      db.exec("INSERT INTO prospects(name, email) VALUES ('Dana Reyes', 'dana@acme.test')");
      db.exec(
        "INSERT INTO calls(prospect_id, started_at, outcome) VALUES (1, '2026-03-02', 'interested')",
      );
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 69 });
      runLedgerMigrations(db);
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: LEDGER_SCHEMA_VERSION,
      });
      expect(LEDGER_MIGRATIONS.find((m) => m.name === "call-followups")?.version).toBe(72);
      const columns = (
        db.query("PRAGMA table_info(call_followups)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(columns).toEqual([
        "call_id",
        "draft_json",
        "offer_key",
        "context_key",
        "revision",
        "created_at",
        "send_started_at",
        "sent_at",
        "unconfirmed_at",
        "no_thread",
        "send_keyed",
      ]);
      expect(db.query("SELECT count(*) AS n FROM calls").get()).toEqual({ n: 1 });
      expect(db.query("SELECT count(*) AS n FROM call_followups").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
