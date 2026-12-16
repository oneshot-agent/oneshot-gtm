import {
  ToolError,
  type BridgeCallResult,
  type CallerId,
  type VoiceLegResult,
} from "@oneshot-agent/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callBridgeFromEnv, OneShotBridge } from "../src/call-bridge.ts";

const person = "+14155550111";
const target = "+15126531187";
const now = "2026-12-14T12:00:00.000Z";
const caller: CallerId = {
  id: "caller-1",
  phone_number: person,
  status: "pending",
  created_at: now,
  verified_at: null,
  code: "123456",
};
const leg: VoiceLegResult = {
  state: "joined",
  answered_by: "human",
  ringing_at: null,
  answered_at: now,
  joined_at: now,
  ended_at: null,
  end_reason: null,
  billable_minutes: null,
};
function fixture() {
  const result: BridgeCallResult = {
    id: "bridge-1",
    status: "starting",
    person_number: person,
    target_number: target,
    caller_id: person,
    connect: "on_confirm",
    connect_requested_at: null,
    hold_expires_at: null,
    max_minutes: 10,
    person: null,
    target: null,
    ended_reason: null,
    ended_at: null,
    transcript: null,
    charge: { quoted: "1.500000", charged: null, credit_issued: null, settled: false },
    receipt_id: null,
    created_at: now,
    recording: { mode: "ask", paused: true, status: "in_call", files: [] },
  };
  const ids = [caller];
  const sdk = {
    address: "0xAA",
    callerIds: vi.fn(async () => ({ caller_ids: ids })),
    addCallerId: vi.fn(async () => caller),
    deleteCallerId: vi.fn(async () => ({ id: caller.id, deleted: true as const })),
    connectBridgeCall: vi.fn(async () => result),
    recordBridgeCall: vi.fn(async () => result),
    hangupBridgeCall: vi.fn(async () => result),
    getBridgeCall: vi.fn(async () => result),
    deleteBridgeRecordings: vi.fn(async () => result),
  };
  const start = vi.fn(async () => result);
  const account = vi.fn();
  const bridge = new OneShotBridge(async () => sdk, start, account);
  return { bridge, sdk, start, account, result, ids };
}
const input = {
  memberPhone: person,
  prospectPhone: target,
  record: "ask" as const,
  maxMinutes: 10,
  idempotencyKey: "key",
  recipientTimezone: "America/Chicago",
};
afterEach(() => vi.unstubAllEnvs());

