import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  CHANNEL_SPECS,
  channelAddresses,
  channelOf,
  firstTouchSender,
  isOutreachChannel,
} from "../src/channels.ts";
import { callIsDefaultFirstTouch, callsOf, configDir } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";

// A call as the first touch: the `call` queue channel, the workspace default
// that puts rows with a phone on it, and the ledger writes behind a first call.

const PHONE = "+15126531187";
const CALL_FIRST = { calls: { enabled: true, firstTouch: "call" } };
const configFile = () => join(configDir(), "config.json");
function writeConfig(cfg: unknown): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(configFile(), JSON.stringify(cfg));
}

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});
afterEach(() => {
  ledger.close();
  rmSync(configFile(), { force: true });
});

let n = 0;
function enqueue(payload: Record<string, unknown>, playName = "show-hn"): number {
  return ledger.enqueueTarget({ playName, payload, dedupeKey: `k${++n}`, source: "test" })!;
}
/** An approved row on the call channel with its prospect linked. */
function firstCallRow(payload: Record<string, unknown> = {}): { id: number; prospectId: number } {
  const id = enqueue({ name: "Dana Smith", email: `dana${n}@acme.test`, phone: PHONE, ...payload });
  ledger.setQueueChannel(id, "call");
  ledger.setQueueStatus({ id, status: "approved" });
  const email = typeof payload["email"] === "string" ? payload["email"] : `dana${n}@acme.test`;
  const prospectId = ledger.linkFirstCallProspect({
    id,
    prospect: { name: "Dana Smith", email, source: "show-hn" },
  })!;
  return { id, prospectId };
}

/** A time this many milliseconds from now, as the ledger stores one. */
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

/** A call logged with this outcome and bound to the row, as `recordCall` leaves it. */
function boundCall(prospectId: number, queueId: number, outcome: "not_now" | "no_answer"): number {
  const callId = ledger.insertCall({
    prospectId,
    playName: "show-hn",
    startedAt: new Date().toISOString(),
    durationSec: null,
    outcome,
    note: null,
    phone: PHONE,
    provider: "tel",
  });
  ledger.setCallFirstTouchRow(callId, queueId);
  return callId;
}

describe("the call channel", () => {
  it("is an outreach channel addressed by phone that the founder makes by hand", () => {
    expect(isOutreachChannel("call")).toBe(true);
    expect(channelOf("call")).toBe("call");
    expect(CHANNEL_SPECS.call).toMatchObject({ address: "phone", label: "Call" });
    expect(firstTouchSender("call")).toBe("manual");
  });

  it("is reachable only when the payload carries a phone", () => {
    expect(channelAddresses({ email: "a@acme.test", phone: PHONE })).toEqual(["email", "call"]);
    expect(channelAddresses({ email: "a@acme.test", phone: "  " })).toEqual(["email"]);
    expect(channelAddresses({ phone: PHONE })).toEqual(["call"]);
    // A founder-targeting play's address is an email address too.
    expect(channelAddresses({ founderEmail: "a@acme.test", phone: PHONE })).toEqual([
      "email",
      "call",
    ]);
    expect(channelAddresses({ founderEmail: " " })).toEqual([]);
  });

  it("round-trips through the queue column and the channel filter", () => {
    const id = enqueue({ email: "a@acme.test", phone: PHONE });
    const other = enqueue({ email: "b@acme.test" });
    expect(ledger.setQueueChannel(id, "call")).toBe("changed");
    expect(channelOf(ledger.getQueueRow(id)!.channel)).toBe("call");
    expect(ledger.listQueue({ channel: "call" }).map((r) => r.id)).toEqual([id]);
    // The email filter is every row that is on no other channel.
    expect(ledger.listQueue({ channel: "email" }).map((r) => r.id)).toEqual([other]);
  });
});

