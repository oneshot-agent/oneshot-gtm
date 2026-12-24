import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  });

  it("a conversation marks the row sent with a step-0 call event and no email record", () => {
    const { id, prospectId } = firstCallRow();
    expect(
      ledger.recordFirstCallReached({ id, member: null, metadata: { outcome: "not_now" } }),
    ).toBe(true);
    expect(ledger.getQueueRow(id)).toMatchObject({ status: "sent", prospect_id: prospectId });
    const events = ledger.listSequenceEventsForProspectPlay(prospectId, "show-hn");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ step_index: 0, channel: "call", status: "sent" });
    expect(JSON.parse(events[0]!.metadata_json!)).toMatchObject({
      label: "first call",
      outcome: "not_now",
      queueId: id,
      manual: true,
    });
    // The person counts as contacted; no email was sent, and no cadence runs.
    expect(ledger.prospectHasFirstTouch(prospectId)).toBe(true);
    expect(ledger.latestSentPlayForProspect(prospectId)).toBeNull();
    expect(ledger.listCadencesForProspect(prospectId)).toEqual([]);
    expect(ledger.firstCallRowsFor(prospectId)).toEqual([]);
    // A second log of the same call writes nothing more.
    expect(ledger.recordFirstCallReached({ id, member: null, metadata: {} })).toBe(false);
    expect(ledger.listSequenceEventsForProspectPlay(prospectId, "show-hn")).toHaveLength(1);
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
    ledger.recordFirstCallReached({ id, member: null, metadata: {} });
    expect(ledger.unsentQueueRowFor(prospectId)).toBeNull();
  });
});
