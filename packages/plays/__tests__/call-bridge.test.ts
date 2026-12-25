import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ledger } from "../../core/src/ledger.ts";
import { offerSnapshotRef } from "../../core/src/ledger-calls.ts";
import {
  CallBridgeError,
  callsOf,
  getSharedDb,
  type BridgeCallState,
  type BridgeTranscript,
  type CallBridge,
} from "@oneshot-gtm/core";

// Bridged calls on a real in-memory ledger with a fake CallBridge (no
// provider request at all; the OneShot wire format is covered in core's
// call-bridge.test.ts) and the model mocked.

let ledger: Ledger;
let cfg: Record<string, unknown> = {};
const responses: string[] = [];
const prompts: string[] = [];
const timeouts: Array<number | undefined> = [];
const events: Array<[string, Record<string, unknown>]> = [];

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ledger,
    loadConfig: () => cfg,
    logEvent: (name: string, fields: Record<string, unknown> = {}) => {
      events.push([name, fields]);
    },
  };
});
vi.mock("@oneshot-gtm/intel", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel");
  return {
    ...actual,
    loadPrompt: (name: string) => `prompt:${name}`,
    complete: async (input: {
      messages: Array<{ role: string; content: string }>;
      timeoutMs?: number;
    }) => {
      prompts.push(input.messages.map((m) => m.content).join("\n"));
      timeouts.push(input.timeoutMs);
      const next = responses.shift();
      if (next === undefined) throw new Error("no more responses");
      return { content: next, provider: "t", model: "t" };
    },
  };
});

const bridgeMod = await import("../src/_call-bridge.ts");
const {
  startBridgedCall,
  refreshBridgedCall,
  hangUpBridgedCall,
  sweepBridgedCalls,
  parseCallOutcome,
  transcriptParts,
  verifyMemberPhone,
  checkMemberPhone,
  removeMemberPhone,
  callsMe,
  memberCanBridge,
  settleBridgedCallWork,
  discardBridgedRecording,
  startBridgedRecording,
  setBridgedRecordingPaused,
  assertCallActor,
  VERIFY_TIMEOUT_MS,
} = bridgeMod;
const { recordCall } = await import("../src/_calls.ts");
const { buildPriorCallsBlock } = await import("../src/_cadence.ts");

const MEMBER = "+14155550111";
const PROSPECT = "+15126531187"; // Austin: America/Chicago
/** Wednesday 10:00 in Chicago. */
const IN_WINDOW = new Date("2026-11-18T16:00:00Z");

// OneShot's caller IDs for the test wallet, independent of GTM's local phone records.
const listedCallerIds = new Map<string, string>();

interface Fake extends CallBridge {
  state: BridgeCallState;
  tx: BridgeTranscript;
}

function st(
  status: BridgeCallState["status"],
  durationSec: number | null,
  prospectAnswered: boolean,
  answered: BridgeCallState["answered"] | null = "human",
): BridgeCallState {
  return {
    status,
    durationSec,
    prospectAnswered,
    answered: answered ?? "unknown",
    answerPending: answered == null,
    record: callsOf(cfg).bridge?.record ?? false,
  };
}

/**
 * End every call still live, in the ledger only: a test that places one call
 * after another to the same person means the earlier one is over by then
 * (a second call to someone still on one is refused).
 */
function endLiveCalls(): void {
  for (const r of ledger.listLiveCalls({
    sinceIso: IN_WINDOW.toISOString(),
    liveSinceIso: "1970-01-01T00:00:00.000Z",
    endedMember: "",
    endedLimit: 0,
  }))
    ledger.updateBridgedCall(r.view.id, { status: "ended" });
}

/** Past the hold: the prospect was dialled. */
function bridged(id: number): number {
  ledger.claimBridge(id, IN_WINDOW.toISOString());
  return id;
}

function fakeBridge(over: Partial<Fake> = {}): Fake {
  const fake: Fake = {
    state: st("ringing_founder", null, false, null),
    tx: { status: "pending" },
    verifyCallerId: vi.fn(async () => ({ validationCode: "654321", callerId: "caller-1" })),
    isVerified: vi.fn(async (phone: string, id?: string) => {
      const current = listedCallerIds.get(phone);
      return current !== undefined && (id === undefined || current === id);
    }),
    start: vi.fn(async () => ({ callId: "CA1" })),
    connect: vi.fn(async () => {}),
    wallet: async () => "test-wallet",
    setRecordingPaused: vi.fn(async () => {}),
    removeCallerId: vi.fn(async (phone: string, id: string) => {
      if (listedCallerIds.get(phone) === id) listedCallerIds.delete(phone);
    }),
    deleteRecording: vi.fn(async () => true),
    status: vi.fn(async () => fake.state),
    hangUp: vi.fn(async () => {}),
    transcript: vi.fn(async () => fake.tx),
    ...over,
  };
  return fake;
}

function verifyOwner(phone = MEMBER) {
  listedCallerIds.set(phone, "bound-id");
  getSharedDb().forCallingWallet("test-wallet").setMemberPhone({
    member: "",
    phone,
    status: "verified",
    verifiedAt: "t",
    callerId: "bound-id",
  });
}

function prospect(extra: Record<string, unknown> = {}): number {
  return ledger.upsertProspect({
    name: "Dana Smith",
    email: "dana@acme.test",
    company: "Acme",
    phone: PROSPECT,
    ...extra,
  });
}

/** A cadence's stored offer, as `enrollCadence` takes it. */
const storedOffer = (text: string) => ({
  offer: { offer: text, steps: "a list in a week", evidence: ["40 vendors"] },
  candidates: [],
  origin: "derived" as const,
});
/** 10:00 UTC on a day of November 2026. */
const novemberAt = (day: number) => new Date(Date.UTC(2026, 10, day, 10));

const LINES = [
  { speaker: "founder" as const, text: "Hi Dana, Sam here.", startSec: 0.5 },
  { speaker: "prospect" as const, text: "Send me the details by Friday.", startSec: 3 },
];

beforeEach(() => {
  ledger = new Ledger(":memory:");
  cfg = {
    calls: {
      enabled: true,
      bridge: { provider: "oneshot", record: "always" },
    },
  };
  listedCallerIds.clear();
  responses.length = 0;
  prompts.length = 0;
  timeouts.length = 0;
  events.length = 0;
  getSharedDb().forCallingWallet("test-wallet").deleteMemberPhone("");
  getSharedDb().forCallingWallet("test-wallet").deleteMemberPhone("mia@example.com");
});
afterEach(async () => {
  await settleBridgedCallWork();
  ledger.close();
});