describe("calls.firstTouch", () => {
  it("defaults to email and reads only `call` as a call", () => {
    expect(callsOf({ calls: { enabled: true } }).firstTouch).toBeUndefined();
    expect(callsOf({ calls: { enabled: true, firstTouch: "email" } }).firstTouch).toBeUndefined();
    expect(callsOf({ calls: { enabled: true, firstTouch: "sms" } }).firstTouch).toBeUndefined();
    expect(callsOf(CALL_FIRST).firstTouch).toBe("call");
  });

  it("applies to a row with a phone while calls are on", () => {
    const row = { email: "a@acme.test", phone: PHONE };
    expect(callIsDefaultFirstTouch(row, CALL_FIRST)).toBe(true);
    expect(callIsDefaultFirstTouch({ email: "a@acme.test" }, CALL_FIRST)).toBe(false);
    expect(callIsDefaultFirstTouch(row, { calls: { enabled: true } })).toBe(false);
    expect(callIsDefaultFirstTouch(row, { calls: { enabled: false, firstTouch: "call" } })).toBe(
      false,
    );
    expect(callIsDefaultFirstTouch(null, CALL_FIRST)).toBe(false);
  });

  it("a new row with a phone starts on the call channel, one without stays on email", () => {
    writeConfig(CALL_FIRST);
    expect(ledger.getQueueRow(enqueue({ email: "a@acme.test", phone: PHONE }))!.channel).toBe(
      "call",
    );
    expect(ledger.getQueueRow(enqueue({ email: "b@acme.test" }))!.channel).toBe("email");
  });

  it("moves only a row that would start with the email", () => {
    writeConfig(CALL_FIRST);
    const id = ledger.enqueueTarget({
      playName: "show-hn",
      payload: { linkedinUrl: "https://www.linkedin.com/in/dana", phone: PHONE },
      dedupeKey: "on-linkedin",
      source: "test",
      channel: "linkedin",
    })!;
    expect(ledger.getQueueRow(id)!.channel).toBe("linkedin");
  });

  it("leaves every row on email when it is not set", () => {
    writeConfig({ calls: { enabled: true } });
    expect(ledger.getQueueRow(enqueue({ email: "a@acme.test", phone: PHONE }))!.channel).toBe(
      "email",
    );
  });

  it("never starts with a call for a person already contacted or called", () => {
    writeConfig(CALL_FIRST);
    const emailed = ledger.upsertProspect({ name: "Ed", email: "ed@acme.test" });
    ledger.recordSequenceEvent({
      prospectId: emailed,
      playName: "show-hn",
      stepIndex: 0,
      channel: "email",
      status: "sent",
    });
    const called = ledger.upsertProspect({ name: "Cal", email: "cal@acme.test" });
    ledger.insertCall({
      prospectId: called,
      playName: null,
      startedAt: new Date().toISOString(),
      durationSec: null,
      outcome: "no_answer",
      note: null,
      phone: PHONE,
      provider: "tel",
    });
    const known = ledger.upsertProspect({ name: "New", email: "new@acme.test" });
    expect(ledger.startsOnCall({ email: "ed@acme.test", phone: PHONE })).toBe(false);
    expect(ledger.startsOnCall({ email: "cal@acme.test", phone: PHONE })).toBe(false);
    // A prospect row alone is not contact.
    expect(ledger.startsOnCall({ email: "new@acme.test", phone: PHONE })).toBe(true);
    expect(ledger.startsOnCall({ phone: PHONE }, known)).toBe(true);
    expect(ledger.startsOnCall({ phone: PHONE }, called)).toBe(false);
  });
});

