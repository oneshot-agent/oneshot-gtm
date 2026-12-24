import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { adoptLedgerBunRelease, Ledger } from "../src/ledger.ts";
import { LEDGER_SCHEMA_VERSION } from "../src/ledger-schema.ts";
import { callsOf, DEFAULT_CALL_HOLD_DAYS } from "../src/config.ts";
import {
  CALL_CONVERSATION_OUTCOMES,
  CALL_OUTCOMES,
  isCallConversation,
} from "@oneshot-gtm/shared-types";
import { callReplyIntent, offerSnapshotRef } from "../src/ledger-calls.ts";
import { isProspectOptedOut } from "../src/contact-optout.ts";

const phone = (n: number) => `+1512653${String(1000 + n)}`;
/** The three confirmed-note columns of a call, as stored. */
const storedNotes = (db: Database, callId: number) =>
  db.query("SELECT objection, current_process, next_step FROM calls WHERE id = ?").get(callId);
/** An offer as a brief keeps it (`CallOfferSnapshot`), with its ref. */
const shownOffer = (offer: string, evidence: string[]) => {
  const snapshot = {
    key: "0123456789abcdef",
    offer,
    steps: "pull the list, call each owner",
    return: "deals back in the pipeline",
    evidence,
  };
  return { ...snapshot, ref: offerSnapshotRef(snapshot) };
};
const score = (total: number) => ({
  version: "heuristic-v2" as const,
  total,
  components: {
    personFit: 0,
    accountFit: 0,
    intentStrength: 0,
    timingFreshness: 0,
    signalConfidence: 0,
    contactability: 0,
  },
  reasons: [],
  finder: "p",
  scoredAt: "2026-11-01T00:00:00Z",
});

describe("callsOf", () => {
  it("is off with the defaults when unset", () => {
    expect(callsOf({})).toEqual({
      enabled: false,
      cadenceStep: null,
      window: { start: "09:00", end: "17:00", weekdays: true },
      // A wallet and verified number are checked when dialing.
      bridge: { provider: "oneshot", record: "ask", maxMinutes: 10 },
      scriptStyle: "split",
      scriptArms: ["dos", "pbo", "context", "value", "question", "callout"],
    });
  });

  it("records only on a press unless set to always or off; the legacy true asks", () => {
    const mode = (record: unknown) =>
      callsOf({ calls: { bridge: { provider: "twilio", record } } }).bridge?.record;
    expect([mode("always"), mode("ask"), mode(true), mode(false), mode("yes")]).toEqual([
      "always",
      "ask",
      "ask",
      false,
      "ask",
    ]);
  });

  it("reads a full config and fills holdDays", () => {
    expect(
      callsOf({
        calls: {
          enabled: true,
          cadenceStep: { position: 3, delayDays: 2 },
          window: { start: "10:00", end: "16:30", weekdays: false },
          bridge: { provider: "twilio", record: false, transcriptionServiceSid: " GA1 " },
        },
      }),
    ).toEqual({
      enabled: true,
      cadenceStep: { position: 3, delayDays: 2, holdDays: DEFAULT_CALL_HOLD_DAYS },
      window: { start: "10:00", end: "16:30", weekdays: false },
      bridge: { provider: "oneshot", record: false, maxMinutes: 10 },
      scriptStyle: "split",
      scriptArms: ["dos", "pbo", "context", "value", "question", "callout"],
    });
  });

  it("resolves scriptStyle and deduplicates scriptArms", () => {
    expect(
      callsOf({
        calls: {
          enabled: true,
          scriptStyle: "dos",
          scriptArms: ["dos", "pbo", "dos", "bogus"],
        },
      }),
    ).toMatchObject({
      scriptStyle: "dos",
      scriptArms: ["dos", "pbo"],
    });
    expect(callsOf({ calls: { scriptStyle: "unknown", scriptArms: ["bad"] } })).toMatchObject({
      scriptStyle: "split",
      scriptArms: ["dos", "pbo", "context", "value", "question", "callout"],
    });
  });

  it("accepts a OneShot call limit of one to sixty whole minutes", () => {
    const limit = (maxMinutes: unknown) =>
      callsOf({ calls: { bridge: { provider: "oneshot", maxMinutes } } }).bridge?.maxMinutes;
    expect([1, 60, 0, 61, 2.5, "12"].map(limit)).toEqual([1, 60, 10, 10, 10, 10]);
  });

  it("drops what it cannot use", () => {
    const out = callsOf({
      calls: {
        enabled: "yes",
        cadenceStep: { position: 1, delayDays: 2 },
        window: { start: "17:00", end: "09:00" },
        bridge: { provider: "other" },
      },
    });
    expect(out.enabled).toBe(false);
    expect(out.cadenceStep).toBeNull();
    expect(out.window).toEqual({ start: "09:00", end: "17:00", weekdays: true });
    expect(out.bridge).toBeNull();
    expect(callsOf({ calls: { enabled: true, bridge: null } }).bridge).toBeNull();
  });

  it("drops a step delay past a year and falls back from a hold past one", () => {
    const step = (cadenceStep: Record<string, number>) =>
      callsOf({ calls: { enabled: true, cadenceStep } }).cadenceStep;
    expect(step({ position: 3, delayDays: 365, holdDays: 365 })).toEqual({
      position: 3,
      delayDays: 365,
      holdDays: 365,
    });
    expect(step({ position: 3, delayDays: 366 })).toBeNull();
    expect(step({ position: 3, delayDays: 2, holdDays: 1e9 })?.holdDays).toBe(
      DEFAULT_CALL_HOLD_DAYS,
    );
  });
});