describe("startBridgedCall", () => {
  it("refuses with a plain 409 and writes nothing when the call may not be placed", async () => {
    const id = prospect();
    const bridge = fakeBridge();
    const start = (over: Record<string, unknown> = {}) =>
      startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge, ...over }).then(
        () => null,
        (e: { status: number; message: string }) => [e.status, e.message] as const,
      );

    cfg = { calls: { enabled: false } };
    expect(await start()).toEqual([409, "calls are off for this workspace"]);
    cfg = { calls: { enabled: true, bridge: null } };
    expect(await start()).toEqual([409, "bridged calls are off for this workspace"]);
    cfg = { calls: { enabled: true } };
    expect((await start({ bridge: null }))?.[1]).toMatch(/OneShot wallet/);
    expect((await start())?.[1]).toMatch(/verify your phone/);
    getSharedDb()
      .forCallingWallet("test-wallet")
      .setMemberPhone({ member: "", phone: MEMBER, status: "verifying" });
    expect((await start())?.[1]).toMatch(/verify your phone/);
    verifyOwner();
    expect(await start({ prospectId: 999 })).toEqual([404, "prospect not found"]);
    expect(await start({ now: new Date("2026-11-18T09:00:00Z") })).toEqual([
      409,
      expect.stringMatching(/outside their call hours: it is 03:00 there; calls open .*09:00/),
    ]);
    cfg = { calls: { enabled: true }, doNotContact: { domains: ["acme.test"] } };
    expect(await start()).toEqual([409, "contact with this person is not allowed"]);
    cfg = { calls: { enabled: true } };
    const noNumber = prospect({ email: "nonum@else.test", phone: null, name: "No Number" });
    expect(await start({ prospectId: noNumber })).toEqual([
      409,
      "no usable number for this person",
    ]);
    const self = prospect({ email: "self@else.test", phone: MEMBER, name: "Self" });
    expect(await start({ prospectId: self })).toEqual([409, "that is your own number"]);
    recordCall(id, { outcome: "do_not_contact" });
    expect(await start()).toEqual([409, "contact with this person is not allowed"]);

    expect(bridge.start).not.toHaveBeenCalled();
    expect(ledger.listCallsForProspect(id).filter((c) => c.provider === "oneshot")).toEqual([]);
  });

  it("rejects a caller ID replaced outside GTM before requesting a paid bridge", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    listedCallerIds.set(MEMBER, "replacement-id");
    listedCallerIds.set(PROSPECT, "bound-id");
    await expect(
      startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/caller ID changed/) });
    expect(bridge.isVerified).toHaveBeenCalledWith(MEMBER, "bound-id");
    expect(bridge.start).not.toHaveBeenCalled();
    expect(listedCallerIds.get(MEMBER)).toBe("replacement-id");
    expect((await callsMe(null, { bridge })).phone.status).toBe("none");
  });

  it("does not spend when the prospect opts out during caller ID verification", async () => {
    verifyOwner();
    const prospectId = prospect();
    const bridge = fakeBridge({
      isVerified: vi.fn(async () => {
        recordCall(prospectId, { outcome: "do_not_contact" });
        return true;
      }),
    });
    await expect(
      startBridgedCall({ prospectId, member: null, now: IN_WINDOW, bridge }),
    ).rejects.toMatchObject({ status: 409 });
    expect(bridge.start).not.toHaveBeenCalled();
  });

  it("keeps historical provider references local", async () => {
    const bridge = fakeBridge();
    const id = ledger.insertCall({
      prospectId: prospect(),
      startedAt: IN_WINDOW.toISOString(),
      provider: "bridge",
      callRef: "legacy-id",
      status: "ended",
      transcriptStatus: "none",
    });
    expect((await refreshBridgedCall(id, { bridge })).provider).toBe("bridge");
    await expect(discardBridgedRecording(id, { bridge })).rejects.toMatchObject({ status: 404 });
    expect(bridge.status).not.toHaveBeenCalled();
    expect(bridge.deleteRecording).not.toHaveBeenCalled();
  });

  it("rings the member, dials the prospect and writes the call with its member", async () => {
    listedCallerIds.set(MEMBER, "bound-id");
    getSharedDb().forCallingWallet("test-wallet").setMemberPhone({
      member: "mia@example.com",
      phone: MEMBER,
      status: "verified",
      callerId: "bound-id",
    });
    const id = prospect();
    const bridge = fakeBridge();
    const call = await startBridgedCall({
      prospectId: id,
      playName: "renewals",
      member: "mia@example.com",
      now: IN_WINDOW,
      bridge,
    });
    expect(bridge.start).toHaveBeenCalledWith(
      expect.objectContaining({
        memberPhone: MEMBER,
        prospectPhone: PROSPECT,
        record: "always",
        maxMinutes: 10,
        idempotencyKey: expect.any(String),
      }),
    );
    expect(call).toMatchObject({
      prospectId: id,
      playName: "renewals",
      member: "mia@example.com",
      provider: "oneshot",
      status: "ringing_founder",
      transcriptStatus: "pending",
      outcome: null,
    });
    expect(ledger.getBridgedCall(call.id)).toMatchObject({
      callId: "CA1",
      phone: PROSPECT,
      memberPhone: MEMBER,
      bridgedAt: null,
    });
  });

  it("copies the offer onto the call at the start, and an offer switch leaves it", async () => {
    verifyOwner();
    const id = prospect();
    ledger.enrollCadence({
      prospectId: id,
      playName: "renewals",
      nextDueAt: IN_WINDOW.toISOString(),
      offer: storedOffer("Audit your renewals"),
    });
    const snapshot = (evidence: string[]) => {
      const kept = {
        key: ledger.offerVersionKey(storedOffer("Audit your renewals").offer)!,
        offer: "Audit your renewals",
        steps: "a list in a week",
        evidence,
      };
      return { ...kept, ref: offerSnapshotRef(kept) };
    };
    const first = snapshot(["40 vendors"]);
    const bridge = fakeBridge();
    const start = (offerKey?: string, offerRef?: string) =>
      startBridgedCall({
        prospectId: id,
        playName: "renewals",
        member: null,
        now: IN_WINDOW,
        bridge,
        ...(offerKey ? { offerKey } : {}),
        ...(offerRef ? { offerRef } : {}),
      });
    // Started with no brief named: the offer in force, marked as only that.
    const call = await start();
    expect(call.offer).toEqual({ key: first.key, offer: first.offer, unverified: true });
    ledger.setCadenceOffer({
      prospectId: id,
      playName: "renewals",
      offer: storedOffer("Cut one vendor").offer,
    });
    // Logged after the switch: the call still says what it was made with.
    recordCall(id, { outcome: "interested", callId: call.id });
    expect(ledger.getCallOffer(call.id)).toEqual({ ...first, unverified: true });

    // The brief the member reads names its offer: the call takes that one.
    endLiveCalls();
    ledger.enrollCadence({
      prospectId: id,
      playName: "renewals",
      nextDueAt: IN_WINDOW.toISOString(),
      offer: storedOffer("Cut one vendor"),
    });
    const brief = {
      opener: "o",
      offer: "x",
      questions: [],
      objections: [],
      voicemail: "v",
      gatekeeper: null,
      offerSnapshot: first,
    };
    ledger.saveCallBrief({ prospectId: id, playName: "renewals", brief });
    expect(ledger.getCallOffer((await start(first.key)).id)).toEqual(first);
    endLiveCalls();
    // An earlier brief of that offer, read with other evidence: its ref picks it.
    const earlier = snapshot(["31 vendors"]);
    ledger.recordOfferShown({ prospectId: id, playName: "renewals", offer: earlier });
    expect(ledger.getCallOffer((await start(first.key, earlier.ref)).id)).toEqual(earlier);
    endLiveCalls();
    // The brief read was written with no offer: the call keeps none.
    const none = await startBridgedCall({
      prospectId: id,
      playName: "renewals",
      member: null,
      now: IN_WINDOW,
      bridge,
      noOffer: true,
    });
    expect(none).not.toHaveProperty("offer");
    expect(ledger.getCallOffer(none.id)).toBeNull();
    endLiveCalls();
    // The brief read kept no record of its offer: the one in force, marked as only that.
    const older = await startBridgedCall({
      prospectId: id,
      playName: "renewals",
      member: null,
      now: IN_WINDOW,
      bridge,
      offerUnrecorded: true,
    });
    expect(older.offer).toMatchObject({ offer: "Cut one vendor", unverified: true });
    endLiveCalls();
    // A brief nothing kept: the offer now in force, marked as only that.
    expect((await start("f".repeat(16))).offer).toEqual({
      key: ledger.offerVersionKey(storedOffer("Cut one vendor").offer)!,
      offer: "Cut one vendor",
      unverified: true,
    });
  });

  it("does not record when record is off, and writes nothing when the provider refuses", async () => {
    verifyOwner();
    const id = prospect();
    cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: false } } };
    const bridge = fakeBridge();
    const call = await startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge });
    expect(call.transcriptStatus).toBe("none");
    bridge.state = st("ringing_prospect", null, false);
    await refreshBridgedCall(call.id, { bridge, now: IN_WINDOW });
    expect(vi.mocked(bridge.start).mock.calls[0]![0].record).toBe(false);

    endLiveCalls();
    const refusing = fakeBridge({
      start: async () => {
        throw new CallBridgeError("OneShot: The number is unverified", 400, "provider_error");
      },
    });
    await expect(
      startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge: refusing }),
    ).rejects.toMatchObject({ status: 502, message: "OneShot: The number is unverified" });
    expect(ledger.listCallsForProspect(id)).toHaveLength(1);
  });
});