describe("a first call in the ledger", () => {
  it("is never claimed by a drain, nor counted as drainable", () => {
    const { id } = firstCallRow();
    const email = enqueue({ email: "b@acme.test" });
    ledger.setQueueStatus({ id: email, status: "approved" });
    expect(ledger.approvedCountsByPlay()).toEqual({ "show-hn": 1 });
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([email]);
    expect(ledger.getQueueRow(id)!.drain_claimed_at).toBeNull();
  });

  it("links the prospect once, sends nothing and enrols nothing", () => {
    const id = enqueue({ name: "Dana Smith", email: "dana@acme.test", phone: PHONE });
    const prospect = { name: "Dana Smith", email: "dana@acme.test", source: "show-hn" };
    // Not on the call channel, or not approved: nothing is linked.
    expect(ledger.linkFirstCallProspect({ id, prospect })).toBeNull();
    ledger.setQueueChannel(id, "call");
    expect(ledger.linkFirstCallProspect({ id, prospect })).toBeNull();
    ledger.setQueueStatus({ id, status: "approved" });
    const prospectId = ledger.linkFirstCallProspect({
      id,
      prospect,
      icp: { verdict: "pass", reason: "runs operations" },
    })!;
    expect(ledger.getQueueRow(id)).toMatchObject({ prospect_id: prospectId, status: "approved" });
    expect(ledger.getProspectById(prospectId)).toMatchObject({
      email: "dana@acme.test",
      icp_verdict: "pass",
    });
    expect(ledger.linkFirstCallProspect({ id, prospect })).toBe(prospectId);
    expect(ledger.listSequenceEventsForProspect(prospectId)).toEqual([]);
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
    expect(ledger.firstCallRowsFor(prospectId).map((r) => r.id)).toEqual([id]);
    expect(ledger.listFirstCallRows({ limit: 10 })).toMatchObject([
      { queueId: id, playName: "show-hn", prospectId, name: "Dana Smith" },
    ]);
  });

  it("the email sent after a missed call still stores its research on the linked prospect", () => {
    const { prospectId } = firstCallRow({ email: "dana@acme.test" });
    expect(ledger.getProspectById(prospectId)!.dossier_json).toBeNull();
    const again = ledger.upsertProspect({ email: "dana@acme.test", dossier_json: '{"a":1}' });
    expect(again).toBe(prospectId);
    expect(ledger.getProspectById(prospectId)!.dossier_json).toBe('{"a":1}');
    // Research already stored is never replaced.
    ledger.upsertProspect({ email: "dana@acme.test", dossier_json: '{"b":2}' });
    expect(ledger.getProspectById(prospectId)!.dossier_json).toBe('{"a":1}');
    // A stored dossier of tabs and newlines alone is blank, as a blank input is.
    ledger.setProspectDossier(prospectId, " \n\t\r ");
    ledger.upsertProspect({ email: "dana@acme.test", dossier_json: " \n " });
    expect(ledger.getProspectById(prospectId)!.dossier_json).toBe(" \n\t\r ");
    ledger.upsertProspect({ email: "dana@acme.test", dossier_json: '{"c":3}' });
    expect(ledger.getProspectById(prospectId)!.dossier_json).toBe('{"c":3}');
  });

  it("a conversation marks the row sent with a step-0 call event and no email record", () => {
    const { id, prospectId } = firstCallRow();
    // Only a conversation logged on a call bound to the row closes it.
    const missed = boundCall(prospectId, id, "no_answer");
    expect(ledger.recordFirstCallReached({ id, callId: missed, metadata: {} })).toBe(false);
    const callId = boundCall(prospectId, id, "not_now");
    expect(
      ledger.recordFirstCallReached({ id, callId, member: null, metadata: { outcome: "not_now" } }),
    ).toBe(true);
    expect(ledger.getCall(callId)!.firstTouchQueueId).toBe(id);
    expect(ledger.firstCallsForRows([id]).get(id)).toMatchObject({ outcome: "not_now" });
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "sent", prospect_id: prospectId });
    const events = ledger.listSequenceEventsForProspectPlay(prospectId, "show-hn");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ step_index: 0, channel: "call", status: "sent" });
    expect(JSON.parse(events[0]!.metadata_json!)).toMatchObject({
      label: "first call",
      outcome: "not_now",
      callId,
      queueId: id,
      manual: true,
    });
    // The person counts as contacted; no email was sent, and no cadence runs.
    expect(ledger.prospectHasFirstTouch(prospectId)).toBe(true);
    expect(ledger.latestSentPlayForProspect(prospectId)).toBeNull();
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
    expect(ledger.firstCallRowsFor(prospectId)).toEqual([]);
    // A second log of the same call writes nothing more.
    expect(ledger.recordFirstCallReached({ id, callId, metadata: {} })).toBe(false);
    expect(ledger.listSequenceEventsForProspectPlay(prospectId, "show-hn")).toHaveLength(1);
  });

  it("a conversation also closes the row a missed call sent back to email, dropping its draft", () => {
    const { id, prospectId } = firstCallRow();
    ledger.setQueueChannel(id, "email");
    ledger.setQueueStatus({ id, status: "pending" });
    ledger.setQueueDraft({
      id,
      draft: { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true },
    });
    const callId = boundCall(prospectId, id, "not_now");
    expect(ledger.recordFirstCallReached({ id, callId, metadata: {} })).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "sent",
      channel: "call",
      last_draft_json: null,
    });
  });

  it("the row a call closed is found for its offer, until it is reopened", () => {
    const { id, prospectId } = firstCallRow();
    expect(ledger.callClosedRowFor(prospectId)).toBeNull();
    const callId = boundCall(prospectId, id, "not_now");
    ledger.recordFirstCallReached({ id, callId, metadata: {} });
    expect(ledger.callClosedRowFor(prospectId, "show-hn")!.id).toBe(id);
    expect(ledger.callClosedRowFor(prospectId, "other-play")).toBeNull();
    ledger.reopenFirstCallRow({ id, callId, email: true });
    expect(ledger.callClosedRowFor(prospectId)).toBeNull();
  });

  it("a conversation never closes a row a send or a drain holds", () => {
    const { id, prospectId } = firstCallRow();
    ledger.setQueueChannel(id, "email");
    const draft = { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true };
    ledger.setQueueDraft({ id, draft });
    const callId = boundCall(prospectId, id, "not_now");
    expect(ledger.claimQueueSendingMarker({ id, startedAtIso: "2026-12-24T10:00:00.000Z" })).toBe(
      true,
    );
    expect(ledger.recordFirstCallReached({ id, callId, metadata: {} })).toBe(false);
    ledger.clearQueueSendingMarker(id);
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);
    expect(ledger.recordFirstCallReached({ id, callId, metadata: {} })).toBe(false);
    // Left exactly as the send holds it: approved, on email, its draft kept.
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "approved", channel: "email" });
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
    expect(ledger.listSequenceEventsForProspect(prospectId)).toEqual([]);
  });

  it("moves a row to another channel only from the channel named, in the write itself", () => {
    const id = enqueue({
      email: "a@acme.test",
      phone: PHONE,
      linkedinUrl: "https://www.linkedin.com/in/a",
    });
    ledger.setQueueChannel(id, "linkedin");
    const draft = { subject: "s", body: "b", flags: [], sent: false, receiptIds: [], dryRun: true };
    ledger.setQueueDraft({ id, draft });
    // Chosen meanwhile: the move from email finds another channel, and leaves it and its draft.
    expect(ledger.setQueueChannel(id, "call", { from: "email" })).toBe("busy");
    expect(ledger.getQueueRow(id)!.channel).toBe("linkedin");
    expect(ledger.getQueueRow(id)!.last_draft_json).not.toBeNull();
    expect(ledger.setQueueChannel(id, "call", { from: "linkedin" })).toBe("changed");
    expect(ledger.getQueueRow(id)).toMatchObject({ channel: "call", last_draft_json: null });
    // Already on call is not a move from email either.
    expect(ledger.setQueueChannel(id, "call", { from: "email" })).toBe("busy");
  });

  it("reopens a row its call closed, unless something was built on the conversation", () => {
    const { id, prospectId } = firstCallRow();
    const callId = boundCall(prospectId, id, "not_now");
    ledger.recordFirstCallReached({ id, callId, metadata: {} });
    // Another call's log never reopens it.
    expect(ledger.reopenFirstCallRow({ id, callId: callId + 99, email: true })).toBe(false);
    expect(ledger.reopenFirstCallRow({ id, callId, email: true })).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "pending",
      channel: "email",
      sent_at: null,
      reviewed_at: null,
    });
    expect(ledger.listSequenceEventsForProspect(prospectId)).toEqual([]);
    expect(ledger.prospectHasFirstTouch(prospectId)).toBe(false);
    // Approved again, it is an ordinary email row for the drain.
    ledger.setQueueStatus({ id, status: "approved" });
    expect(ledger.dequeueApproved({ playName: "show-hn" }).map((r) => r.id)).toEqual([id]);

    const kept = firstCallRow({ email: "kept@acme.test" });
    const later = boundCall(kept.prospectId, kept.id, "not_now");
    ledger.recordFirstCallReached({ id: kept.id, callId: later, metadata: {} });
    ledger.recordSequenceEvent({
      prospectId: kept.prospectId,
      playName: "show-hn",
      stepIndex: 1,
      channel: "email",
      status: "sent",
    });
    expect(ledger.reopenFirstCallRow({ id: kept.id, callId: later, email: true })).toBe(false);
    expect(ledger.getQueueRow(kept.id)!.status).toBe("sent");
  });

  it("a row has moved on from a call once it is approved for a call again, or a later call is linked to it or placed from it", () => {
    const logged = (callId: number, prospectId: number, occurredAt: string) =>
      ledger.recordCallChannelEvent({ callId, prospectId, outcome: "no_answer", occurredAt });
    // Approved before the call was logged: the row is still that call's.
    const { id, prospectId } = firstCallRow();
    const one = boundCall(prospectId, id, "no_answer");
    logged(one, prospectId, at(60_000));
    expect(ledger.firstCallRowMovedOn(one, id)).toBe(false);
    // Approved for a call after the call was logged: a new attempt, until it leaves the channel.
    const back = firstCallRow({ email: "back@acme.test" });
    const missed = boundCall(back.prospectId, back.id, "no_answer");
    logged(missed, back.prospectId, at(-60_000));
    expect(ledger.firstCallRowMovedOn(missed, back.id)).toBe(true);
    ledger.setQueueChannel(back.id, "email");
    expect(ledger.firstCallRowMovedOn(missed, back.id)).toBe(false);
    // A later call placed from the row and not logged yet.
    const live = ledger.insertCall({
      prospectId,
      playName: "show-hn",
      startedAt: at(1_000),
      durationSec: null,
      outcome: null,
      note: null,
      phone: PHONE,
      provider: "oneshot",
      firstTouchChoice: id,
    });
    expect(ledger.firstCallRowMovedOn(one, id)).toBe(true);
    // Logged without being linked, it is no attempt on the row; linked, it is the latest.
    ledger.setCallOutcome({ id: live, prospectId, outcome: "no_answer" });
    expect(ledger.firstCallRowMovedOn(one, id)).toBe(false);
    ledger.setCallFirstTouchRow(live, id);
    expect(ledger.firstCallRowMovedOn(one, id)).toBe(true);
    expect(ledger.firstCallRowMovedOn(live, id)).toBe(false);
  });

  it("Mark sent never records a call row", () => {
    const { id } = firstCallRow();
    expect(() =>
      ledger.recordManualQueueSend({
        id,
        profileUrl: "https://x.com/dana",
        name: "Dana Smith",
        draftJson: "{}",
        metadata: {},
      }),
    ).toThrow("a first call is logged from the Calls page");
    expect(ledger.getQueueRow(id)!.status).toBe("approved");
  });

  it("the newest unsent row of a play is where the offer is read before a cadence", () => {
    const { id, prospectId } = firstCallRow();
    expect(ledger.unsentQueueRowFor(prospectId, "show-hn")!.id).toBe(id);
    expect(ledger.unsentQueueRowFor(prospectId)!.id).toBe(id);
    expect(ledger.unsentQueueRowFor(prospectId, "other-play")).toBeNull();
    const callId = boundCall(prospectId, id, "not_now");
    ledger.recordFirstCallReached({ id, callId, metadata: {} });
    expect(ledger.unsentQueueRowFor(prospectId)).toBeNull();
  });
});