describe("callReplyIntent", () => {
  it("maps outcomes onto the reply labels where they mean the same", () => {
    expect(callReplyIntent("interested")).toBe("interested");
    expect(callReplyIntent("meeting_booked")).toBe("meeting");
    expect(callReplyIntent("not_now")).toBe("not_now");
    expect(callReplyIntent("not_interested")).toBe("not_interested");
    expect(callReplyIntent("wrong_person")).toBe("wrong_person");
    expect(callReplyIntent("do_not_contact")).toBe("unsubscribe");
    expect(callReplyIntent("no_answer")).toBeNull();
  });
});

describe("migration v27", () => {
  let dbPath: string;
  beforeEach(() => {
    dbPath = join(tmpdir(), `oneshot-gtm-test-calls-${Date.now()}-${Math.random()}.sqlite`);
  });
  afterEach(() => {
    for (const s of ["", "-wal", "-shm"]) rmSync(`${dbPath}${s}`, { force: true });
  });

  it("adds the calls and call_briefs tables to a v26 ledger", () => {
    new Ledger(dbPath).close();
    const raw = new Database(dbPath);
    raw.exec("DROP TABLE calls; DROP TABLE call_briefs; PRAGMA user_version = 26");
    raw.close();
    adoptLedgerBunRelease(dbPath);
    new Ledger(dbPath).close();
    const db = new Database(dbPath);
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
        LEDGER_SCHEMA_VERSION,
      );
      const cols = (db.query("PRAGMA table_info(calls)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).toEqual(
        expect.arrayContaining([
          "id",
          "prospect_id",
          "play_name",
          "started_at",
          "duration_sec",
          "outcome",
          "note",
          "provider",
          "call_ref",
          "recording_ref",
          "transcript_status",
          "transcript_json",
          "summary_json",
          "created_at",
        ]),
      );
      expect(db.query("SELECT 1 FROM sqlite_master WHERE name='call_briefs'").get()).toBeTruthy();
    } finally {
      db.close();
    }
  });
});