describe("a bridged call placed from a first-call row", () => {
  /** An approved queue row on the call channel linked to the prospect. */
  function waitingRow(prospectId: number, dedupeKey: string): number {
    const id = ledger.enqueueTarget({
      playName: "renewals",
      payload: { name: "Dana", phone: PROSPECT },
      dedupeKey,
      source: "test",
    })!;
    ledger.setQueueChannel(id, "call");
    // Approved a minute before the calls below are placed (`IN_WINDOW`).
    vi.useFakeTimers({ toFake: ["Date"], now: IN_WINDOW.getTime() - 60_000 });
    ledger.setQueueStatus({ id, status: "approved" });
    vi.useRealTimers();
    ledger.setQueueProspectId(id, prospectId);
    return id;
  }

  it("records the row it was placed from in the call's own write, and its log settles that row", async () => {
    verifyOwner();
    const prospectId = prospect();
    const shown = waitingRow(prospectId, "shown");
    const other = waitingRow(prospectId, "other");
    const insert = vi.spyOn(ledger, "insertCall");
    const bind = vi.spyOn(ledger, "setCallFirstTouchRow");
    const call = await startBridgedCall({
      prospectId,
      member: null,
      now: IN_WINDOW,
      bridge: fakeBridge(),
      firstTouchQueueId: shown,
    });
    // One write holds the provider's call and the choice: nothing is added to it afterwards.
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0]![0]).toMatchObject({ firstTouchChoice: shown, callRef: "CA1" });
    expect(bind).not.toHaveBeenCalled();
    expect(ledger.callFirstTouchChoice(call.id)).toBe(shown);
    // A choice is not a settlement, and the call is the row's play's.
    expect(call.firstTouchQueueId).toBeUndefined();
    expect(call.playName).toBe("renewals");
    // Saved from a panel that names another row: the start's choice stands.
    const saved = recordCall(prospectId, {
      outcome: "interested",
      callId: call.id,
      firstTouchQueueId: other,
    });
    expect(saved.firstTouchQueueId).toBe(shown);
    expect(ledger.getQueueRow(shown)!.status).toBe("sent");
    expect(ledger.getQueueRow(other)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("records that it was placed from no row, and when the start did not say", async () => {
    verifyOwner();
    const prospectId = prospect();
    const waiting = waitingRow(prospectId, "waiting");
    for (const [firstTouchQueueId, choice] of [
      [null, null],
      [undefined, undefined],
    ] as const) {
      const call = await startBridgedCall({
        prospectId,
        member: null,
        now: IN_WINDOW,
        bridge: fakeBridge(),
        ...(firstTouchQueueId === null ? { firstTouchQueueId } : {}),
      });
      expect(ledger.callFirstTouchChoice(call.id)).toBe(choice);
      // Saved from a first-call panel: the request's row is not this call's.
      const saved = recordCall(prospectId, {
        outcome: "no_answer",
        callId: call.id,
        firstTouchQueueId: waiting,
      });
      expect(saved.firstTouchQueueId).toBeUndefined();
      expect(saved).not.toHaveProperty("notice");
      // Over, so the member can place the next one.
      ledger.updateBridgedCall(call.id, { status: "ended" });
    }
    expect(ledger.getQueueRow(waiting)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("records no row when the one named is not this prospect's", async () => {
    verifyOwner();
    const prospectId = prospect();
    const stranger = prospect({ name: "Lee Park", email: "lee@acme.test" });
    const theirs = waitingRow(stranger, "theirs");
    const call = await startBridgedCall({
      prospectId,
      playName: "other-play",
      member: null,
      now: IN_WINDOW,
      bridge: fakeBridge(),
      firstTouchQueueId: theirs,
    });
    expect(ledger.callFirstTouchChoice(call.id)).toBeNull();
    expect(call.playName).toBe("other-play");
    const saved = recordCall(prospectId, { outcome: "interested", callId: call.id });
    expect(saved.firstTouchQueueId).toBeUndefined();
    expect(ledger.getQueueRow(theirs)).toMatchObject({ status: "approved", channel: "call" });
  });

  it("refuses a start that names one of their rows and another play, before anything is dialled", async () => {
    verifyOwner();
    const prospectId = prospect();
    const shown = waitingRow(prospectId, "shown");
    const bridge = fakeBridge();
    await expect(
      startBridgedCall({
        prospectId,
        playName: "other-play",
        member: null,
        now: IN_WINDOW,
        bridge,
        firstTouchQueueId: shown,
      }),
    ).rejects.toMatchObject({
      status: 400,
      message:
        "This call was opened from their renewals row: it belongs to that play, not other-play.",
    });
    expect(bridge.start).not.toHaveBeenCalled();
    expect(ledger.listCallsForProspect(prospectId)).toEqual([]);
  });
});

describe("the hold before the prospect is dialled", () => {
  async function held(bridge: Fake): Promise<number> {
    verifyOwner();
    return (
      await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })
    ).id;
  }

  it("waits while detection runs, then dials once for a person, even with two polls at once", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    bridge.state = st("ringing_prospect", null, false, null);
    expect((await refreshBridgedCall(id, { bridge, now: IN_WINDOW })).status).toBe(
      "ringing_founder",
    );
    expect(bridge.connect).not.toHaveBeenCalled();
    bridge.state = st("ringing_prospect", null, false, "human");
    const [a, b] = await Promise.all([
      refreshBridgedCall(id, { bridge, now: IN_WINDOW }),
      refreshBridgedCall(id, { bridge, now: IN_WINDOW }),
    ]);
    expect([a.status, b.status]).toEqual(["ringing_prospect", "ringing_prospect"]);
    expect(bridge.connect).toHaveBeenCalledTimes(1);
    expect(bridge.connect).toHaveBeenCalledWith("CA1");
    bridge.state = st("connected", 5, true);
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    expect(bridge.connect).toHaveBeenCalledTimes(1);
    expect(ledger.getCall(id)?.status).toBe("connected");
  });

  it("leaves a call another poll claimed as that poll wrote it", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    bridge.state = st("ringing_prospect", null, false, "human");
    vi.spyOn(ledger, "claimBridge").mockImplementationOnce(() => {
      ledger.updateBridgedCall(id, { status: "ended" });
      return false;
    });
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    expect(ledger.getCall(id)?.status).toBe("ended");
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it("checks the opt-outs and their hours again before dialling them", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    recordCall(ledger.getCall(id)!.prospectId, { outcome: "do_not_contact" });
    bridge.state = st("ringing_prospect", null, false, "human");
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW })).toMatchObject({
      status: "failed",
      statusReason: "contact with them is no longer allowed, so nobody was dialled",
    });
    const other = await startBridgedCall({
      prospectId: prospect({ email: "b@acme.test", phone: "+15126531188", name: "Bo" }),
      member: null,
      now: IN_WINDOW,
      bridge,
    });
    // 17:30 in Chicago: the window closed while the member's phone rang.
    const closed = new Date("2026-11-18T23:30:00Z");
    expect(await refreshBridgedCall(other.id, { bridge, now: closed })).toMatchObject({
      status: "failed",
      statusReason: "their call hours closed, so nobody was dialled",
    });
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.hangUp).toHaveBeenCalledTimes(2);
  });

  it("waits for a confirmed human on the caller leg", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    bridge.state = st("ringing_founder", null, false, "unknown");
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it("hangs up a voicemail or fax without dialling anyone", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    bridge.state = st("ringing_founder", null, false, "machine");
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      status: "failed",
      statusReason: "it went to your voicemail, so nobody was dialled",
      transcriptStatus: "none",
    });
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.hangUp).toHaveBeenCalledWith("CA1");
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
  });

  it("queues deletion of member-only audio if the prospect never answers", async () => {
    const bridge = fakeBridge();
    const id = bridged(await held(bridge));
    bridge.state = st("ended", null, false, "human");
    vi.mocked(bridge.deleteRecording).mockResolvedValueOnce(false);
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      transcriptStatus: "none",
      discard: "pending",
    });
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(bridge.transcript).not.toHaveBeenCalled();
    await sweepBridgedCalls({ bridge, now: new Date(IN_WINDOW.getTime() + 120000) });
    expect(ledger.getCall(id)?.discard).toBe("done");
  });

  it("says so when the hold ran out with nobody dialled, or the member never answered", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    bridge.state = st("ended", null, false, "human");
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      status: "ended",
      statusReason: "the call ended before they were dialled",
      transcriptStatus: "none",
    });
    const other = await startBridgedCall({
      prospectId: prospect({ email: "b@acme.test", phone: "+15126531188", name: "Bo" }),
      member: null,
      now: IN_WINDOW,
      bridge,
    });
    bridge.state = st("failed", null, false, null);
    expect((await refreshBridgedCall(other.id, { bridge, now: IN_WINDOW })).statusReason).toBe(
      "your phone did not pick up (busy, declined or unanswered)",
    );
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it("fails the call when dialling is refused, and waits when its outcome is unknown", async () => {
    const refusing = fakeBridge({
      connect: async () => {
        throw new CallBridgeError("OneShot: Call is not in-progress", 400);
      },
    });
    const id = await held(refusing);
    refusing.state = st("ringing_prospect", null, false, "human");
    expect(await refreshBridgedCall(id, { bridge: refusing, now: IN_WINDOW })).toMatchObject({
      status: "failed",
      statusReason: "could not dial them: OneShot: Call is not in-progress",
    });
    expect(refusing.hangUp).toHaveBeenCalled();

    const unsure = fakeBridge({
      connect: async () => {
        throw new CallBridgeError("timed out", 0, "provider_error", true);
      },
    });
    const other = await startBridgedCall({
      prospectId: prospect({ email: "b@acme.test", phone: "+15126531188", name: "Bo" }),
      member: null,
      now: IN_WINDOW,
      bridge: unsure,
    });
    unsure.state = st("ringing_prospect", null, false, "human");
    expect((await refreshBridgedCall(other.id, { bridge: unsure, now: IN_WINDOW })).status).toBe(
      "ringing_prospect",
    );
    expect(unsure.hangUp).not.toHaveBeenCalled();
  });
});

describe("a start whose outcome is unclear", () => {
  it("records a timed-out start as failed with a plain message and never retries it", async () => {
    verifyOwner();
    const id = prospect();
    const bridge = fakeBridge({
      start: vi.fn(async () => {
        throw new CallBridgeError("timed out", 0, "provider_error", true);
      }),
    });
    await expect(
      startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge }),
    ).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/may still ring/) });
    await expect(
      startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge }),
    ).rejects.toMatchObject({ status: 409 });
    expect(bridge.start).toHaveBeenCalledTimes(1);
    expect(ledger.listCallsForProspect(id)).toEqual([
      expect.objectContaining({
        provider: "oneshot",
        status: "failed",
        statusReason: expect.stringMatching(/check it before calling again/),
      }),
    ]);
  });

  it("hangs up a call it could not write down, and logs its reference when that fails too", async () => {
    verifyOwner();
    const id = prospect();
    const bridge = fakeBridge();
    const spy = vi.spyOn(ledger, "insertCall").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await expect(
      startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge }),
    ).rejects.toThrow("database is locked");
    expect(bridge.hangUp).toHaveBeenCalledWith("CA1");
    expect(events.find(([n]) => n === "call.untracked")).toBeUndefined();

    // The failed database write keeps its durable claim until reconciliation.
    ledger.finishBridgeStart(vi.mocked(bridge.start).mock.calls[0]![0].idempotencyKey);
    vi.mocked(bridge.hangUp).mockRejectedValueOnce(new Error("down"));
    spy.mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await expect(
      startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge }),
    ).rejects.toThrow("database is locked");
    expect(events.find(([n]) => n === "call.untracked")?.[1]).toMatchObject({ call_ref: "CA1" });
  });
});

