import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";

let dbPath: string;
let ledger: Ledger;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-inbox-replies-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
});

afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

function record(over: Partial<Parameters<Ledger["recordInboxReply"]>[0]> = {}): boolean {
  return ledger.recordInboxReply({
    id: "msg-1",
    threadKey: "thread-1",
    prospectId: 1,
    playName: "stack-consolidation",
    fromEmail: "Jane@Prospect.example",
    subject: "Re: stack thing",
    body: "It's sdk maintenance",
    receivedAt: "2026-08-25T22:00:00.000Z",
    sourceIdentityId: "gmail:me@corp.example",
    threadId: "thread-1",
    messageId: "<abc@mail.example>",
    ...over,
  });
}

describe("inbox_replies (v21)", () => {
  it("stores a reply and is idempotent on the provider id", () => {
    expect(record()).toBe(true);
    // Re-sweep sees the same mail: must be a no-op, not a duplicate row.
    expect(record({ body: "different body, same id" })).toBe(false);
    const rows = ledger.listInboxRepliesForProspect(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toBe("It's sdk maintenance");
    // Sender address stored canonical, like every other prospect-email column.
    expect(rows[0]!.from_email).toBe("jane@prospect.example");
  });

  it("keeps every reply on a thread, not just the first", () => {
    record();
    record({ id: "msg-2", body: "second reply", receivedAt: "2026-08-26T09:00:00.000Z" });
    const rows = ledger.listInboxRepliesForProspect(1);
    expect(rows.map((r) => r.body)).toEqual(["It's sdk maintenance", "second reply"]);
  });

  it("lists prospects with replies, most recent activity first", () => {
    record();
    record({ id: "msg-9", prospectId: 2, receivedAt: "2026-08-26T12:00:00.000Z" });
    expect(ledger.listProspectIdsWithReplies()).toEqual([2, 1]);
  });

  it("listSequenceEventsForProspect returns sent steps across plays, oldest first", () => {
    // sequence_events.prospect_id is a foreign key: the prospect must exist.
    const prospectId = ledger.upsertProspect({ name: "Pat", email: "pat@x.com", source: "t" });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "stack-consolidation",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "stack thing", body: "hey" },
    });
    ledger.recordSequenceEvent({
      prospectId,
      playName: "luma-events",
      stepIndex: 0,
      channel: "email",
      status: "sent",
      metadata: { subject: "event", body: "yo" },
    });
    const events = ledger.listSequenceEventsForProspect(prospectId);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.play_name))).toEqual(
      new Set(["stack-consolidation", "luma-events"]),
    );
  });
});