// The statements a build from before the call channel runs against this
// file (packages/core/src/ledger-queue.ts as of its last release). It reads
// `call` as email, so its drain and its Send take the row for an email row.
describe("an approved call row an older build reaches for", () => {
  const legacyDrain = `SELECT * FROM target_queue
           WHERE play_name = ? AND status = 'approved' AND sent_at IS NULL
             AND (drain_claimed_at IS NULL OR drain_claimed_at < ?)
           ORDER BY found_at ASC, id ASC
           LIMIT ?`;
  const legacyLease = `UPDATE target_queue SET drain_claimed_at = ? WHERE id IN (?, ?)`;
  const legacyMarker = `UPDATE target_queue SET send_started_at = ?
             WHERE id = ? AND status = 'approved' AND sent_at IS NULL AND send_started_at IS NULL`;
  const legacyDraft = `UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ?, revision = (SELECT seq FROM queue_revision WHERE id = 1) WHERE id = ?`;
  const legacySavedDraft = `UPDATE target_queue SET last_draft_json = ?, last_drafted_at = ?, revision = (SELECT seq FROM queue_revision WHERE id = 1),
        status = CASE WHEN status = 'approved' THEN 'pending' ELSE status END,
        approved_revision = NULL, reviewed_at = CASE WHEN status = 'approved' THEN NULL ELSE reviewed_at END
      WHERE id = ? AND last_draft_json IS ? AND payload_json = ? AND channel = COALESCE(?, channel)
      AND status != 'sent' AND sent_at IS NULL AND send_started_at IS NULL`;
  const legacySent = `UPDATE target_queue SET status = ?, sent_at = ?, reviewed_at = COALESCE(reviewed_at, ?), decision = COALESCE(decision, 'approve'), decided_at = COALESCE(decided_at, ?), decided_by = COALESCE(decided_by, ?), decided_by_member = CASE WHEN decision IS NULL THEN COALESCE(decided_by_member, ?) ELSE decided_by_member END, sent_by_member = CASE WHEN sent_at IS NULL THEN ? ELSE sent_by_member END, send_started_at = NULL  WHERE id = ?`;
  const DRAFT = JSON.stringify({ subject: "s", body: "b", flags: [], sent: true });

  let path: string;
  let raw: Database;
  beforeEach(() => {
    ledger.close();
    path = join(tmpdir(), `oneshot-gtm-call-first-${Date.now()}-${Math.random()}.sqlite`);
    ledger = new Ledger(path);
    raw = new Database(path);
  });
  afterEach(() => {
    raw.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  });

  it("is never leased, marked sending, drafted or marked sent; the email row beside it is", () => {
    const { id } = firstCallRow();
    const email = enqueue({ email: "b@acme.test" });
    ledger.setQueueStatus({ id: email, status: "approved" });
    const before = ledger.getQueueRow(id)!;

    // Its drain reads both rows, then leases them: only the email row takes the lease.
    const read = raw.query(legacyDrain).all("show-hn", "9999", 50) as Array<{ id: number }>;
    expect(read.map((r) => r.id).toSorted()).toEqual([id, email].toSorted());
    raw.query(legacyLease).run("2026-12-24T10:00:00.000Z", id, email);
    expect(ledger.getQueueRow(id)!.drain_claimed_at).toBeNull();
    expect(ledger.getQueueRow(email)!.drain_claimed_at).toBe("2026-12-24T10:00:00.000Z");

    // The claim its drain and its Send make before anything is drafted or sent.
    expect(raw.query(legacyMarker).run("2026-12-24T10:00:01.000Z", id).changes).toBe(0);
    expect(raw.query(legacyMarker).run("2026-12-24T10:00:01.000Z", email).changes).toBe(1);
    // A draft, a draft saved against its inputs, and the record of a send.
    raw.query(legacyDraft).run(DRAFT, "now", id);
    raw.query(legacySavedDraft).run(DRAFT, "now", id, null, before.payload_json, null);
    raw.query(legacySent).run("sent", "now", "now", "now", "machine", null, null, id);
    expect(ledger.getQueueRow(id)).toMatchObject({
      status: "approved",
      channel: "call",
      sent_at: null,
      send_started_at: null,
      drain_claimed_at: null,
      last_draft_json: null,
    });
    // The page still lists it as a first call.
    expect(ledger.listFirstCallRows({ limit: 10 }).map((r) => r.queueId)).toEqual([id]);
  });

  it("still lets the row be rejected, returned to pending or moved off the call channel", () => {
    const rejected = firstCallRow().id;
    raw
      .query(`UPDATE target_queue SET status = 'rejected', reviewed_at = ? WHERE id = ?`)
      .run("now", rejected);
    expect(ledger.getQueueRow(rejected)!.status).toBe("rejected");
    const moved = firstCallRow().id;
    expect(ledger.setQueueChannel(moved, "email")).toBe("changed");
    ledger.setQueueStatus({ id: moved, status: "pending" });
    expect(ledger.getQueueRow(moved)).toMatchObject({ status: "pending", channel: "email" });
  });

  it("this build's own close of the row by a call goes through", () => {
    const { id, prospectId } = firstCallRow();
    const callId = boundCall(prospectId, id, "not_now");
    expect(ledger.recordFirstCallReached({ id, callId, metadata: {} })).toBe(true);
    expect(ledger.getQueueRow(id)!.status).toBe("sent");
  });
});