describe("a prospect who declined recording", () => {
  async function recorded(bridge: Fake): Promise<number> {
    verifyOwner();
    const id = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("ended", 61, true);

    bridge.tx = { status: "ready", lines: LINES };
    responses.push(JSON.stringify({ outcome: "interested", note: "n", commitments: [] }));
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true });
    expect(ledger.getCall(id)?.transcriptStatus).toBe("ready");
    return id;
  }

  it("keeps a discard pending across wallet rotation and never sends it to the new wallet", async () => {
    const original = fakeBridge();
    const id = await recorded(original);
    const other = fakeBridge({ wallet: async () => "new-wallet" });
    expect(ledger.getBridgedCall(id)?.bridgeWallet).toBe("test-wallet");
    expect(ledger.getCall(id)).not.toHaveProperty("bridgeWallet");
    await expect(
      discardBridgedRecording(id, { bridge: other, now: IN_WINDOW }),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/original OneShot wallet/),
    });
    expect(ledger.getCall(id)).toMatchObject({ transcript: null, discard: "pending" });
    await sweepBridgedCalls({ bridge: other, now: IN_WINDOW });
    expect(other.deleteRecording).not.toHaveBeenCalled();
    await expect(
      startBridgedCall({
        prospectId: ledger.getCall(id)!.prospectId,
        member: null,
        now: IN_WINDOW,
        bridge: other,
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/original OneShot wallet/),
    });
    await sweepBridgedCalls({ bridge: original, now: IN_WINDOW });
    expect(original.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(ledger.getCall(id)?.discard).toBe("done");
  });

  it("prevents a wallet change from bypassing unresolved charges in this ledger", async () => {
    const db = getSharedDb();
    const token = crypto.randomUUID();
    const key = crypto.randomUUID();
    db.claimPayment(key, "old-wallet", "bridgeCall", token, {
      workspace: "acme",
      ledgerIdentity: ledger.ledgerIdentity(),
      amountUsd: 1,
    });
    try {
      await expect(
        startBridgedCall({
          prospectId: prospect(),
          member: null,
          now: IN_WINDOW,
          bridge: fakeBridge(),
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/original OneShot wallet/),
      });
    } finally {
      db.resolvePayment(key, token, "test cleanup");
    }
  });

  it("deletes the provider's transcripts and recording and keeps none of it", async () => {
    const bridge = fakeBridge();
    const id = await recorded(bridge);
    const prospectId = ledger.getCall(id)!.prospectId;
    // Logged first with a promise from the transcript: the deletion drops it too.
    recordCall(prospectId, { outcome: "not_interested", callId: id, commitments: ["send it"] });
    const out = await discardBridgedRecording(id, { bridge, now: IN_WINDOW });
    expect(out).toMatchObject({
      outcome: "not_interested",
      transcriptStatus: "none",
      transcript: null,
      suggestion: null,
    });
    expect(out).not.toHaveProperty("commitments");
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(ledger.getBridgedCall(id)).toMatchObject({
      discardPending: false,
      recordingId: null,
      transcriptId: null,
    });
    // Nothing is transcribed again.
    expect(await sweepBridgedCalls({ bridge, now: IN_WINDOW })).toEqual({ checked: 0, gaveUp: 0 });
  });

  it("hangs up a live call and deletes the recording once it is processed", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    const id = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("connected", 5, true);
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    vi.mocked(bridge.hangUp).mockImplementationOnce(async () => {
      bridge.state = st("ended", 8, true);
    });
    vi.mocked(bridge.deleteRecording).mockResolvedValueOnce(false);
    await discardBridgedRecording(id, { bridge, now: IN_WINDOW });
    expect(bridge.hangUp).toHaveBeenCalledWith("CA1");
    expect(bridge.deleteRecording).toHaveBeenCalledOnce();
    expect(ledger.getBridgedCall(id)?.discardPending).toBe(true);
    expect(
      (await sweepBridgedCalls({ bridge, now: new Date(IN_WINDOW.getTime() + 60000) })).checked,
    ).toBe(1);
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(bridge.transcript).not.toHaveBeenCalled();
    expect(ledger.getBridgedCall(id)?.discardPending).toBe(false);
  });

  it("needs no outcome, and retries a hang-up that failed while the call is live", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    const id = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("connected", 5, true);
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    vi.mocked(bridge.hangUp).mockRejectedValue(new CallBridgeError("OneShot: down", 503));
    const out = await discardBridgedRecording(id, { bridge, now: IN_WINDOW });
    expect(out.outcome).toBeNull();
    expect(ledger.getBridgedCall(id)?.discardPending).toBe(true);
    const tries = vi.mocked(bridge.hangUp).mock.calls.length;
    expect(tries).toBeGreaterThanOrEqual(2);
    vi.mocked(bridge.hangUp).mockReset();
    vi.mocked(bridge.hangUp).mockImplementation(async () => {
      bridge.state = st("ended", 9, true);
    });
    await sweepBridgedCalls({ bridge, now: IN_WINDOW });
    expect(bridge.hangUp).toHaveBeenCalledWith("CA1");

    await sweepBridgedCalls({ bridge, now: IN_WINDOW });
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(bridge.transcript).not.toHaveBeenCalled();
  });

  it("drops a transcript returned after a concurrent discard", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    const id = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("ended", 30, true);
    vi.mocked(bridge.transcript).mockImplementationOnce(async () => {
      ledger.markRecordingDiscard(id);
      return { status: "ready", lines: LINES };
    });
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true });
    expect(ledger.getCall(id)).toMatchObject({
      transcript: null,
      suggestion: null,
      discard: "pending",
    });
    expect(prompts).toEqual([]);
  });

  it("is still deleted after the sweep's lookback has passed", async () => {
    const bridge = fakeBridge();
    const id = ledger.insertCall({
      prospectId: prospect(),
      startedAt: new Date(IN_WINDOW.getTime() - 5 * 24 * 3600_000).toISOString(),
      provider: "oneshot",
      callRef: "CAold",
      status: "ended",
      transcriptStatus: "pending",
    });
    ledger.updateBridgedCall(id, { recordingId: "REold" });
    ledger.markRecordingDiscard(id);
    expect((await sweepBridgedCalls({ bridge, now: IN_WINDOW })).checked).toBe(1);
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CAold");
    expect(ledger.getBridgedCall(id)?.discardPending).toBe(false);
  });
});

describe("recording only once the prospect agreed (ask)", () => {
  beforeEach(() => {
    cfg = {
      calls: {
        enabled: true,
        bridge: { provider: "oneshot", record: "ask" },
      },
    };
    verifyOwner();
  });

  async function connected(bridge: Fake): Promise<number> {
    const call = await startBridgedCall({
      prospectId: prospect(),
      member: null,
      now: IN_WINDOW,
      bridge,
    });
    expect(call.transcriptStatus).toBe("none");
    bridge.state = st("ringing_prospect", null, false, "human");
    await refreshBridgedCall(call.id, { bridge, now: IN_WINDOW });
    expect(vi.mocked(bridge.start).mock.calls[0]![0].record).toBe("ask");
    return call.id;
  }

  it("dials without recording, then records once from Record, and transcribes that", async () => {
    const bridge = fakeBridge();
    const id = await connected(bridge);
    await expect(startBridgedRecording(id, { bridge })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/only while you are connected/),
    });
    bridge.state = st("connected", 5, true);
    const [a, b] = await Promise.all([
      startBridgedRecording(id, { bridge }),
      startBridgedRecording(id, { bridge }),
    ]);
    expect([a.transcriptStatus, b.transcriptStatus]).toEqual(["pending", "pending"]);
    expect(bridge.setRecordingPaused).toHaveBeenCalledTimes(1);
    expect(bridge.setRecordingPaused).toHaveBeenCalledWith("CA1", false);

    bridge.state = st("ended", 40, true);

    bridge.tx = { status: "ready", lines: LINES };
    responses.push(JSON.stringify({ outcome: "interested", note: "n", commitments: [] }));
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      transcriptStatus: "ready",
      transcript: LINES,
    });
    expect(timeouts).toEqual([60_000]);
  });

  it("applies Stop after an in-flight first Record, so capture stays stopped", async () => {
    const bridge = fakeBridge();
    const id = await connected(bridge);
    bridge.state = st("connected", 5, true);
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const applied: boolean[] = [];
    vi.mocked(bridge.setRecordingPaused).mockImplementation(async (_callId, paused) => {
      if (!paused) {
        first.resolve();
        await release.promise;
      }
      applied.push(paused);
    });
    const record = startBridgedRecording(id, { bridge });
    await first.promise;
    const stop = setBridgedRecordingPaused(id, true, { bridge });
    await new Promise((resolve) => setTimeout(resolve, 0));
    release.resolve();
    await Promise.all([record, stop]);
    expect(applied).toEqual([false, true]);
    expect(ledger.getCall(id)?.recordingPaused).toBe(true);
  });

  it("keeps a call nobody recorded at no transcript", async () => {
    const bridge = fakeBridge();
    const id = await connected(bridge);
    bridge.state = st("ended", 40, true);

    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      transcriptStatus: "none",
    });
    expect(bridge.transcript).not.toHaveBeenCalled();
  });

  it("goes back to unrecorded when OneShot refuses, stays pending when it is unsure", async () => {
    const bridge = fakeBridge();
    const id = await connected(bridge);
    bridge.state = st("connected", 5, true);
    vi.mocked(bridge.setRecordingPaused).mockRejectedValueOnce(
      new CallBridgeError("OneShot: Call is not in-progress", 400, "provider_error"),
    );
    await expect(startBridgedRecording(id, { bridge })).rejects.toMatchObject({ status: 502 });
    expect(ledger.getCall(id)?.transcriptStatus).toBe("none");
    vi.mocked(bridge.setRecordingPaused).mockRejectedValueOnce(
      new CallBridgeError("timed out", 0, "provider_error", true),
    );
    await expect(startBridgedRecording(id, { bridge })).rejects.toMatchObject({
      status: 502,
      message: expect.stringMatching(/may be recording/),
    });
    expect(ledger.getCall(id)?.transcriptStatus).toBe("pending");
  });

  it("refuses with recording off, and for a call that is not bridged", async () => {
    const bridge = fakeBridge();
    const id = await connected(bridge);
    cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: false } } };
    await expect(startBridgedRecording(id, { bridge })).rejects.toMatchObject({ status: 409 });
    await expect(startBridgedRecording(9999, { bridge })).rejects.toMatchObject({ status: 404 });
    expect(bridge.setRecordingPaused).not.toHaveBeenCalled();
  });
});