describe("OneShot bridge", () => {
  it("uses the wallet for calls and keeps manual dialing available without it", () => {
    vi.stubEnv("AGENT_PRIVATE_KEY", "");
    vi.stubEnv("CDP_WALLET_SECRET", "");
    expect(callBridgeFromEnv()).toBeNull();
    vi.stubEnv("AGENT_PRIVATE_KEY", "mock");
    expect(callBridgeFromEnv()).toBeInstanceOf(OneShotBridge);
  });

  it("ties verification and removal to the wallet's exact caller ID", async () => {
    const { bridge, sdk, ids } = fixture();
    expect(await bridge.wallet()).toBe("0xaa");
    expect(await bridge.verifyCallerId(person)).toEqual({
      validationCode: "123456",
      callerId: caller.id,
    });
    expect(sdk.addCallerId).toHaveBeenCalledWith(person);
    expect(await bridge.isVerified(person, caller.id)).toBe(false);
    ids[0] = { ...caller, status: "verified", verified_at: now };
    expect(await bridge.isVerified(person, caller.id)).toBe(true);
    expect(await bridge.isVerified(person, "replaced")).toBe(false);
    await bridge.removeCallerId(person, "replaced");
    await bridge.removeCallerId(target, caller.id);
    expect(sdk.deleteCallerId).not.toHaveBeenCalled();
    await bridge.removeCallerId(person, caller.id);
    expect(sdk.deleteCallerId).toHaveBeenCalledWith(caller.id);
  });

  it("rejects a provider reply that did not start a fresh phone verification", async () => {
    const { bridge, sdk } = fixture();
    sdk.addCallerId.mockResolvedValueOnce({ ...caller, status: "verified" });
    await expect(bridge.verifyCallerId(person)).rejects.toMatchObject({ status: 409 });
    sdk.addCallerId.mockResolvedValueOnce({ ...caller, phone_number: target });
    await expect(bridge.verifyCallerId(person)).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ["always", "always"],
    ["ask", "ask"],
    [false, "off"],
  ] as const)("requests %s recording and a hold on the member's phone", async (record, mode) => {
    const { bridge, start, sdk } = fixture();
    expect(await bridge.start({ ...input, record })).toEqual({ callId: "bridge-1" });
    expect(start).toHaveBeenCalledWith({
      person_number: person,
      target_number: target,
      connect: "on_confirm",
      record: mode,
      max_minutes: 10,
      idempotencyKey: "key",
      recipient_timezone: "America/Chicago",
    });
    expect(sdk.connectBridgeCall).not.toHaveBeenCalled();
  });

  it("does not automatically redial or treat an unconfirmed admission as a refusal", async () => {
    const { bridge, start } = fixture();
    start.mockRejectedValueOnce(new Error("network timeout"));
    await expect(bridge.start(input)).rejects.toMatchObject({ uncertain: true });
    expect(start).toHaveBeenCalledOnce();
    start.mockRejectedValueOnce(new ToolError("refused", 403, '{"error":"recipient_suppressed"}'));
    await expect(bridge.start(input)).rejects.toMatchObject({
      uncertain: false,
      message: "The recipient opted out of calls.",
    });
  });

  it("waits for a human on hold before connecting and reports only the shared talk time", async () => {
    const { bridge, sdk, result, account } = fixture();
    const id = result.id;
    expect(await bridge.status(id)).toMatchObject({
      status: "ringing_founder",
      answerPending: true,
      record: "ask",
    });
    result.person = leg;
    result.status = "ringing";
    expect(await bridge.status(id)).toMatchObject({ answerPending: true });
    result.person = {
      ...leg,
      answered_by: null,
      joined_at: new Date(Date.now() - 1_000).toISOString(),
    };
    result.status = "holding";
    expect(await bridge.status(id)).toMatchObject({ answerPending: true, answered: "unknown" });
    // TODO(oneshot-bridge): Remove this 3s fallback assertion once OneShot populates person.answered_by.
    result.person = {
      ...leg,
      answered_by: null,
      joined_at: new Date(Date.now() - 4_000).toISOString(),
    };
    expect(await bridge.status(id)).toMatchObject({ answerPending: false, answered: "human" });
    result.person = leg;
    expect(await bridge.status(id)).toMatchObject({ answerPending: false, answered: "human" });
    await bridge.connect(id);
    expect(sdk.connectBridgeCall).toHaveBeenCalledWith(id);
    result.status = "connecting";
    expect(await bridge.status(id)).toMatchObject({
      status: "ringing_prospect",
      prospectAnswered: false,
    });
    result.target = { ...leg, joined_at: null };
    expect((await bridge.status(id)).durationSec).toBeNull();
    result.target = { ...leg, joined_at: "2026-12-14T12:00:25.000Z" };
    result.status = "connected";
    expect(await bridge.status(id)).toMatchObject({ status: "connected", prospectAnswered: true });
    await bridge.hangUp(id);
    expect(sdk.hangupBridgeCall).toHaveBeenCalledWith(id);
    result.status = "ended";
    result.person = { ...leg, ended_at: "2026-12-14T12:01:00.000Z" };
    result.ended_at = "2026-12-14T12:01:20.000Z";
    result.charge = { ...result.charge, settled: true, charged: "0.15", credit_issued: "1.35" };
    expect(await bridge.status(id)).toMatchObject({
      status: "ended",
      prospectAnswered: true,
      durationSec: 35,
    });
    expect(account).toHaveBeenLastCalledWith(result);
  });

  it.each(["fax", "machine"])("recognizes %s on a caller's phone", async (answered_by) => {
    const { bridge, result } = fixture();
    result.person = { ...leg, answered_by };
    result.status = "holding";
    expect(await bridge.status(result.id)).toMatchObject({
      answerPending: false,
      answered: "machine",
    });
  });

  it("reports a refused target without claiming the prospect answered", async () => {
    const { bridge, result } = fixture();
    result.status = "ended";
    result.ended_reason = "target_refused";
    result.person = leg;
    expect(await bridge.status(result.id)).toMatchObject({
      status: "failed",
      prospectAnswered: false,
      reason: expect.stringMatching(/refused/),
    });
  });

  it("reports person_unconfirmed clearly instead of claiming the caller did not answer", async () => {
    const { bridge, result } = fixture();
    result.status = "ended";
    result.ended_reason = "person_unconfirmed";
    result.person = { ...leg, answered_by: null, answered_at: null };
    expect(await bridge.status(result.id)).toMatchObject({
      status: "failed",
      prospectAnswered: false,
      reason: expect.stringMatching(/hold timed out/),
    });
  });

  it("requires a confirmed pause or resume and never trusts a 502 control response", async () => {
    const { bridge, result, sdk } = fixture();
    sdk.recordBridgeCall.mockRejectedValueOnce(
      new ToolError("unconfirmed", 502, '{"data":{"recording":{"paused":true}}}'),
    );
    await expect(bridge.setRecordingPaused(result.id, true)).rejects.toMatchObject({
      uncertain: true,
    });
    await expect(bridge.setRecordingPaused(result.id, false)).rejects.toMatchObject({
      uncertain: true,
    });
    result.recording.paused = false;
    await bridge.setRecordingPaused(result.id, false);
    expect(sdk.recordBridgeCall).toHaveBeenLastCalledWith(result.id, false);
    result.recording.paused = true;
    await bridge.setRecordingPaused(result.id, true);
    expect(sdk.recordBridgeCall).toHaveBeenLastCalledWith(result.id, true);
  });

  it("maps labelled turns with their original offsets and omits unrelated channels", async () => {
    const { bridge, result } = fixture();
    const id = result.id;
    result.recording.status = "processing";
    expect(await bridge.transcript(id)).toEqual({ status: "pending" });
    result.recording.status = "ready";
    expect(await bridge.transcript(id)).toEqual({ status: "none" });
    result.transcript = [
      { recordingRef: "a", speaker: "person", text: " Hello ", start: 0.31, end: 0.6 },
      { recordingRef: "b", speaker: "ai", text: "wrong channel", start: 0.8, end: 1 },
      { recordingRef: "c", speaker: "target", text: "Yes", start: 1.55, end: 1.9 },
    ];
    expect(await bridge.transcript(id)).toEqual({
      status: "ready",
      lines: [
        { speaker: "founder", text: "Hello", startSec: 0.31 },
        { speaker: "prospect", text: "Yes", startSec: 1.55 },
      ],
    });
    result.recording.status = "failed";
    expect(await bridge.transcript(id)).toEqual({ status: "failed" });
  });

  it("joins timed words into sentences without crossing pauses, recordings or turns", async () => {
    const { bridge, result } = fixture();
    result.recording.status = "ready";
    result.transcript = [
      { recordingRef: "a", speaker: "person", start: 0.2, end: 0.4, text: "Is" },
      { recordingRef: "a", speaker: "person", start: 0.5, end: 0.9, text: "Tuesday" },
      { recordingRef: "a", speaker: "person", start: 1, end: 1.2, text: "good?" },
      { recordingRef: "a", speaker: "person", start: 1.3, end: 1.6, text: "Or" },
      { recordingRef: "a", speaker: "target", start: 1.5, end: 1.7, text: "Yes" },
      { recordingRef: "a", speaker: "target", start: 3, end: 3.2, text: "after" },
      { recordingRef: "b", speaker: "target", start: 3.3, end: 3.7, text: "noon." },
    ];
    expect((await bridge.transcript(result.id)).lines).toEqual([
      { speaker: "founder", text: "Is Tuesday good?", startSec: 0.2 },
      { speaker: "founder", text: "Or", startSec: 1.3 },
      { speaker: "prospect", text: "Yes", startSec: 1.5 },
      { speaker: "prospect", text: "after", startSec: 3 },
      { speaker: "prospect", text: "noon.", startSec: 3.3 },
    ]);
  });

  it("deletes by bridge ID and waits for confirmed deletion", async () => {
    const { bridge, result, sdk } = fixture();
    result.recording.status = "deleting";
    expect(await bridge.deleteRecording(result.id)).toBe(false);
    expect(await bridge.transcript(result.id)).toEqual({ status: "deleting" });
    result.recording.status = "deleted";
    expect(await bridge.deleteRecording(result.id)).toBe(true);
    expect(sdk.deleteBridgeRecordings).toHaveBeenCalledWith(result.id);
  });

  it("surfaces missing calls and uncertain connects distinctly", async () => {
    const { bridge, result, sdk } = fixture();
    sdk.getBridgeCall.mockRejectedValueOnce(new ToolError("unknown", 404, "{}"));
    await expect(bridge.status(result.id)).rejects.toMatchObject({ code: "gone" });
    sdk.connectBridgeCall.mockRejectedValueOnce(new Error("lost response"));
    await expect(bridge.connect(result.id)).rejects.toMatchObject({ uncertain: true });
    expect(sdk.connectBridgeCall).toHaveBeenCalledOnce();
  });
});