describe("migration v69", () => {
  let dbPath: string;
  beforeEach(() => {
    dbPath = join(tmpdir(), `oneshot-gtm-test-calls-${Date.now()}-${Math.random()}.sqlite`);
  });
  afterEach(() => {
    for (const s of ["", "-wal", "-shm"]) rmSync(`${dbPath}${s}`, { force: true });
  });

  it("adds the offer and confirmed-note columns to a v68 ledger and keeps its calls", () => {
    const added = ["offer_key", "offer_json", "objection", "current_process", "next_step"];
    const before = new Ledger(dbPath);
    const prospectId = before.upsertProspect({ name: "A", email: "a@acme.test" });
    before.insertCall({ prospectId, startedAt: "2026-11-01T10:00:00Z", outcome: "interested" });
    before.close();
    const raw = new Database(dbPath);
    raw.exec("DROP TRIGGER calls_refuse_notes_without_conversation; DROP TABLE call_offers_shown");
    for (const column of added) raw.exec(`ALTER TABLE calls DROP COLUMN ${column}`);
    raw.exec("PRAGMA user_version = 68");
    raw.close();
    adoptLedgerBunRelease(dbPath);
    const ledger = new Ledger(dbPath);
    try {
      expect(ledger.listCallsForProspect(prospectId)).toMatchObject([{ outcome: "interested" }]);
      expect(ledger.listCallsForProspect(prospectId)[0]).not.toHaveProperty("offer");
    } finally {
      ledger.close();
    }
    const db = new Database(dbPath);
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
        LEDGER_SCHEMA_VERSION,
      );
      const cols = (db.query("PRAGMA table_info(calls)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).toEqual(expect.arrayContaining(added));
      const named = (name: string) =>
        db.query("SELECT type FROM sqlite_master WHERE name = ?").get(name);
      expect(named("call_offers_shown")).toEqual({ type: "table" });
      expect(named("calls_refuse_notes_without_conversation")).toEqual({ type: "trigger" });
      expect(named("calls_notes_need_conversation")).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("ledger calls", () => {
  let ledger: Ledger;
  beforeEach(() => {
    ledger = new Ledger(":memory:");
  });
  afterEach(() => ledger.close());

  it("only lets the owner adopt a live bridge and keeps its wallet out of the call view", () => {
    const prospectId = ledger.upsertProspect({ name: "One", email: "one@a.test" });
    const other = ledger.upsertProspect({ name: "Two", email: "two@a.test" });
    const nowIso = "2026-01-01T00:00:00.000Z";
    const member = "Owner@a.test";
    const key = ledger.reserveBridgeStart({ prospectId, member, nowIso })!;
    const row = {
      prospectId,
      member: member.toLowerCase(),
      startedAt: nowIso,
      provider: "oneshot" as const,
      bridgeStartKey: key,
      bridgeWallet: "0xABC",
      callRef: "bridge-1",
      status: "connected" as const,
    };
    expect(() => ledger.insertCall({ ...row, member: null })).toThrow(/reservation/);
    expect(() => ledger.insertCall({ ...row, prospectId: other })).toThrow(/reservation/);
    const id = ledger.insertCall(row);
    expect(ledger.claimBridgeCleanup(key, row.callRef, nowIso)).toBe(false);
    expect(ledger.getBridgedCall(id)?.bridgeWallet).toBe("0xabc");
    expect(ledger.getCall(id)).not.toHaveProperty("bridgeWallet");
    expect(ledger.hasPendingCallsFromOtherWallet("0xABC")).toBe(false);
    expect(ledger.hasPendingCallsFromOtherWallet("0xdef")).toBe(true);
    ledger.updateBridgedCall(id, { status: "ended", transcriptStatus: "pending" });
    expect(ledger.hasPendingCallsFromOtherWallet("0xdef")).toBe(true);
    ledger.markRecordingDiscard(id);
    expect(ledger.hasPendingCallsFromOtherWallet("0xdef")).toBe(true);
    ledger.finishRecordingDiscard(id);
    expect(ledger.hasPendingCallsFromOtherWallet("0xdef")).toBe(false);
  });

  it("phoneForCall reads the prospect's phone, then the queue row's payload phone", () => {
    const own = ledger.upsertProspect({ name: "Own", email: "own@a.test", phone: "+15126531187" });
    expect(ledger.phoneForCall(own).phone).toBe("+15126531187");
    const queued = ledger.upsertProspect({ name: "Queued", email: "q@a.test" });
    const qid = ledger.enqueueTarget({
      playName: "p",
      payload: { email: "q@a.test", phone: "(512) 653-1187" },
      dedupeKey: "q",
      source: "s",
    })!;
    // Matched by email before the row is linked to the prospect.
    expect(ledger.phoneForCall(queued)).toEqual({
      phone: "+15126531187",
      raw: "(512) 653-1187",
      queueId: qid,
    });
    ledger.setQueueProspectId(qid, queued);
    expect(ledger.phoneForCall(queued).queueId).toBe(qid);
    const junk = ledger.upsertProspect({ name: "Junk", email: "j@a.test", phone: "n/a" });
    expect(ledger.phoneForCall(junk).phone).toBeNull();
  });

  it("never offers a number a call was logged wrong_number on", () => {
    const id = ledger.upsertProspect({ name: "W", email: "w@a.test", phone: "+15126531187" });
    ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      outcome: "wrong_number",
      phone: "+15126531187",
    });
    expect(ledger.phoneForCall(id).phone).toBeNull();
  });

  it("a call logged do_not_contact blocks every channel", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@a.test", phone: "+15126531187" });
    expect(ledger.callAllowed(id)).toBe(true);
    ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      outcome: "do_not_contact",
    });
    expect(ledger.callAllowed(id)).toBe(false);
    expect(isProspectOptedOut((ledger as unknown as { db: Database }).db, id)).toBe(true);
  });

  it("a cadence stopped as do-not-contact blocks the call, alone and in a batch", () => {
    const id = ledger.upsertProspect({ name: "S", email: "s@a.test", phone: "+15126531187" });
    const other = ledger.upsertProspect({ name: "T", email: "t@a.test", phone: "+15126531188" });
    const db = (ledger as unknown as { db: Database }).db;
    db.prepare(
      `INSERT INTO cadence_state (prospect_id, play_name, status, stop_reason, current_step, enrolled_at)
       VALUES (?, 'p', 'stopped', 'do_not_contact', 0, datetime('now'))`,
    ).run(id);
    expect(ledger.callAllowed(id)).toBe(false);
    expect([...ledger.callAllowedIds([id, other])]).toEqual([other]);
  });

  it("lists calls newest first and the last call per prospect", () => {
    const id = ledger.upsertProspect({ name: "L", email: "l@a.test" });
    ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-01T10:00:00.000Z",
      outcome: "no_answer",
    });
    const second = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-02T10:00:00.000Z",
      outcome: "voicemail",
      note: "left a message",
    });
    const calls = ledger.listCallsForProspect(id);
    expect(calls.map((c) => c.outcome)).toEqual(["voicemail", "no_answer"]);
    expect(calls[0]).toMatchObject({ id: second, provider: "tel", transcriptStatus: "none" });
    expect(ledger.lastCallsFor([id]).get(id)).toEqual({
      outcome: "voicemail",
      at: "2026-11-02T10:00:00.000Z",
    });
  });

  it("caches an on-demand brief per prospect", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    expect(ledger.getCallBrief(id)).toBeNull();
    const brief = {
      opener: "o",
      offer: "x",
      questions: [],
      objections: [],
      voicemail: "v",
      gatekeeper: null,
    };
    ledger.saveCallBrief({ prospectId: id, playName: null, brief });
    ledger.saveCallBrief({ prospectId: id, playName: "p", brief: { ...brief, offer: "y" } });
    expect(ledger.getCallBrief(id)).toMatchObject({ playName: "p", brief: { offer: "y" } });
  });

  it("keeps the offer a call was made with, whole, and shows its key and text", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const offer = shownOffer("Reopen stalled deals", ["12 deals went quiet in Q3"]);
    const made = ledger.insertCall({ prospectId: id, startedAt: "2026-11-01T10:00:00Z", offer });
    expect(ledger.getCall(made)!.offer).toEqual({ key: offer.key, offer: offer.offer });
    expect(ledger.getCallOffer(made)).toEqual(offer);
    // Logging an outcome never touches it.
    ledger.setCallOutcome({ id: made, prospectId: id, outcome: "interested" });
    expect(ledger.getCallOffer(made)).toEqual(offer);
    const none = ledger.insertCall({ prospectId: id, startedAt: "2026-11-02T10:00:00Z" });
    expect(ledger.getCall(none)).not.toHaveProperty("offer");
    expect(ledger.getCallOffer(none)).toBeNull();
    // An offer that was only the one in force at logging says so, in the view too.
    const guessed = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-03T10:00:00Z",
      offer: { ...offer, unverified: true },
    });
    expect(ledger.getCallOffer(guessed)).toEqual({ ...offer, unverified: true });
    expect(ledger.getCall(guessed)!.offer).toEqual({
      key: offer.key,
      offer: offer.offer,
      unverified: true,
    });
  });

  it("a fitted offer's ref covers its fit, and the shown copy keeps it", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const plain = shownOffer("Reopen stalled deals", ["12 deals went quiet in Q3"]);
    // An unfitted snapshot's ref is the hash it always was.
    expect(plain.ref).toBe(
      createHash("sha256")
        .update(JSON.stringify([plain.key, plain.offer, plain.steps, plain.return, plain.evidence]))
        .digest("hex")
        .slice(0, 16),
    );
    const { ref: _ref, ...base } = plain;
    const fit = {
      named: { id: "stalled-deals", version: 1 },
      value: "could bring back deals lost to timing",
      stall: "the quarterly review may have lapsed",
      verify: "reopened deals, counted against an agreed definition",
      terms: "A four-week pilot at $2,000.",
      hypotheses: ["nobody owns a deal once it goes quiet"],
    };
    const fitted = (over: Partial<typeof fit> = {}) => {
      const snapshot = { ...base, ...fit, ...over };
      return { ...snapshot, ref: offerSnapshotRef(snapshot) };
    };
    // The same offer under the same key: each difference in the fit is another snapshot.
    const variants = [
      fitted(),
      fitted({ named: { id: "stalled-deals", version: 2 } }),
      fitted({ value: "could bring back last year's lost deals" }),
      fitted({ stall: "the owner changed" }),
      fitted({ verify: "reopened deals per quarter" }),
      fitted({ terms: "Month to month." }),
      fitted({ hypotheses: [] }),
    ];
    expect(new Set([plain.ref, ...variants.map((v) => v.ref)]).size).toBe(variants.length + 1);
    variants.forEach((offer, day) =>
      ledger.recordOfferShown({
        prospectId: id,
        playName: "p",
        offer,
        shownAt: new Date(Date.UTC(2026, 10, day + 1)).toISOString(),
      }),
    );
    // Read back by ref with every fitted field, long after a later brief replaced it.
    expect(ledger.offerShown({ prospectId: id, ref: variants[0]!.ref })).toEqual(variants[0]);
    expect(ledger.offerShown({ prospectId: id, ref: variants[1]!.ref })?.named).toEqual({
      id: "stalled-deals",
      version: 2,
    });
    // A call made with it keeps the same snapshot, ref included.
    const call = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-03T10:00:00Z",
      offer: variants[0]!,
    });
    expect(ledger.getCallOffer(call)).toEqual(variants[0]);
  });

  it("keeps each offer a brief showed, found by its ref, else the latest under its key", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const other = ledger.upsertProspect({ name: "C", email: "c@a.test" });
    const first = shownOffer("Reopen stalled deals", ["12 deals went quiet in Q3"]);
    // The same offer, read with other evidence: its own ref under the same key.
    const second = shownOffer("Reopen stalled deals", ["9 deals went quiet in Q4"]);
    expect(second.key).toBe(first.key);
    expect(second.ref).not.toBe(first.ref);
    const show = (offer: typeof first, day: number, prospectId = id) =>
      ledger.recordOfferShown({
        prospectId,
        playName: "p",
        offer,
        shownAt: new Date(Date.UTC(2026, 10, day)).toISOString(),
      });
    show(first, 1);
    show(second, 2);
    expect(ledger.offerShown({ prospectId: id, ref: first.ref })).toEqual(first);
    expect(ledger.offerShown({ prospectId: id, ref: second.ref, key: first.key })).toEqual(second);
    expect(ledger.offerShown({ prospectId: id, key: first.key })).toEqual(second);
    // An unknown ref falls back to the key; shown again, the first is the latest.
    show(first, 3);
    expect(ledger.offerShown({ prospectId: id, ref: "f".repeat(16), key: first.key })).toEqual(
      first,
    );
    expect(ledger.offerShown({ prospectId: id, ref: "f".repeat(16) })).toBeNull();
    expect(ledger.offerShown({ prospectId: id })).toBeNull();
    // Another prospect's is never read.
    expect(ledger.offerShown({ prospectId: other, ref: first.ref, key: first.key })).toBeNull();
  });

  it("keeps the latest 20 offers shown per prospect", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const other = ledger.upsertProspect({ name: "C", email: "c@a.test" });
    const offers = Array.from({ length: 22 }, (_, i) => shownOffer(`Offer ${i}`, []));
    ledger.recordOfferShown({ prospectId: other, playName: null, offer: offers[0]! });
    for (const [i, offer] of offers.entries())
      ledger.recordOfferShown({
        prospectId: id,
        playName: "p",
        offer,
        shownAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      });
    const kept = offers.map((o) => ledger.offerShown({ prospectId: id, ref: o.ref }) != null);
    expect(kept).toEqual([false, false, ...Array.from({ length: 20 }, () => true)]);
    expect(ledger.offerShown({ prospectId: other, ref: offers[0]!.ref })).toEqual(offers[0]);
  });

  it("keeps confirmed notes only with an outcome where they spoke", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const notes = {
      objection: "They use a spreadsheet",
      currentProcess: "The owner checks it monthly",
      nextStep: "Send two examples",
    };
    const spoke = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-01T10:00:00Z",
      outcome: "not_now",
      ...notes,
    });
    expect(ledger.getCall(spoke)).toMatchObject(notes);
    // Absent keeps what is stored; a value replaces its own field.
    ledger.setCallOutcome({ id: spoke, prospectId: id, outcome: "interested", nextStep: "Call" });
    expect(ledger.getCall(spoke)).toMatchObject({ ...notes, nextStep: "Call" });
    // Null, or a blank, clears its own field and leaves the others.
    ledger.setCallOutcome({
      id: spoke,
      prospectId: id,
      outcome: "interested",
      objection: null,
      currentProcess: "  ",
    });
    const emptied = ledger.getCall(spoke)!;
    expect(emptied).toMatchObject({ nextStep: "Call" });
    expect(emptied).not.toHaveProperty("objection");
    expect(emptied).not.toHaveProperty("currentProcess");
    ledger.setCallOutcome({ id: spoke, prospectId: id, outcome: "interested", ...notes });
    // Nobody was reached after all: the notes go.
    ledger.setCallOutcome({ id: spoke, prospectId: id, outcome: "no_answer", objection: "x" });
    const cleared = ledger.getCall(spoke)!;
    for (const field of ["objection", "currentProcess", "nextStep"])
      expect(cleared).not.toHaveProperty(field);
    const missed = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-02T10:00:00Z",
      outcome: "voicemail",
      ...notes,
    });
    expect(ledger.getCall(missed)).not.toHaveProperty("objection");
  });

  it("the transcript's suggestion never fills the confirmed notes", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const call = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-01T10:00:00Z",
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
    });
    ledger.updateBridgedCall(call, {
      suggestion: {
        outcome: "interested",
        note: "n",
        commitments: [],
        findings: [{ label: "Concern", text: "Price", line: 0 }],
      },
    });
    ledger.setCallOutcome({ id: call, prospectId: id, outcome: "interested" });
    const view = ledger.getCall(call)!;
    expect(view.suggestion?.findings).toHaveLength(1);
    expect(view).not.toHaveProperty("objection");
  });

  it("writes no suggested note once the recording is discarded, and still the member's own", () => {
    const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
    const bridged = () =>
      ledger.insertCall({
        prospectId: id,
        startedAt: "2026-11-01T10:00:00Z",
        provider: "oneshot",
        callRef: `CA${Math.random()}`,
        status: "ended",
      });
    const save = (callId: number, nextStep: string | null = "Their own words") =>
      ledger.setCallOutcome({
        id: callId,
        prospectId: id,
        outcome: "interested",
        objection: "Read off the transcript",
        currentProcess: "Also from the transcript, edited",
        nextStep,
        suggestedNotes: ["objection", "currentProcess"],
      });
    // A recording still kept: the suggested fields are the member's to confirm.
    const kept = bridged();
    save(kept);
    expect(ledger.getCall(kept)).toMatchObject({ objection: "Read off the transcript" });
    // Deleted before the save arrives: only the field the member typed lands.
    const call = bridged();
    ledger.markRecordingDiscard(call);
    save(call);
    const view = ledger.getCall(call)!;
    expect(view).toMatchObject({ outcome: "interested", nextStep: "Their own words" });
    expect(view).not.toHaveProperty("objection");
    expect(view).not.toHaveProperty("currentProcess");
    // What was confirmed before the deletion stays: a fenced field counts as absent.
    ledger.markRecordingDiscard(kept);
    ledger.setCallOutcome({
      id: kept,
      prospectId: id,
      outcome: "interested",
      objection: "Another read of the transcript",
      currentProcess: null,
      suggestedNotes: ["objection", "currentProcess"],
    });
    expect(ledger.getCall(kept)).toMatchObject({
      objection: "Read off the transcript",
      currentProcess: "Also from the transcript, edited",
    });
    // Deletion finished: the same.
    ledger.finishRecordingDiscard(call);
    save(call, null);
    const after = ledger.getCall(call)!;
    expect(after).not.toHaveProperty("objection");
    expect(after).not.toHaveProperty("nextStep");
    // The free note is fenced the same way when it started from the suggestion.
    const noted = { id: call, prospectId: id, outcome: "interested" as const };
    ledger.setCallOutcome({ ...noted, note: "Read off the transcript", noteSuggested: true });
    expect(ledger.getCall(call)!.note).toBeNull();
    ledger.setCallOutcome({ ...noted, note: "Typed by the member" });
    expect(ledger.getCall(call)!.note).toBe("Typed by the member");
  });

  describe("a writer that does not know the confirmed notes", () => {
    const notes = { objection: "Price", currentProcess: "A spreadsheet", nextStep: "Send terms" };
    const empty = { objection: null, current_process: null, next_step: null };

    const REFUSED =
      "this call has confirmed notes: update the server to change it to an outcome where nobody spoke";

    it("is refused an outcome where nobody spoke: it neither erases them nor leaves them behind it", () => {
      const db = (ledger as unknown as { db: Database }).db;
      const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
      const spoke = { prospectId: id, startedAt: "2026-11-01T10:00:00Z", outcome: "interested" };
      const call = ledger.insertCall({ ...spoke, outcome: "interested", ...notes });
      // An older build corrects the outcome and knows nothing of the three columns.
      const older = db.prepare("UPDATE calls SET outcome = 'no_answer' WHERE id = ?");
      expect(() => older.run(call)).toThrow(REFUSED);
      expect(ledger.getCall(call)).toMatchObject({ outcome: "interested", ...notes });
      // A call with none is corrected as it always was.
      const bare = ledger.insertCall({ ...spoke, outcome: "interested" });
      older.run(bare);
      expect(ledger.getCall(bare)!.outcome).toBe("no_answer");
      // This build clears them in the statement that sets the outcome, and passes.
      expect(ledger.setCallOutcome({ id: call, prospectId: id, outcome: "no_answer" })).toBe(true);
      expect(ledger.getCall(call)!.outcome).toBe("no_answer");
      expect(storedNotes(db, call)).toEqual(empty);
    });

    it("is refused for exactly the outcomes isCallConversation says nobody spoke", () => {
      // The trigger's list was written by migration 69 from this constant.
      // Changing it needs a migration that rebuilds the trigger.
      expect(CALL_CONVERSATION_OUTCOMES).toEqual([
        "interested",
        "meeting_booked",
        "not_now",
        "not_interested",
        "do_not_contact",
      ]);
      const db = (ledger as unknown as { db: Database }).db;
      const id = ledger.upsertProspect({ name: "B", email: "b@a.test" });
      for (const outcome of [...CALL_OUTCOMES.map((o) => o.outcome), null]) {
        const call = ledger.insertCall({
          prospectId: id,
          startedAt: "2026-11-01T10:00:00Z",
          outcome: "interested",
          ...notes,
        });
        const write = () =>
          db.prepare("UPDATE calls SET outcome = ? WHERE id = ?").run(outcome, call);
        if (isCallConversation(outcome)) write();
        else expect(write, String(outcome)).toThrow(REFUSED);
        const kept = {
          objection: "Price",
          current_process: "A spreadsheet",
          next_step: "Send terms",
        };
        expect(storedNotes(db, call), String(outcome)).toEqual(kept);
        expect(ledger.getCall(call)!.outcome, String(outcome)).toBe(
          isCallConversation(outcome) ? outcome : "interested",
        );
      }
    });
  });

  describe("listCallCandidates", () => {
    it("gates opted-out, off-ICP, meeting-held and no-number people", () => {
      const ok = ledger.upsertProspect({ name: "Ok", email: "ok@a.test", phone: phone(1) });
      ledger.upsertProspect({ name: "No number", email: "none@a.test" });
      const offIcp = ledger.upsertProspect({ name: "Off", email: "off@a.test", phone: phone(2) });
      ledger.setProspectIcpVerdict(offIcp, "reject", "wrong role");
      const met = ledger.upsertProspect({ name: "Met", email: "met@a.test", phone: phone(3) });
      ledger.upsertMeeting({
        calendarId: "c",
        eventId: "e",
        status: "confirmed",
        prospectId: met,
        startsAt: "2026-11-01T10:00:00Z",
      });
      ledger.setMeetingOutcome({ calendarId: "c", eventId: "e", outcome: "held" });
      const dnc = ledger.upsertProspect({ name: "Dnc", email: "dnc@a.test", phone: phone(4) });
      ledger.insertCall({
        prospectId: dnc,
        startedAt: new Date().toISOString(),
        outcome: "do_not_contact",
      });
      const ids = ledger.listCallCandidates({ limit: 50 }).map((c) => c.prospectId);
      expect(ids).toEqual([ok]);
    });

    it("ranks a positive reply, then LinkedIn connected, then a live cadence by priority, then the rest", () => {
      const rest = ledger.upsertProspect({ name: "Rest", email: "r@a.test", phone: phone(1) });
      const low = ledger.upsertProspect({ name: "Low", email: "low@a.test", phone: phone(2) });
      const high = ledger.upsertProspect({ name: "High", email: "high@a.test", phone: phone(3) });
      const connected = ledger.upsertProspect({ name: "Con", email: "c@a.test", phone: phone(4) });
      const replied = ledger.upsertProspect({ name: "Rep", email: "rep@a.test", phone: phone(5) });
      for (const [id, total] of [
        [low, 20],
        [high, 80],
      ] as const) {
        const q = ledger.enqueueTarget({
          playName: "p",
          payload: {},
          dedupeKey: `k${id}`,
          source: "s",
          priority: score(total),
        })!;
        ledger.enrollCadence({
          prospectId: id,
          playName: "p",
          nextDueAt: new Date(Date.now() + 86_400_000).toISOString(),
          queueId: q,
        });
      }
      ledger.recordSequenceEvent({
        prospectId: connected,
        playName: "p",
        stepIndex: 0,
        channel: "linkedin",
        status: "sent",
        metadata: { kind: "linkedin_invite", acceptedAt: "2026-11-01T00:00:00Z" },
      });
      ledger.recordInboxReply({
        id: "r1",
        threadKey: "t",
        prospectId: replied,
        fromEmail: "rep@a.test",
        body: "sounds good",
        receivedAt: "2026-11-01T00:00:00Z",
      });
      ledger.setInboxReplyIntent("r1", "interested", null);
      const rows = ledger.listCallCandidates({ limit: 50 });
      expect(rows.map((r) => r.prospectId)).toEqual([replied, connected, high, low, rest]);
      expect(rows.map((r) => r.tier)).toEqual([1, 2, 3, 3, 4]);
      expect(rows[0]!.replyIntent).toBe("interested");
      expect(rows[2]).toMatchObject({ priority: 80, playName: "p" });
      // Excluded ids (the due section's) are left out.
      expect(
        ledger.listCallCandidates({ limit: 50, excludeProspectIds: [replied] })[0]!.prospectId,
      ).toBe(connected);
    });
  });
});