describe("following a bridged call", () => {
  async function placed(bridge: Fake): Promise<number> {
    verifyOwner();
    const id = prospect();
    return bridged(
      (await startBridgedCall({ prospectId: id, member: null, now: IN_WINDOW, bridge })).id,
    );
  }

  it("stores the live state, then advances recording, transcript and suggestion", async () => {
    const bridge = fakeBridge();
    const id = await placed(bridge);
    const later = new Date(IN_WINDOW.getTime() + 60_000);
    bridge.state = st("connected", 12, true);
    expect(await refreshBridgedCall(id, { bridge, now: later, wait: true })).toMatchObject({
      status: "connected",
      durationSec: 12,
      transcriptStatus: "pending",
    });
    expect(bridge.transcript).not.toHaveBeenCalled();

    bridge.state = st("ended", 61, true);

    expect(await refreshBridgedCall(id, { bridge, now: later, wait: true })).toMatchObject({
      status: "ended",
      durationSec: 61,
      transcriptStatus: "pending",
    });
    expect(bridge.transcript).toHaveBeenCalledWith("CA1");
    bridge.tx = { status: "ready", lines: LINES };
    responses.push(
      JSON.stringify({
        outcome: "interested",
        note: "Wants details.",
        commitments: ["send details by Friday"],
      }),
    );
    const done = await refreshBridgedCall(id, { bridge, now: later, wait: true });
    expect(done).toMatchObject({
      transcriptStatus: "ready",
      transcript: LINES,
      suggestion: {
        outcome: "interested",
        note: "Wants details.",
        commitments: ["send details by Friday"],
      },
      outcome: null,
    });
    expect(prompts[0]).toContain("prompt:call-outcome");
    expect(prompts[0]).toContain("[0:03] PROSPECT: Send me the details by Friday.");
    expect(bridge.status).toHaveBeenCalledTimes(2);

    // Nothing left to do: a later read asks the provider nothing.
    await refreshBridgedCall(id, { bridge, now: later, wait: true });
    expect(bridge.status).toHaveBeenCalledTimes(2);
    expect(bridge.transcript).toHaveBeenCalledTimes(2);

    // The member confirms it: the bridged call keeps its own number and member.
    const logged = recordCall(done.prospectId, { outcome: "interested", callId: id }, later, "x@y");
    expect(logged).toMatchObject({ id, outcome: "interested", member: null, provider: "oneshot" });
  });

  it("respects OneShot deletion without writing a late transcript", async () => {
    const bridge = fakeBridge();
    const id = await placed(bridge);
    bridge.state = st("ended", 30, true);
    bridge.tx = { status: "deleted" };
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      transcript: null,
      discard: "done",
      transcriptStatus: "none",
    });
    expect(prompts).toEqual([]);
  });

  it("returns at once without wait, the work finishing in the background", async () => {
    const bridge = fakeBridge();
    const id = await placed(bridge);
    bridge.state = st("ended", 30, true);

    bridge.tx = { status: "ready", lines: LINES };
    responses.push("not json");
    const first = await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    expect(first.status).toBe("ended");
    await settleBridgedCallWork();
    expect(ledger.getCall(id)).toMatchObject({
      transcriptStatus: "ready",
      suggestion: { outcome: "not_now", note: "", commitments: [] },
    });
  });

  it("records nothing when the prospect never answered, and marks a failed transcript", async () => {
    const bridge = fakeBridge();
    const unanswered = await placed(bridge);
    bridge.state = st("ended", null, false);
    expect(
      await refreshBridgedCall(unanswered, { bridge, now: IN_WINDOW, wait: true }),
    ).toMatchObject({ status: "ended", transcriptStatus: "none" });
    expect(bridge.transcript).not.toHaveBeenCalled();

    const other = prospect({ email: "b@acme.test", phone: "+15126531188", name: "Bo" });
    const id = bridged(
      (await startBridgedCall({ prospectId: other, member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("ended", 40, true);

    bridge.tx = { status: "failed" };
    expect(await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true })).toMatchObject({
      transcriptStatus: "failed",
    });
  });

  it("records the platform's no-transcript result without inventing a transcript", async () => {
    const bridge = fakeBridge();
    const id = await placed(bridge);
    bridge.state = st("ended", 20, true);
    bridge.tx = { status: "none" };
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW, wait: true });
    expect(ledger.getCall(id)).toMatchObject({ transcriptStatus: "none", transcript: null });
    expect(prompts).toEqual([]);
  });

  it("marks a call the provider no longer has failed, and hangs up through the bridge", async () => {
    const bridge = fakeBridge();
    const id = await placed(bridge);
    await hangUpBridgedCall(id, { bridge });
    expect(bridge.hangUp).toHaveBeenCalledWith("CA1");
    vi.mocked(bridge.status).mockRejectedValueOnce(
      new CallBridgeError("Call provider: not found", 404, "gone"),
    );
    expect((await refreshBridgedCall(id, { bridge, wait: true })).status).toBe("failed");
    await expect(hangUpBridgedCall(12345, { bridge })).rejects.toMatchObject({ status: 404 });
    // A tel: call is returned as stored.
    const tel = recordCall(ledger.getCall(id)!.prospectId, { outcome: "no_answer" });
    expect(await refreshBridgedCall(tel.id, { bridge })).toEqual(tel);
  });
});

describe("sweepBridgedCalls", () => {
  it("finishes a call whose tab closed and gives up on a stale transcript", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    const orphan = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    const stale = ledger.insertCall({
      prospectId: prospect({ email: "old@acme.test", name: "Old" }),
      startedAt: new Date(IN_WINDOW.getTime() - 7 * 3600_000).toISOString(),
      provider: "oneshot",
      callRef: "CAold",
      status: "ended",
      transcriptStatus: "pending",
    });
    bridge.state = st("ended", 61, true);

    bridge.tx = { status: "ready", lines: LINES };
    responses.push(
      JSON.stringify({ outcome: "meeting_booked", note: "Tue 10am.", commitments: [] }),
    );
    const now = new Date(IN_WINDOW.getTime() + 10 * 60_000);
    expect(await sweepBridgedCalls({ bridge, now })).toEqual({ checked: 1, gaveUp: 1 });
    expect(ledger.getCall(orphan)).toMatchObject({
      status: "ended",
      transcriptStatus: "ready",
      suggestion: { outcome: "meeting_booked" },
    });
    expect(ledger.getCall(stale)?.transcriptStatus).toBe("failed");
    // Done: the next sweep has nothing left.
    expect(await sweepBridgedCalls({ bridge, now })).toEqual({ checked: 0, gaveUp: 0 });
  });

  it("still deletes member-only audio when a delayed sweep expires the transcript first", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    const id = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("ended", null, false);
    vi.mocked(bridge.deleteRecording).mockResolvedValueOnce(false);
    const now = new Date(IN_WINDOW.getTime() + 7 * 3600_000);
    expect(await sweepBridgedCalls({ bridge, now })).toEqual({ checked: 1, gaveUp: 1 });
    expect(bridge.deleteRecording).toHaveBeenCalledWith("CA1");
    expect(ledger.getBridgedCall(id)?.discardPending).toBe(true);
    await sweepBridgedCalls({ bridge, now: new Date(now.getTime() + 60_000) });
    expect(bridge.deleteRecording).toHaveBeenCalledTimes(2);
    expect(ledger.getBridgedCall(id)?.discardPending).toBe(false);
    expect(bridge.transcript).not.toHaveBeenCalled();
  });

  it("preserves audio when the delayed status confirms the prospect answered", async () => {
    verifyOwner();
    const bridge = fakeBridge();
    const id = bridged(
      (await startBridgedCall({ prospectId: prospect(), member: null, now: IN_WINDOW, bridge })).id,
    );
    bridge.state = st("ended", 45, true);
    const now = new Date(IN_WINDOW.getTime() + 7 * 3600_000);
    expect(await sweepBridgedCalls({ bridge, now })).toEqual({ checked: 1, gaveUp: 1 });
    expect(ledger.getCall(id)?.transcriptStatus).toBe("failed");
    expect(bridge.deleteRecording).not.toHaveBeenCalled();
  });

  it("idles with calls off or no keys", async () => {
    const bridge = fakeBridge();
    cfg = { calls: { enabled: false } };
    expect(await sweepBridgedCalls({ bridge })).toEqual({ checked: 0, gaveUp: 0 });
    cfg = { calls: { enabled: true } };
    expect(await sweepBridgedCalls({ bridge: null })).toEqual({ checked: 0, gaveUp: 0 });
  });
});