describe("inbox_replies.kind (v23)", () => {
  it("stores the classification and reads it back", () => {
    record({ kind: "auto" });
    expect(ledger.listInboxRepliesForProspect(1)[0]!.kind).toBe("auto");
  });

  it("defaults to NULL (pre-classifier rows read as human via coalesce)", () => {
    record();
    expect(ledger.listInboxRepliesForProspect(1)[0]!.kind).toBeNull();
  });

  it("migrates the column onto a pre-v23 ledger without losing rows", () => {
    // Simulate a pre-v23 install: rebuild inbox_replies without `kind`, insert
    // a legacy row, mark the file as pre-versioning (user_version 0), then
    // reopen so migrations run.
    const db = (ledger as unknown as { db: { exec(s: string): void } }).db;
    db.exec("DROP TABLE inbox_replies");
    db.exec(`
      CREATE TABLE inbox_replies (
        id                 TEXT PRIMARY KEY,
        thread_key         TEXT NOT NULL,
        prospect_id        INTEGER NOT NULL,
        play_name          TEXT,
        from_email         TEXT NOT NULL,
        subject            TEXT,
        body               TEXT NOT NULL,
        received_at        TEXT NOT NULL,
        source_identity_id TEXT,
        thread_id          TEXT,
        message_id         TEXT,
        created_at         TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
    db.exec(`
      INSERT INTO inbox_replies (id, thread_key, prospect_id, from_email, body, received_at)
      VALUES ('legacy-1', 't1', 7, 'old@prospect.example', 'hi', '2026-06-01T00:00:00.000Z')`);
    db.exec("PRAGMA user_version = 0");
    ledger.close();

    adoptLedgerBunRelease(dbPath);
    ledger = new Ledger(dbPath); // migrate() adds the column
    const rows = ledger.listInboxRepliesForProspect(7);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBeNull();
    // And new writes can set it.
    record({ id: "msg-new", kind: "unsubscribe" });
    expect(ledger.listInboxRepliesForProspect(1)[0]!.kind).toBe("unsubscribe");
  });
});

describe("contactSuppressionFor", () => {
  it("suppresses the matched prospect when an opt-out comes from an alternate address", () => {
    const id = ledger.upsertProspect({ email: "primary@example.org" });
    record({ prospectId: id, fromEmail: "alternate@example.org", kind: "unsubscribe" });
    expect(ledger.contactSuppressionFor("primary@example.org")?.kind).toBe("unsubscribe");
  });
  it("returns the newest unsubscribe / dead-mailbox verdict for an address", () => {
    record({ kind: "auto" }); // temporary OOO never suppresses
    expect(ledger.contactSuppressionFor("jane@prospect.example")).toBeNull();

    record({ id: "msg-2", kind: "unsubscribe", receivedAt: "2026-08-26T10:00:00.000Z" });
    const hit = ledger.contactSuppressionFor("Jane@Prospect.example"); // canonicalized lookup
    expect(hit).toMatchObject({ kind: "unsubscribe", received_at: "2026-08-26T10:00:00.000Z" });
  });

  it("treats a dead-mailbox autoresponder as a do-not-send", () => {
    record({ kind: "auto_permanent" });
    expect(ledger.contactSuppressionFor("jane@prospect.example")?.kind).toBe("auto_permanent");
  });

  it("human replies never suppress", () => {
    record({ kind: "human" });
    record({ id: "msg-2" }); // NULL kind (legacy): also human
    expect(ledger.contactSuppressionFor("jane@prospect.example")).toBeNull();
  });

  // Issue #666, follow-up to #663/#665: the queue-expiration fix closed the
  // re-enrollment gap, but this final dispatch-time backstop still filtered
  // only `kind`. A reply that reply-classify.ts's phrase-based UNSUBSCRIBE_RE
  // missed (kind stays 'human') but the sentiment triage (issue #480)
  // correctly labels intent = 'unsubscribe' must still veto here. Every
  // send path funnels through dispatchEmail's contactSuppressionFor call.
  it("suppresses on an intent-only unsubscribe even when kind stayed 'human'", () => {
    record({ kind: "human", receivedAt: "2026-08-27T09:00:00.000Z" });
    ledger.setInboxReplyIntent("msg-1", "unsubscribe", "asked to be removed");
    expect(ledger.contactSuppressionFor("jane@prospect.example")).toMatchObject({
      kind: "unsubscribe",
      received_at: "2026-08-27T09:00:00.000Z",
    });
  });

  it("ordinary human replies with a non-unsubscribe intent still do not suppress", () => {
    record({ kind: "human" });
    ledger.setInboxReplyIntent("msg-1", "not_now", "declined, no removal request");
    expect(ledger.contactSuppressionFor("jane@prospect.example")).toBeNull();
  });

  it("a pre-#480 ledger without the intent column still suppresses on kind alone", () => {
    // Simulate a legacy install: drop the intent column entirely, leaving
    // only kind. The dispatch-time check must not throw or silently bypass
    // suppression when the optional column is missing.
    const db = (ledger as unknown as { db: { exec(s: string): void } }).db;
    db.exec("DROP TABLE inbox_replies");
    db.exec(`
      CREATE TABLE inbox_replies (
        id                 TEXT PRIMARY KEY,
        thread_key         TEXT NOT NULL,
        prospect_id        INTEGER NOT NULL,
        play_name          TEXT,
        from_email         TEXT NOT NULL,
        subject            TEXT,
        body               TEXT NOT NULL,
        received_at        TEXT NOT NULL,
        source_identity_id TEXT,
        thread_id          TEXT,
        message_id         TEXT,
        kind               TEXT,
        created_at         TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
    db.exec(`
      INSERT INTO inbox_replies (id, thread_key, prospect_id, from_email, body, received_at, kind)
      VALUES ('legacy-1', 't1', 9, 'legacy@prospect.example', 'remove me', '2026-06-01T00:00:00.000Z', 'unsubscribe')`);
    expect(ledger.contactSuppressionFor("legacy@prospect.example")?.kind).toBe("unsubscribe");
  });
});

describe("inbox_replies.intent (issue #480)", () => {
  it("defaults to NULL and can be set independently of kind", () => {
    record({ kind: "human" });
    expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBeNull();
    ledger.setInboxReplyIntent("msg-1", "interested", "asked about pricing tiers");
    const row = ledger.listInboxRepliesForProspect(1)[0]!;
    expect(row.intent).toBe("interested");
    expect(row.intent_reason).toBe("asked about pricing tiers");
    // kind is untouched by the intent write. The two classifiers are independent.
    expect(row.kind).toBe("human");
  });

  it("a bare 'not interested' stays kind: human AND classifies as a decline", () => {
    // classifyReply (reply-classify.ts) keeps a soft no as `human`. Only an
    // explicit removal request promotes to `unsubscribe`. The intent
    // classifier is the layer that tells declines apart from interest.
    record({ kind: "human", body: "Thanks, but not interested right now." });
    ledger.setInboxReplyIntent("msg-1", "not_now", "declined, no explicit removal request");
    const row = ledger.listInboxRepliesForProspect(1)[0]!;
    expect(row.kind).toBe("human");
    expect(row.intent).toBe("not_now");
  });

  it("listInboxReplyIntents bulk-reads by id and is empty-safe", () => {
    expect(ledger.listInboxReplyIntents([])).toEqual(new Map());
    record({ kind: "human" });
    record({ id: "msg-2", kind: "human" });
    ledger.setInboxReplyIntent("msg-1", "interested", "r1");
    const out = ledger.listInboxReplyIntents(["msg-1", "msg-2", "msg-nonexistent"]);
    expect(out.get("msg-1")).toMatchObject({ intent: "interested", intentReason: "r1" });
    expect(out.get("msg-2")).toMatchObject({
      intent: null,
      intentReason: null,
      intentReview: false,
    });
    expect(out.has("msg-nonexistent")).toBe(false);
  });

  it("a triage failure leaves intent NULL without losing the reply", () => {
    // Simulates the best-effort path in pollInboxReplies: recordInboxReply
    // always runs; setInboxReplyIntent is skipped entirely on a triage error.
    record({ kind: "human" });
    expect(ledger.listInboxRepliesForProspect(1)).toHaveLength(1);
    expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBeNull();
  });

  // Round-1 correction (#558): claimInboxReplyForTriage replaces a bare
  // re-check of `intent` with an atomic UPDATE ... WHERE intent IS NULL, so
  // two overlapping pollInboxReplies() calls (background scheduler tick +
  // manual `cadence advance`) racing the same freshly-inserted row can't both
  // trigger a paid triageEmails() call.
  it("claimInboxReplyForTriage: only one of two concurrent callers wins the claim", () => {
    record({ kind: "human" });
    expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(true);
    // A second caller observing the same still-in-flight row must lose.
    expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(false);
    // The pending marker is bookkeeping, not a category: readers see NULL
    // (#559), while the row stays unclaimable and out of the backfill set.
    expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBeNull();
    expect(ledger.listInboxReplyIntents(["msg-1"]).get("msg-1")?.intent).toBeNull();
    expect(ledger.listUntriagedHumanReplies()).toEqual([]);
  });

  it("claimInboxReplyForTriage: a failed triage releases the claim so a later poll can retry", () => {
    record({ kind: "human" });
    expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(true);
    // Winner's triage call fails. It releases the claim back to NULL.
    ledger.setInboxReplyIntent("msg-1", null, null);
    expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBeNull();
    // A later poll can now claim and succeed.
    expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(true);
    ledger.setInboxReplyIntent("msg-1", "interested", "r");
    expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBe("interested");
  });

  it("claimInboxReplyForTriage: never re-claims a row that already has a real classification", () => {
    record({ kind: "human" });
    ledger.setInboxReplyIntent("msg-1", "not_now", "declined");
    expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(false);
    expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBe("not_now");
  });

  // Round-2 correction (#558, this round): every other claim-marker in
  // ledger.ts pairs its atomic claim with a sweepStale* recovery so a crash
  // between the claim and the release doesn't strand the marker forever.
  // claimInboxReplyForTriage had none. A process death mid-triage left
  // '__triage_pending__' on the row permanently (unclaimable, unclassified,
  // and visible to every intent reader). sweepStaleInboxReplyTriage is the
  // cold-boot recovery, called once from apps/server/src/bin.ts like the
  // other sweeps.
  describe("sweepStaleInboxReplyTriage", () => {
    it("resets a stranded __triage_pending__ claim back to NULL", () => {
      record({ kind: "human" });
      expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(true);
      // Still claimed (a second claim loses) even though readers report NULL.
      expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(false);
      // Simulate a crash: nobody calls setInboxReplyIntent to release it.
      expect(ledger.sweepStaleInboxReplyTriage()).toBe(1);
      expect(ledger.listInboxRepliesForProspect(1)[0]!.intent).toBeNull();
      // The row is claimable again after the sweep.
      expect(ledger.claimInboxReplyForTriage("msg-1")).toBe(true);
    });

    it("never touches rows with a real classification or no claim at all", () => {
      record({ kind: "human" });
      record({ id: "msg-2", kind: "human" });
      ledger.setInboxReplyIntent("msg-1", "interested", "r");
      // msg-2 is left with intent NULL (no claim in flight).
      expect(ledger.sweepStaleInboxReplyTriage()).toBe(0);
      const rows = ledger.listInboxRepliesForProspect(1);
      expect(rows.find((r) => r.id === "msg-1")!.intent).toBe("interested");
      expect(rows.find((r) => r.id === "msg-2")!.intent).toBeNull();
    });

    it("is a no-op on an empty table", () => {
      expect(ledger.sweepStaleInboxReplyTriage()).toBe(0);
    });
  });

  it("listUntriagedHumanReplies finds human replies with no intent yet, oldest first", () => {
    record({ id: "msg-1", kind: "human", receivedAt: "2026-08-20T00:00:00.000Z" });
    record({ id: "msg-2", kind: "human", receivedAt: "2026-08-25T00:00:00.000Z" });
    record({ id: "msg-3", kind: "auto" }); // never human: excluded
    ledger.setInboxReplyIntent("msg-2", "interested", "already triaged");

    const untriaged = ledger.listUntriagedHumanReplies();
    expect(untriaged.map((r) => r.id)).toEqual(["msg-1"]);
  });

  it("listUntriagedHumanReplies includes pre-v23 NULL-kind rows (they read as human)", () => {
    record({ id: "msg-legacy" }); // no kind arg → NULL
    expect(ledger.listUntriagedHumanReplies().map((r) => r.id)).toEqual(["msg-legacy"]);
  });
});

describe("conversation archive", () => {
  it("persists across reopen and restores without deleting messages or drafts", () => {
    record();
    ledger.upsertInboxDraft({
      threadKey: "thread-1",
      inboundEmailId: "msg-1",
      toEmail: "jane@prospect.example",
      subject: "reply",
      identityId: null,
      body: "saved draft",
    });
    expect(ledger.archiveInboxConversation(1, ["msg-1"])).toBe("archived");
    ledger.close();
    ledger = new Ledger(dbPath);
    expect(ledger.listInboxArchives().has(1)).toBe(true);
    expect(ledger.getInboxThreads().get("thread-1")?.draftBody).toBe("saved draft");
    ledger.restoreInboxConversation(1);
    expect(ledger.listInboxArchives().has(1)).toBe(false);
    expect(ledger.listInboxRepliesForProspect(1)).toHaveLength(1);
  });
  it("only reopens for a newly inserted inbound, including older timestamps on a different thread", () => {
    record();
    ledger.archiveInboxConversation(1, ["msg-1"]);
    record();
    ledger.setInboxReplyIntent("msg-1", "interested", "test");
    ledger.recordInboxSent({
      threadKey: "thread-1",
      toEmail: "jane@prospect.example",
      subject: "reply",
      body: "sent",
      identityId: null,
      requestId: null,
    });
    expect(ledger.listInboxArchives().has(1)).toBe(true);
    record({ id: "msg-2", threadKey: "thread-2", receivedAt: "2026-08-24T22:00:00.000Z" });
    expect(ledger.listInboxArchives().has(1)).toBe(false);
    expect(ledger.listInboxRepliesForProspect(1)).toHaveLength(2);
  });
  it("rejects an archive based on stale messages and does not affect another prospect", () => {
    record();
    record({ id: "other", prospectId: 2 });
    ledger.archiveInboxConversation(2, ["other"]);
    record({ id: "msg-2" });
    expect(ledger.archiveInboxConversation(1, ["msg-1"])).toBe("stale");
    expect(ledger.listInboxArchives().has(1)).toBe(false);
    expect(ledger.listInboxArchives().has(2)).toBe(true);
    expect(ledger.archiveInboxConversation(1, ["msg-1", "msg-2"])).toBe("archived");
    expect(ledger.archiveInboxConversation(999, ["missing"])).toBe("missing");
  });
});

describe("auto-reply readings (v22)", () => {
  it("a re-read escalates a stored auto row to auto_permanent, never the other way", () => {
    record({ kind: "auto" });
    record({ kind: "auto_permanent" });
    expect(ledger.listInboxRepliesForProspect(1)[0]!.kind).toBe("auto_permanent");
    record({ kind: "auto" });
    expect(ledger.listInboxRepliesForProspect(1)[0]!.kind).toBe("auto_permanent");
  });

  it("stores the reason, date and successor, and escalates a model-found departure", () => {
    record({ kind: "auto" });
    expect(ledger.getInboxReplyAutoClassification("msg-1")).toBeNull();
    ledger.setInboxReplyAutoClassification("msg-1", {
      reason: "left_company",
      returnDate: null,
      successor: { name: "Lee Park", email: "lee@prospect.example", queueId: 7 },
      escalate: true,
    });
    expect(ledger.getInboxReplyAutoClassification("msg-1")).toEqual({
      reason: "left_company",
      returnDate: null,
      successor: { name: "Lee Park", email: "lee@prospect.example", queueId: 7 },
    });
    expect(ledger.listInboxRepliesForProspect(1)[0]!.kind).toBe("auto_permanent");
    expect(ledger.contactSuppressionFor("jane@prospect.example")?.kind).toBe("auto_permanent");
    expect(ledger.listInboxReplyAutoClassifications(["msg-1", "nope"]).size).toBe(1);
    expect(ledger.listAutoRepliesSince("2026-08-01T00:00:00.000Z").map((r) => r.id)).toEqual([
      "msg-1",
    ]);
    expect(ledger.listAutoRepliesSince("2026-09-01T00:00:00.000Z")).toEqual([]);
  });
});

describe("holdCadence", () => {
  it("moves next_due_at and held_until only later", () => {
    const prospectId = ledger.upsertProspect({ name: "Pat", email: "pat@x.com", source: "t" });
    ledger.enrollCadence({ prospectId, playName: "p", nextDueAt: "2026-11-06T09:00:00.000Z" });
    const hold = (until: string, returnDate: string | null) =>
      ledger.holdCadence({ prospectId, playName: "p", until, reason: "out-of-office", returnDate });

    expect(hold("2026-12-16T00:00:00.000Z", "2026-12-14")).toBe(true);
    const after = () => {
      const c = ledger.getCadence(prospectId, "p")!;
      return [c.next_due_at, c.held_until, c.return_date];
    };
    expect(after()).toEqual(["2026-12-16T00:00:00.000Z", "2026-12-16T00:00:00.000Z", "2026-12-14"]);
    hold("2026-11-20T00:00:00.000Z", "2026-11-18");
    expect(after()).toEqual(["2026-12-16T00:00:00.000Z", "2026-12-16T00:00:00.000Z", "2026-12-14"]);
    // A stopped cadence is never held.
    ledger.setCadenceStatus({ prospectId, playName: "p", status: "bounced" });
    expect(hold("2027-01-01T00:00:00.000Z", null)).toBe(false);
    // Enrolled again, the sequence starts without the old hold or badge.
    ledger.setCadenceHoldReason({ prospectId, playName: "p", reason: "left-company" });
    ledger.enrollCadence({ prospectId, playName: "p", nextDueAt: "2027-02-01T09:00:00.000Z" });
    const again = ledger.getCadence(prospectId, "p")!;
    expect([again.status, again.held_until, again.hold_reason]).toEqual(["active", null, null]);
  });
});