describe("ledger calls: review fixes", () => {
  let ledger: Ledger;
  beforeEach(() => {
    ledger = new Ledger(":memory:");
  });
  afterEach(() => ledger.close());

  it("the email send backstop refuses a person who said do not contact on a call", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@a.test" });
    expect(ledger.contactSuppressionFor("d@a.test")).toBeNull();
    ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-17T10:00:00.000Z",
      outcome: "no_answer",
    });
    expect(ledger.contactSuppressionFor("d@a.test")).toBeNull();
    ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-17T11:00:00.000Z",
      outcome: "do_not_contact",
    });
    expect(ledger.contactSuppressionFor("D@A.test")).toEqual({
      kind: "unsubscribe",
      received_at: "2026-11-17T11:00:00.000Z",
    });
  });

  it("reads wrong numbers in the workspace's country", () => {
    const id = ledger.upsertProspect({ name: "G", email: "g@a.test", phone: "+442079460958" });
    ledger.insertCall({
      prospectId: id,
      startedAt: new Date().toISOString(),
      outcome: "wrong_number",
      phone: "020 7946 0958",
    });
    expect(ledger.phoneForCall(id, "GB").phone).toBeNull();
  });

  it("the call list takes a phone from a queue row matched by address when none is linked", () => {
    const id = ledger.upsertProspect({ name: "Q", email: "Q@a.test" });
    const qid = ledger.enqueueTarget({
      playName: "p",
      payload: { email: "q@a.test", phone: "(512) 653-1187" },
      dedupeKey: "q",
      source: "s",
    })!;
    expect(ledger.listCallCandidates({ limit: 10 })).toMatchObject([
      { prospectId: id, queuePhone: "(512) 653-1187", queueId: qid },
    ]);
    // A linked row wins, even without a phone (as phoneSourcesFor reads it).
    const linked = ledger.enqueueTarget({
      playName: "p",
      payload: { email: "q@a.test" },
      dedupeKey: "q2",
      source: "s",
    })!;
    ledger.setQueueProspectId(linked, id);
    expect(ledger.listCallCandidates({ limit: 10 })).toEqual([]);
  });

  it("reads the company's size off the queue row it lists", () => {
    const linked = ledger.upsertProspect({ name: "L", email: "l@a.test", phone: phone(1) });
    const qid = ledger.enqueueTarget({
      playName: "p",
      payload: {
        email: "l@a.test",
        siteCount: 4,
        personResearch: { company: { employeeCount: 131, size: "51-200" } },
      },
      dedupeKey: "l",
      source: "s",
    })!;
    ledger.setQueueProspectId(qid, linked);
    const mailed = ledger.upsertProspect({ name: "M", email: "m@a.test" });
    ledger.enqueueTarget({
      playName: "p",
      payload: {
        email: "m@a.test",
        phone: phone(2),
        personResearch: { company: { size: "1,001-5,000" } },
      },
      dedupeKey: "m",
      source: "s",
    });
    const bare = ledger.upsertProspect({ name: "B", email: "b@a.test", phone: phone(3) });
    const size = new Map(
      ledger.listCallCandidates({ limit: 10 }).map((c) => [c.prospectId, c.size]),
    );
    expect(size.get(linked)).toEqual({ staff: 131, sites: 4 });
    expect(size.get(mailed)).toEqual({ staff: 1001 });
    expect(size.get(bare)).toEqual({});
  });

  it("pages through the ranked list", () => {
    const ids = [1, 2, 3].map((n) =>
      ledger.upsertProspect({ name: `P${n}`, email: `p${n}@a.test`, phone: phone(n) }),
    );
    const all = ledger.listCallCandidates({ limit: 10 }).map((c) => c.prospectId);
    expect(all.toSorted()).toEqual(ids.toSorted());
    expect(ledger.listCallCandidates({ limit: 2, offset: 2 }).map((c) => c.prospectId)).toEqual([
      all[2],
    ]);
  });

  it("a stored preview is refused once the cadence moved on", () => {
    const id = ledger.upsertProspect({ name: "C", email: "c@a.test" });
    ledger.enrollCadence({ prospectId: id, playName: "p", nextDueAt: new Date().toISOString() });
    const c = ledger.getCadence(id, "p")!;
    const draft = { subject: "s", body: "b", flags: [], payload: { kind: "email" } };
    const expect0 = { currentStep: c.current_step, enrolledAt: c.enrolled_at };
    expect(ledger.setCadenceDraft({ prospectId: id, playName: "p", draft, expect: expect0 })).toBe(
      true,
    );
    ledger.advanceCadence({ prospectId: id, playName: "p", newStep: 1, nextDueAt: null });
    expect(ledger.setCadenceDraft({ prospectId: id, playName: "p", draft, expect: expect0 })).toBe(
      false,
    );
    expect(ledger.getCadenceDraft({ prospectId: id, playName: "p" })).toBeNull();
  });

  it("takes a queue row's phone matched by a whitespace-padded address", () => {
    const id = ledger.upsertProspect({ name: "Q", email: "q@a.test" });
    const qid = ledger.enqueueTarget({
      playName: "p",
      payload: { email: " Q@a.test ", phone: "(512) 653-1187" },
      dedupeKey: "q",
      source: "s",
    })!;
    expect(ledger.phoneForCall(id)).toEqual({
      phone: "+15126531187",
      raw: "(512) 653-1187",
      queueId: qid,
    });
  });

  it("never logs over a call's do_not_contact outcome", () => {
    const id = ledger.upsertProspect({ name: "D", email: "d@a.test", phone: phone(1) });
    const callId = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-17T10:00:00.000Z",
      outcome: "do_not_contact",
    });
    expect(ledger.setCallOutcome({ id: callId, prospectId: id, outcome: "interested" })).toBe(
      false,
    );
    expect(ledger.getCall(callId)!.outcome).toBe("do_not_contact");
    expect(ledger.callAllowed(id)).toBe(false);
    expect(ledger.listCallCandidates({ limit: 10 })).toEqual([]);
    // The same outcome again is a re-log, not a change.
    expect(
      ledger.setCallOutcome({ id: callId, prospectId: id, outcome: "do_not_contact", note: "n" }),
    ).toBe(true);
    expect(ledger.getCall(callId)!.note).toBe("n");
  });

  it("tier 1 follows the latest answer, by email or on a call", () => {
    const id = ledger.upsertProspect({ name: "R", email: "r@a.test", phone: phone(1) });
    const tier = () => ledger.listCallCandidates({ limit: 10 })[0]!.tier;
    ledger.recordInboxReply({
      id: "r1",
      threadKey: "t",
      prospectId: id,
      fromEmail: "r@a.test",
      body: "sounds good",
      receivedAt: "2026-11-01T00:00:00Z",
    });
    ledger.setInboxReplyIntent("r1", "interested", null);
    expect(tier()).toBe(1);
    // A call after it, logged not interested, ends it.
    ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-02T00:00:00.000Z",
      outcome: "not_interested",
    });
    expect(tier()).toBe(4);
    // A neutral answer later (an auto-reply) leaves it where it stands.
    ledger.recordInboxReply({
      id: "r2",
      threadKey: "t",
      prospectId: id,
      fromEmail: "r@a.test",
      body: "out of office",
      receivedAt: "2026-11-03T00:00:00Z",
    });
    ledger.setInboxReplyIntent("r2", "auto_reply", null);
    expect(tier()).toBe(4);
    // A later call logged interested brings it back.
    ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-04T00:00:00.000Z",
      outcome: "interested",
    });
    expect(ledger.listCallCandidates({ limit: 10 })[0]).toMatchObject({
      tier: 1,
      replyIntent: "interested",
    });
  });

  it("matches a queue row's founderEmail when it has no email, in phoneForCall and the call list", () => {
    const id = ledger.upsertProspect({ name: "F", email: "f@a.test" });
    const qid = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { founderEmail: " F@a.test ", phone: "(512) 653-1187" },
      dedupeKey: "f",
      source: "s",
    })!;
    expect(ledger.phoneForCall(id)).toEqual({
      phone: "+15126531187",
      raw: "(512) 653-1187",
      queueId: qid,
    });
    expect(ledger.listCallCandidates({ limit: 10 })).toMatchObject([
      { prospectId: id, queuePhone: "(512) 653-1187", queueId: qid },
    ]);
  });

  it("a meeting cancelled on the calendar does not count as booked", () => {
    const id = ledger.upsertProspect({ name: "M", email: "m@a.test", phone: phone(1) });
    ledger.recordInboxReply({
      id: "m1",
      threadKey: "t",
      prospectId: id,
      fromEmail: "m@a.test",
      body: "let's talk",
      receivedAt: "2026-11-01T00:00:00Z",
    });
    ledger.setInboxReplyIntent("m1", "interested", null);
    const db = (ledger as unknown as { db: Database }).db;
    const meeting = (eventId: string, status: string) =>
      db
        .prepare(
          `INSERT INTO meetings (calendar_id, event_id, status, starts_at, ends_at, prospect_id)
           VALUES ('c', ?, ?, '2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z', ?)`,
        )
        .run(eventId, status, id);
    const tier = () => ledger.listCallCandidates({ limit: 10 })[0]!.tier;
    meeting("e1", "cancelled");
    expect(tier()).toBe(1);
    // A confirmed upcoming meeting is booked.
    meeting("e2", "confirmed");
    expect(tier()).toBe(4);
  });

  it("the call list takes the newest unlinked queue row by address, as phoneForCall does", () => {
    const id = ledger.upsertProspect({ name: "N", email: "n@a.test" });
    ledger.enqueueTarget({
      playName: "p",
      payload: { email: "n@a.test", phone: "(512) 653-1187" },
      dedupeKey: "n1",
      source: "s",
    });
    // A newer row for the same address, with no phone: the Find phone button's.
    const newest = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { founderEmail: "n@a.test" },
      dedupeKey: "n2",
      source: "s",
    })!;
    expect(ledger.phoneForCall(id)).toMatchObject({ phone: "+15126531187", queueId: newest });
    expect(ledger.listCallCandidates({ limit: 10 })).toMatchObject([
      { prospectId: id, queuePhone: "(512) 653-1187", queueId: newest },
    ]);
  });

  it("records script_technique and aggregates technique funnel stats", () => {
    const p1 = ledger.upsertProspect({ name: "A", email: "a@t.test" });
    const p2 = ledger.upsertProspect({ name: "B", email: "b@t.test" });
    const call1 = ledger.insertCall({
      prospectId: p1,
      playName: "show-hn",
      startedAt: "2026-12-10T10:00:00Z",
      outcome: "meeting_booked",
      durationSec: 180,
      scriptTechnique: "dos",
    });
    expect(ledger.getCall(call1)?.scriptTechnique).toBe("dos");
    // setCallOutcome preserves an already-recorded start technique.
    ledger.setCallOutcome({
      id: call1,
      prospectId: p1,
      outcome: "meeting_booked",
      scriptTechnique: "pbo",
    });
    expect(ledger.getCall(call1)?.scriptTechnique).toBe("dos");

    ledger.insertCall({
      prospectId: p1,
      playName: "show-hn",
      startedAt: "2026-12-11T10:00:00Z",
      outcome: "interested",
      durationSec: 90,
      scriptTechnique: "dos",
    });
    ledger.insertCall({
      prospectId: p2,
      playName: "show-hn",
      startedAt: "2026-12-11T11:00:00Z",
      outcome: "no_answer",
      scriptTechnique: "dos",
    });
    ledger.insertCall({
      prospectId: p2,
      playName: "job-change",
      startedAt: "2026-12-12T10:00:00Z",
      outcome: "not_interested",
      durationSec: 40,
      scriptTechnique: "pbo",
    });
    // Legacy call without scriptTechnique lands in unrecorded.
    ledger.insertCall({
      prospectId: p2,
      playName: "job-change",
      startedAt: "2026-12-01T10:00:00Z",
      outcome: "gatekeeper",
    });
    // Unlogged in-flight call must not count as a dial.
    ledger.insertCall({
      prospectId: p2,
      playName: "show-hn",
      startedAt: "2026-12-12T12:00:00Z",
      scriptTechnique: "dos",
    });

    const all = ledger.callTechniqueStats();
    expect(all.plays).toEqual(["job-change", "show-hn"]);
    expect(all.total).toMatchObject({
      dials: 5,
      pickups: 4,
      reached: 3,
      interested: 1,
      meetings: 1,
      positive: 2,
      rejected: 1,
      medianReachedDurationSec: 90,
      durationKnown: 3,
    });
    const dos = all.arms.find((a) => a.technique === "dos")!;
    expect(dos).toMatchObject({
      dials: 3,
      pickups: 2,
      reached: 2,
      meetings: 1,
      positive: 2,
      positiveRate: 1,
      meetingRate: 0.5,
      dialsPerMeeting: 3,
      medianReachedDurationSec: 135,
    });
    expect(all.arms.find((a) => a.technique === "unrecorded")?.dials).toBe(1);

    const filtered = ledger.callTechniqueStats({
      sinceIso: "2026-12-10T00:00:00Z",
      playName: "show-hn",
    });
    expect(filtered.total.dials).toBe(3);
    expect(filtered.arms.map((a) => a.technique)).toEqual(["dos"]);
  });
});