describe("the suggested outcome", () => {
  it("parses the model's JSON and falls back safely", () => {
    expect(
      parseCallOutcome(
        '```json\n{"outcome":"not_interested","note":"  Has a tool.  ","commitments":["  ", "call in Q2", 3]}\n```',
        { prospectSpoke: true },
      ),
    ).toEqual({ outcome: "not_interested", note: "Has a tool.", commitments: ["call in Q2"] });
    expect(parseCallOutcome('{"outcome":"maybe"}', { prospectSpoke: true })).toEqual({
      outcome: "not_now",
      note: "",
      commitments: [],
    });
    expect(parseCallOutcome("garbage", { prospectSpoke: false }).outcome).toBe("no_answer");
    const many = parseCallOutcome(
      JSON.stringify({
        outcome: "interested",
        note: "x".repeat(2000),
        commitments: Array.from({ length: 9 }, (_, i) => `c${i}`),
      }),
      { prospectSpoke: true },
    );
    expect(many.note).toHaveLength(600);
    expect(many.commitments).toHaveLength(5);
  });

  it("carries a change of use case through the middle and keeps source IDs stable", async () => {
    const transcript = [
      "Another team manages it.",
      "What about cloud deployments?",
      "Hold tomorrow tentatively.",
    ].map((text, i) => ({
      text: text + " ".repeat(9100),
      speaker: "prospect" as const,
      startSec: i * 45,
    }));
    const finding = { label: "Opportunity", text: "Cloud deployments", line: 1 };
    responses.push(
      JSON.stringify({ outcome: "not_now", findings: [finding] }),
      JSON.stringify({ outcome: "interested", findings: [finding] }),
      JSON.stringify({
        outcome: "interested",
        note: "Tentative hold",
        findings: [
          finding,
          { ...finding, line: 20, label: "Outcome" },
          { line: 0, label: "Situation", text: "Unsupported" },
        ],
      }),
    );
    const result = await bridgeMod.suggestCallOutcome({
      transcript,
      prospectName: "Mario",
      company: null,
      cfg: cfg as never,
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).not.toContain("Cloud deployments");
    expect(prompts[2]).toContain("Cloud deployments");
    expect(result).toMatchObject({
      outcome: "interested",
      note: "Tentative hold",
      findings: [finding],
    });
    expect(result.partial).toBeUndefined();
  });

  it("stops a long analysis on opt-out, cancellation or the spend cap", async () => {
    const input = {
      transcript: Array.from({ length: 12 }, (_, i) => ({
        speaker: "prospect" as const,
        text: "Part " + i + " ".repeat(10000),
        startSec: i,
      })),
      prospectName: null,
      company: null,
      cfg: cfg as never,
    };
    responses.push('{"outcome":"do_not_contact"}');
    expect((await bridgeMod.suggestCallOutcome(input)).outcome).toBe("do_not_contact");
    expect(prompts).toHaveLength(1);
    responses.push(...Array(9).fill('{"outcome":"interested"}'));
    await bridgeMod.suggestCallOutcome({ ...input, cancelled: () => prompts.length === 2 });
    expect(prompts).toHaveLength(2);
    expect((await bridgeMod.suggestCallOutcome(input)).partial).toBe(true);
    expect(prompts).toHaveLength(10);
    expect(prompts.at(-1)).toContain("Part 11");
  });

  it("keeps the whole transcript in bounded parts", () => {
    const long = Array.from({ length: 2000 }, (_, i) => ({
      speaker: i % 2 ? ("prospect" as const) : ("founder" as const),
      text: `sentence ${i}`,
      startSec: i * 2,
    }));
    const parts = transcriptParts(long);
    expect(parts.every((p) => p.text.length <= 16000)).toBe(true);
    const text = parts.map((p) => p.text).join("\n");
    expect(text).toContain("[0:00] CALLER: sentence 0");
    expect(text).toContain("#1000 [33:20] CALLER: sentence 1000");
    expect(text).toContain("PROSPECT: sentence 1999");
  });
});

describe("member phones", () => {
  it("refuses a number another active member holds, whether or not OneShot lists it", async () => {
    getSharedDb().addMember({ email: "mia@example.com", role: "member" });
    getSharedDb()
      .forCallingWallet("test-wallet")
      .setMemberPhone({ member: "", phone: MEMBER, status: "verified", callerId: "caller-1" });
    const bridge = fakeBridge();
    listedCallerIds.set(MEMBER, "caller-1");
    await expect(verifyMemberPhone("mia@example.com", MEMBER, { bridge })).rejects.toMatchObject({
      status: 409,
      message: "that number is another member's phone",
    });
    expect((await callsMe("mia@example.com", { bridge })).phone.status).toBe("none");
    // A removed member's old phone holds nothing.
    getSharedDb().addMember({ email: "gone@example.com", role: "member" });
    getSharedDb().removeMember("gone@example.com");
    getSharedDb().forCallingWallet("test-wallet").setMemberPhone({
      member: "gone@example.com",
      phone: "+14155550199",
      status: "verified",
    });
    expect((await verifyMemberPhone("mia@example.com", "+14155550199", { bridge })).status).toBe(
      "verifying",
    );
    getSharedDb().forCallingWallet("test-wallet").deleteMemberPhone("gone@example.com");
  });

  it("keeps the phone when OneShot cannot remove it, and needs the keys to remove it", async () => {
    getSharedDb()
      .forCallingWallet("test-wallet")
      .setMemberPhone({ member: "", phone: MEMBER, status: "verified", callerId: "caller-1" });
    const failing = fakeBridge({
      removeCallerId: async () => {
        throw new CallBridgeError("OneShot: down", 503);
      },
    });
    await expect(removeMemberPhone(null, { bridge: failing })).rejects.toMatchObject({
      status: 502,
    });
    await expect(removeMemberPhone(null, { bridge: null })).rejects.toMatchObject({ status: 409 });
    expect((await callsMe(null, { bridge: failing })).phone.phone).toBe(MEMBER);
  });

  it("keeps a phone stored while OneShot was removing the old one", async () => {
    getSharedDb()
      .forCallingWallet("test-wallet")
      .setMemberPhone({ member: "", phone: MEMBER, status: "verified", callerId: "caller-1" });
    const bridge = fakeBridge({
      removeCallerId: vi.fn(async () => {
        getSharedDb().forCallingWallet("test-wallet").setMemberPhone({
          member: "",
          phone: "+14155550122",
          status: "verifying",
          validationCode: "111111",
        });
      }),
    });
    expect(await removeMemberPhone(null, { bridge })).toMatchObject({
      phone: "+14155550122",
      status: "verifying",
    });
  });

  it("verifies a new phone with a code, then flips to verified once listed", async () => {
    getSharedDb().addMember({ email: "mia@example.com", role: "member" });
    const bridge = fakeBridge();
    const view = await verifyMemberPhone("Mia@Example.com", "(415) 555-0111", { bridge });
    expect(bridge.verifyCallerId).toHaveBeenCalledWith(MEMBER);
    expect(view).toEqual({
      phone: MEMBER,
      status: "verifying",
      validationCode: "654321",
      verifiedAt: null,
      error: null,
    });
    expect(await callsMe("mia@example.com", { bridge })).toMatchObject({
      bridgeReady: true,
      record: "always",
      phone: { status: "verifying" },
    });
    expect(await memberCanBridge("mia@example.com", { bridge })).toBe(false);
    expect((await checkMemberPhone("mia@example.com", { bridge })).status).toBe("verifying");
    listedCallerIds.set(MEMBER, "caller-1");
    const done = await checkMemberPhone("mia@example.com", { bridge });
    expect(done).toMatchObject({ status: "verified", validationCode: null });
    expect(done.verifiedAt).toBeTruthy();
    expect(await memberCanBridge("mia@example.com", { bridge })).toBe(true);
    // Members do not share phones: the local owner has none.
    expect((await callsMe(null, { bridge })).phone.status).toBe("none");
    expect((await removeMemberPhone("mia@example.com", { bridge })).status).toBe("none");
    expect(bridge.removeCallerId).toHaveBeenCalledWith(MEMBER, "caller-1");
    expect((await callsMe("mia@example.com", { bridge })).phone.phone).toBeNull();
  });

  it("retains a verified number until explicitly removed", async () => {
    const bridge = fakeBridge();
    verifyOwner();
    await expect(verifyMemberPhone(null, PROSPECT, { bridge })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/Remove this number/),
    });
    expect((await callsMe(null, { bridge })).phone.phone).toBe(MEMBER);
    expect(bridge.removeCallerId).not.toHaveBeenCalled();
  });

  it("will not verify a stale challenge even if the account later lists the number", async () => {
    const bridge = fakeBridge();
    await verifyMemberPhone(null, MEMBER, { bridge });
    listedCallerIds.set(MEMBER, "caller-1");
    const now = new Date(Date.now() + VERIFY_TIMEOUT_MS + 1000);
    expect((await checkMemberPhone(null, { bridge, now })).status).toBe("failed");
    await expect(verifyMemberPhone(null, MEMBER, { bridge })).rejects.toMatchObject({
      status: 409,
    });
    await removeMemberPhone(null, { bridge });
    expect(bridge.removeCallerId).toHaveBeenCalledWith(MEMBER, "caller-1");
    expect((await verifyMemberPhone(null, MEMBER, { bridge })).status).toBe("verifying");
  });

  it("never claims or revokes a caller ID already used elsewhere", async () => {
    const bridge = fakeBridge();
    listedCallerIds.set(MEMBER, "caller-1");
    await expect(verifyMemberPhone(null, MEMBER, { bridge })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/already verified/),
    });
    expect(bridge.verifyCallerId).not.toHaveBeenCalled();
    await removeMemberPhone(null, { bridge });
    expect(bridge.removeCallerId).not.toHaveBeenCalled();
    listedCallerIds.delete(MEMBER);
    await verifyMemberPhone(null, MEMBER, { bridge });
    listedCallerIds.set(MEMBER, "caller-1");
    expect((await verifyMemberPhone(null, MEMBER, { bridge })).status).toBe("verified");
    expect((await verifyMemberPhone(null, MEMBER, { bridge })).status).toBe("verified");
    expect(bridge.verifyCallerId).toHaveBeenCalledTimes(1);
  });

  it("stores a provider refusal as failed, times out an unfinished code, and refuses bad input", async () => {
    const refusing = fakeBridge({
      verifyCallerId: async () => {
        throw new CallBridgeError("OneShot: The phone number is invalid", 400, "provider_error");
      },
    });
    await expect(verifyMemberPhone(null, MEMBER, { bridge: refusing })).rejects.toMatchObject({
      status: 502,
    });
    expect((await callsMe(null, { bridge: refusing })).phone).toMatchObject({
      status: "failed",
      error: "OneShot: The phone number is invalid",
    });

    const bridge = fakeBridge();
    await verifyMemberPhone(null, MEMBER, { bridge });
    const late = new Date(Date.now() + VERIFY_TIMEOUT_MS + 60_000);
    expect(await checkMemberPhone(null, { bridge, now: late })).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/not entered in time/),
    });

    await expect(verifyMemberPhone(null, "call me", { bridge })).rejects.toMatchObject({
      status: 400,
    });
    await expect(verifyMemberPhone(null, MEMBER, { bridge: null })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/OneShot wallet/),
    });
    await removeMemberPhone(null, { bridge });
    await expect(checkMemberPhone(null, { bridge })).rejects.toMatchObject({ status: 409 });
    expect((await callsMe(null, { bridge: null })).bridgeReady).toBe(false);
  });
});

describe("the next email knows about the call", () => {
  it("lists logged calls with their note and confirmed promises, newest first", () => {
    const id = prospect();
    expect(buildPriorCallsBlock(id)).toBeNull();
    ledger.insertCall({ prospectId: id, startedAt: "2026-11-10T10:00:00Z" }); // never logged
    recordCall(id, { outcome: "wrong_number" }, new Date("2026-11-11T10:00:00Z"));
    expect(buildPriorCallsBlock(id)).toBeNull();
    recordCall(id, { outcome: "voicemail" }, new Date("2026-11-12T10:00:00Z"));
    const bridged = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-17T10:00:00Z",
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
    });
    ledger.updateBridgedCall(bridged, {
      suggestion: {
        outcome: "interested",
        note: "n",
        commitments: ["send the pilot terms Thursday"],
      },
    });
    // Logged without confirming the suggested promise: it never reaches an email.
    recordCall(
      id,
      { outcome: "interested", note: "Wants a pilot\nfor two teams.", callId: bridged },
      new Date("2026-11-17T10:05:00Z"),
    );
    expect(buildPriorCallsBlock(id)).not.toContain("Promised");
    recordCall(
      id,
      { outcome: "interested", callId: bridged, commitments: ["send the pilot terms Thursday"] },
      new Date("2026-11-17T10:06:00Z"),
    );
    const block = buildPriorCallsBlock(id)!;
    expect(block.split("\n")).toEqual([
      expect.stringMatching(/^PRIOR CALLS \(/),
      expect.stringMatching(/^Conversations \(they spoke with the caller; this email picks up/),
      "- 2026-11-17: Interested",
      "  Note: Wants a pilot for two teams.",
      "  Promised: send the pilot terms Thursday",
      expect.stringMatching(/^Attempts with no conversation \(/),
      "- 2026-11-12: Left voicemail",
    ]);
    expect(block).not.toContain("Wrong number");
  });

  it("gives a conversation its confirmed notes and never the transcript's suggestion", () => {
    const id = prospect();
    const bridgedCall = ledger.insertCall({
      prospectId: id,
      startedAt: "2026-11-17T10:00:00Z",
      provider: "oneshot",
      callRef: "CA1",
      status: "ended",
    });
    ledger.updateBridgedCall(bridgedCall, {
      suggestion: {
        outcome: "not_now",
        note: "n",
        commitments: [],
        findings: [
          { label: "Concern", text: "Suggested concern", line: 0 },
          { label: "Current solution", text: "Suggested process", line: 1 },
          { label: "Next step", text: "Suggested step", line: 1 },
        ],
      },
    });
    // Saved without confirming any of it: nothing reaches the call or the prompt.
    const unconfirmed = recordCall(id, { outcome: "not_now", callId: bridgedCall });
    for (const field of ["objection", "currentProcess", "nextStep"])
      expect(unconfirmed).not.toHaveProperty(field);
    expect(unconfirmed.suggestion?.findings).toHaveLength(3);
    for (const surface of ["email", "call"] as const)
      expect(buildPriorCallsBlock(id, null, surface)).not.toMatch(
        /Suggested|Objection|Current process|Next step/,
      );
    // The founder saves their own words, one field kept as the suggestion had it.
    recordCall(id, {
      outcome: "not_now",
      callId: bridgedCall,
      objection: "Budget is frozen\nuntil March",
      currentProcess: "Suggested process",
      nextStep: "Call again in March",
    });
    expect(buildPriorCallsBlock(id)!.split("\n").slice(2)).toEqual([
      "- 2026-11-17: Not now",
      "  Objection: Budget is frozen until March",
      "  Current process: Suggested process",
      "  Next step: Call again in March",
    ]);
  });

  it("lists attempts that reached nobody apart, and never calls them a conversation", () => {
    const id = prospect();
    recordCall(id, { outcome: "no_answer" }, novemberAt(10));
    recordCall(id, { outcome: "gatekeeper", note: "Back on the 14th" }, novemberAt(11));
    recordCall(id, { outcome: "voicemail" }, novemberAt(12));
    for (const surface of ["email", "call"] as const) {
      const lines = buildPriorCallsBlock(id, null, surface)!.split("\n");
      expect(lines.slice(1)).toEqual([
        "Attempts with no conversation (nobody spoke with the prospect on these calls: never mention a conversation or imply one happened):",
        "- 2026-11-12: Left voicemail",
        "- 2026-11-11: Gatekeeper",
        "  Note: Back on the 14th",
        "- 2026-11-10: No answer",
      ]);
      // Nothing in the block says they spoke.
      expect(lines.join("\n")).not.toMatch(/they spoke|picks up|Conversations/);
    }
    // A conversation older than three attempts is still read, under its own heading.
    recordCall(id, { outcome: "interested", objection: "Timing" }, novemberAt(9));
    recordCall(id, { outcome: "no_answer" }, novemberAt(13));
    const lines = buildPriorCallsBlock(id)!.split("\n");
    expect(lines.slice(1, 4)).toEqual([
      expect.stringMatching(/^Conversations \(/),
      "- 2026-11-09: Interested",
      "  Objection: Timing",
    ]);
    expect(lines.slice(4)).toEqual([
      expect.stringMatching(/^Attempts with no conversation \(/),
      "- 2026-11-13: No answer",
      "- 2026-11-12: Left voicemail",
      "- 2026-11-11: Gatekeeper",
      "  Note: Back on the 14th",
    ]);
    expect(buildPriorCallsBlock(id, null, "call")).toContain(
      "Conversations (they spoke with the caller; pick up from the latest one):",
    );
  });
});

describe("calls a teammate made, in the next email", () => {
  it("names a colleague's call and keeps a long promise whole", () => {
    getSharedDb().addMember({ email: "jo@example.com", name: "Jo Park", role: "member" });
    try {
      const id = prospect();
      const promise = `send the pilot terms ${"x".repeat(230)} only after procurement approves`;
      const placed = (member: string | null, at: string) =>
        ledger.insertCall({
          prospectId: id,
          startedAt: at,
          provider: "oneshot",
          callRef: `CA${at}`,
          status: "ended",
          member,
        });
      const jo = placed("jo@example.com", "2026-11-17T10:00:00Z");
      recordCall(id, { outcome: "interested", callId: jo, commitments: [promise] });
      const own = placed(null, "2026-11-16T10:00:00Z");
      recordCall(id, { outcome: "voicemail", callId: own });
      const lines = buildPriorCallsBlock(id, "sam@example.com")!.split("\n");
      expect(lines).toContain("- 2026-11-17: Interested (by Jo Park)");
      expect(lines).toContain("- 2026-11-16: Left voicemail");
      expect(lines.find((l) => l.startsWith("  Promised:"))).toContain(
        "only after procurement approves",
      );
      expect(lines[0]).toMatch(/colleague/);
      // Jo sending (by key, case aside): their own call is theirs. A name never matches.
      expect(buildPriorCallsBlock(id, "Jo@Example.com")).toContain("- 2026-11-17: Interested\n");
      expect(buildPriorCallsBlock(id, "Jo Park")).toContain("(by Jo Park)");
      // No sender key known: still a colleague's call.
      expect(buildPriorCallsBlock(id, null)).toContain("(by Jo Park)");
      // A declined recording takes its promises out of the email too.
      ledger.markRecordingDiscard(jo);
      expect(buildPriorCallsBlock(id, "sam@example.com")).not.toContain("Promised");
    } finally {
      getSharedDb().removeMember("jo@example.com");
    }
  });

  it("confirms promises only on a bridged call", () => {
    const id = prospect();
    expect(() => recordCall(id, { outcome: "interested", commitments: ["send it"] })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(recordCall(id, { outcome: "interested", commitments: [] }).provider).toBe("tel");
  });
});

describe("the mode and the gates as they are when the prospect is dialled", () => {
  async function held(bridge: Fake): Promise<number> {
    verifyOwner();
    endLiveCalls();
    const call = await startBridgedCall({
      prospectId: prospect(),
      member: null,
      now: IN_WINDOW,
      bridge,
    });
    bridge.state = st("ringing_prospect", null, false, "human");
    return call.id;
  }

  it("records from the answer only if the mode is still always, and dials nobody once bridging is off", async () => {
    const bridge = fakeBridge();
    const id = await held(bridge);
    expect(ledger.getCall(id)?.transcriptStatus).toBe("pending");
    cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: "ask" } } };
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.hangUp).toHaveBeenCalled();
    expect(ledger.getCall(id)).toMatchObject({ transcriptStatus: "none" });
    expect(ledger.getCall(id)).not.toHaveProperty("recordedFrom");

    cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: "always" } } };
    const other = await held(bridge);
    await refreshBridgedCall(other, { bridge, now: IN_WINDOW });
    expect(bridge.connect).toHaveBeenCalledOnce();
    expect(ledger.getCall(other)).toMatchObject({
      transcriptStatus: "pending",
      recordedFrom: "answer",
    });

    const third = await held(bridge);
    cfg = { calls: { enabled: true, bridge: null } };
    expect(await refreshBridgedCall(third, { bridge, now: IN_WINDOW })).toMatchObject({
      status: "failed",
      statusReason: "bridged calls were turned off, so nobody was dialled",
    });
    expect(bridge.connect).toHaveBeenCalledOnce();
  });

  it("judges the call window by the clock after the provider answered", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(IN_WINDOW);
      const bridge = fakeBridge();
      const id = await held(bridge);
      vi.mocked(bridge.status).mockImplementationOnce(async () => {
        // 17:30 in Chicago by the time OneShot answers.
        vi.setSystemTime(new Date("2026-11-18T23:30:00Z"));
        return st("ringing_prospect", null, false, "human");
      });
      expect((await refreshBridgedCall(id, { bridge })).statusReason).toMatch(/call hours closed/);
      expect(bridge.connect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks recording is still on after reading the call, and leaves Record free", async () => {
    cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: "ask" } } };
    const bridge = fakeBridge();
    const id = await held(bridge);
    await refreshBridgedCall(id, { bridge, now: IN_WINDOW });
    vi.mocked(bridge.status).mockImplementationOnce(async () => {
      cfg = { calls: { enabled: true, bridge: { provider: "oneshot", record: false } } };
      return st("connected", 5, true);
    });
    await expect(startBridgedRecording(id, { bridge })).rejects.toMatchObject({ status: 409 });
    expect(bridge.setRecordingPaused).not.toHaveBeenCalled();
    expect(ledger.getCall(id)?.transcriptStatus).toBe("none");
  });
});

describe("who may act on a bridged call", () => {
  it("lets the caller hang up and record; an owner may also delete the recording", () => {
    const id = ledger.insertCall({
      prospectId: prospect(),
      startedAt: IN_WINDOW.toISOString(),
      provider: "oneshot",
      callRef: "CA1",
      member: "jo@example.com",
      status: "connected",
    });
    const jo = { email: "Jo@Example.com", role: "member" as const };
    const sam = { email: "sam@example.com", role: "member" as const };
    const owner = { email: "owner@example.com", role: "owner" as const };
    for (const action of ["hangup", "record", "discard"] as const)
      expect(() => assertCallActor(id, jo, action)).not.toThrow();
    for (const action of ["hangup", "record", "discard"] as const)
      expect(() => assertCallActor(id, sam, action)).toThrow(
        expect.objectContaining({ status: 403 }),
      );
    expect(() => assertCallActor(id, owner, "record")).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    expect(() => assertCallActor(id, owner, "discard")).not.toThrow();
    // The unlisted local owner's call belongs to every owner.
    const local = ledger.insertCall({
      prospectId: prospect({ email: "b@acme.test", phone: "+15126531188", name: "Bo" }),
      startedAt: IN_WINDOW.toISOString(),
      provider: "oneshot",
      callRef: "CA2",
      status: "connected",
    });
    expect(() => assertCallActor(local, owner, "hangup")).not.toThrow();
    expect(() => assertCallActor(local, sam, "hangup")).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    expect(() => assertCallActor(9999, owner, "hangup")).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });
});

describe("declined recordings that are slow or failing to delete", () => {
  function declinedCall(
    over: { startedAt?: string; recordedFrom?: boolean; recordingId?: string } = {},
  ): number {
    const id = ledger.insertCall({
      prospectId: prospect({ email: `p${Math.random()}@acme.test`, name: "P" }),
      startedAt: over.startedAt ?? IN_WINDOW.toISOString(),
      provider: "oneshot",
      callRef: over.recordingId ?? "CA1",
      status: "ended",
      transcriptStatus: "pending",
    });
    if (over.recordedFrom)
      ledger.updateBridgedCall(id, {
        recordingFrom: "answer",
        recordingRequestedAt: IN_WINDOW.toISOString(),
      });
    if (over.recordingId) ledger.updateBridgedCall(id, { recordingId: over.recordingId });
    ledger.markRecordingDiscard(id);
    return id;
  }

  it("keeps deletion pending while OneShot is processing, even after a week", async () => {
    const bridge = fakeBridge({ deleteRecording: vi.fn(async () => false) });
    const asked = declinedCall({ recordedFrom: true });
    await sweepBridgedCalls({ bridge, now: new Date(IN_WINDOW.getTime() + 8 * 24 * 3600_000) });
    expect(ledger.getBridgedCall(asked)?.discardPending).toBe(true);
    vi.mocked(bridge.deleteRecording).mockResolvedValue(true);
    await sweepBridgedCalls({ bridge, now: new Date(IN_WINDOW.getTime() + 9 * 24 * 3600_000) });
    expect(ledger.getCall(asked)?.discard).toBe("done");
  });

  it("puts a deletion that failed behind the others, and still deletes with Calls off", async () => {
    const old = (n: number) =>
      new Date(IN_WINDOW.getTime() - (5 * 24 + n) * 3600_000).toISOString();
    const failing = [1, 2, 3, 4, 5].map((n) =>
      declinedCall({ startedAt: old(10 - n), recordingId: `REfail${n}` }),
    );
    const sixth = declinedCall({ startedAt: old(0), recordingId: "REok" });
    const bridge = fakeBridge({
      deleteRecording: vi.fn(async (sid: string) => {
        if (sid !== "REok") throw new CallBridgeError("OneShot: down", 503);
        return true;
      }),
    });
    await sweepBridgedCalls({ bridge, now: IN_WINDOW });
    expect(ledger.getBridgedCall(sixth)?.discardPending).toBe(true);
    // The five failed and wait; the sixth gets its turn, with the bridge off too.
    cfg = { calls: { enabled: false, bridge: null } };
    expect(
      (await sweepBridgedCalls({ bridge, now: new Date(IN_WINDOW.getTime() + 60_000) })).checked,
    ).toBe(1);
    expect(ledger.getBridgedCall(sixth)?.discardPending).toBe(false);
    expect(ledger.getBridgedCall(failing[0]!)?.discardPending).toBe(true);
  });
});

describe("two members verifying one number at once", () => {
  it("holds the number for the first before OneShot is asked", async () => {
    getSharedDb().addMember({ email: "mia@example.com", role: "member" });
    try {
      let second: unknown = null;
      const bridge = fakeBridge({
        isVerified: vi.fn(async () => {
          second = await verifyMemberPhone("mia@example.com", MEMBER, {
            bridge: fakeBridge(),
          }).catch((e: unknown) => e);
          return false;
        }),
      });
      expect((await verifyMemberPhone(null, MEMBER, { bridge })).status).toBe("verifying");
      expect(second).toMatchObject({ status: 409 });
      expect((await callsMe("mia@example.com", { bridge })).phone.status).toBe("none");
    } finally {
      getSharedDb().removeMember("mia@example.com");
    }
  });
});

describe("an abandoned verification", () => {
  it("stops holding the number once its window has passed", async () => {
    getSharedDb().addMember({ email: "mia@example.com", role: "member" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const started = new Date("2026-11-18T19:41:00Z");
      vi.setSystemTime(started);
      getSharedDb().forCallingWallet("test-wallet").setMemberPhone({
        member: "",
        phone: MEMBER,
        status: "verifying",
        validationCode: "123456",
      });
      vi.setSystemTime(new Date(started.getTime() + VERIFY_TIMEOUT_MS - 1000));
      const early = await verifyMemberPhone("mia@example.com", MEMBER, {
        bridge: fakeBridge(),
      }).catch((e: unknown) => e);
      expect(early).toMatchObject({ status: 409 });

      vi.setSystemTime(new Date(started.getTime() + VERIFY_TIMEOUT_MS + 1000));
      const mine = await verifyMemberPhone("mia@example.com", MEMBER, { bridge: fakeBridge() });
      expect(mine.status).toBe("verifying");
      expect(getSharedDb().forCallingWallet("test-wallet").memberPhone("")).toMatchObject({
        status: "failed",
        validation_code: null,
        error: "the code was not entered in time; press Verify again",
      });
    } finally {
      vi.useRealTimers();
      getSharedDb().removeMember("mia@example.com");
    }
  });
});

describe("only the challenge Verify started proves a phone", () => {
  it("never takes a bare reservation, or a row changed meanwhile, as verified", async () => {
    const bridge = fakeBridge();
    // A reservation left by a Verify that never reached OneShot.
    getSharedDb().forCallingWallet("test-wallet").reserveMemberPhone("", MEMBER);
    listedCallerIds.set(MEMBER, "caller-1");
    expect((await checkMemberPhone(null, { bridge })).status).toBe("verifying");
    await expect(verifyMemberPhone(null, MEMBER, { bridge })).rejects.toMatchObject({
      status: 409,
    });
    listedCallerIds.delete(MEMBER);
    const again = await verifyMemberPhone(null, MEMBER, { bridge });
    expect(again).toMatchObject({ status: "verifying", validationCode: "654321" });
    expect(bridge.removeCallerId).not.toHaveBeenCalled();

    // The member switched numbers while the check was asking OneShot.
    const racing = fakeBridge({
      isVerified: vi.fn(async () => {
        getSharedDb().forCallingWallet("test-wallet").setMemberPhone({
          member: "",
          phone: "+14155550122",
          status: "verifying",
          validationCode: "111111",
        });
        return true;
      }),
    });
    expect(await checkMemberPhone(null, { bridge: racing })).toMatchObject({
      phone: "+14155550122",
      status: "verifying",
    });
  });
});

describe("a failed phone needs a fresh Verify", () => {
  it("stays failed even once OneShot lists the number", async () => {
    const bridge = fakeBridge();
    getSharedDb()
      .forCallingWallet("test-wallet")
      .setMemberPhone({ member: "", phone: MEMBER, status: "failed", error: "x" });
    listedCallerIds.set(MEMBER, "caller-1");
    expect((await checkMemberPhone(null, { bridge })).status).toBe("failed");
  });
});

describe("the suggestion's JSON", () => {
  it("falls back when the model answers something that is not an object", () => {
    for (const content of ["null", "[1,2]", '"interested"', "42"])
      expect(parseCallOutcome(content, { prospectSpoke: true })).toEqual({
        outcome: "not_now",
        note: "",
        commitments: [],
      });
  });
});
