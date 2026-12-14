import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolError, type BridgeCallOptions, type BridgeCallResult } from "@oneshot-agent/sdk";
import { getLedger } from "../src/ledger.ts";
import {
  classifyPaidCallFailure,
  listPaymentHolds,
  protectPayments,
  resolvePaymentHold,
} from "../src/payment-holds.ts";
import { dailySpendStatus } from "../src/daily-spend.ts";
import { estimateBridgeCost } from "@oneshot-gtm/shared-types";
import {
  accountBridgeCharge,
  recoverPendingBridgeStarts,
  startPaidBridge,
  isBridgeStartUncertain,
} from "../src/oneshot-bridge-payment.ts";

const remote = {
  address: "0xabc",
  bridgeCall: vi.fn(),
  getBridgeCall: vi.fn(),
  hangupBridgeCall: vi.fn(),
  deleteBridgeRecordings: vi.fn(),
};
const recover = vi.fn();
const agentReady = vi.fn();
vi.mock("../src/oneshot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/oneshot.ts")>()),
  getAgent: async () => {
    await agentReady();
    return protectPayments(remote, remote.address);
  },
  oneshotStatusReads: async () => ({ wallet: remote.address, recover }),
}));
const ledger = getLedger();
const member = "test@example.org";
const start = { prospectId: 3, member, nowIso: "2026-01-01T00:00:00.000Z" };
const call: BridgeCallResult = {
  person_number: "+12025550118",
  caller_id: "+12025550118",
  target_number: "+12025550119",
  max_minutes: 10,
  person: null,
  target: null,
  transcript: null,
  connect: "on_confirm",
  connect_requested_at: null,
  hold_expires_at: null,
  ended_reason: "hangup",
  ended_at: "2026-01-01T00:01:00.000Z",
  created_at: start.nowIso,
  id: "br-1",
  request_id: "br-1",
  receipt_id: "receipt",
  status: "ended",
  recording: { mode: "off", status: "off", paused: null, files: [] },
  charge: { quoted: "1.50", settled: true, charged: "0.15", credit_issued: "1.35" },
};
const opts = (idempotencyKey: string): BridgeCallOptions => ({
  person_number: "+12025550118",
  target_number: "+12025550119",
  connect: "on_confirm",
  idempotencyKey,
  max_minutes: 10,
  record: "ask",
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const a of ledger.pendingBridgeStarts("9999")) ledger.finishBridgeStart(a.key);
  for (const hold of listPaymentHolds())
    resolvePaymentHold(hold.key, hold.claim_token, "test cleanup");
});
describe("OneShot bridge billing", () => {
  it("serializes both parties and keeps separate keys for later calls", () => {
    const k = ledger.reserveBridgeStart(start)!;
    expect(k).toBeTruthy();
    expect(ledger.reserveBridgeStart({ ...start, prospectId: 4 })).toBeNull();
    expect(ledger.reserveBridgeStart({ ...start, member: "second" })).toBeNull();
    ledger.finishBridgeStart(k);
    expect(ledger.reserveBridgeStart(start)).not.toBe(k);
  });
  it("refuses a stalled start when recovery retired its reservation and a new caller owns it", async () => {
    const key = ledger.reserveBridgeStart(start)!;
    const gate = Promise.withResolvers<void>();
    agentReady.mockReturnValueOnce(gate.promise);
    const pending = startPaidBridge(opts(key)).catch((error: unknown) => error);
    await recoverPendingBridgeStarts();
    const replacement = ledger.reserveBridgeStart(start);
    gate.resolve();
    const failure = await pending;
    expect(replacement).toBeTruthy();
    expect(failure).toBeInstanceOf(Error);
    expect(isBridgeStartUncertain(failure)).toBe(false);
    expect(remote.bridgeCall).not.toHaveBeenCalled();
    expect(listPaymentHolds()).toHaveLength(0);
    expect(dailySpendStatus().reservedUsd).toBe(0);
    expect(ledger.pendingBridgeStarts("9999")).toEqual([{ key: replacement, tracked: 0 }]);
  });

  it("protects the start before any SDK callback, including when no reply arrives", async () => {
    const key = ledger.reserveBridgeStart(start)!;
    const dispatched = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<never>();
    remote.bridgeCall.mockImplementationOnce(() => {
      dispatched.resolve();
      return gate.promise;
    });
    const pending = startPaidBridge(opts(key)).catch((error: unknown) => error);
    await dispatched.promise;
    expect(listPaymentHolds()).toMatchObject([{ idempotency_key: key, request_id: null }]);
    await recoverPendingBridgeStarts();
    expect(ledger.reserveBridgeStart(start)).toBeNull();
    gate.reject(new Error("lost reply"));
    expect(isBridgeStartUncertain(await pending)).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    recover.mockResolvedValueOnce(null);
    await recoverPendingBridgeStarts();
    expect(listPaymentHolds()).toMatchObject([{ idempotency_key: key, request_id: null }]);
    expect(ledger.reserveBridgeStart(start)).toBeNull();
    expect(remote.bridgeCall).toHaveBeenCalledTimes(1);
  });

  it.each(["holding", "ended"])(
    "leaves a %s call tracked during a status read alone",
    async (status) => {
      const prospectId = ledger.upsertProspect({
        name: "Tracked",
        email: `tracked-${status}@example.org`,
      });
      const input = { ...start, prospectId, member: `tracked-${status}@example.org` };
      const key = ledger.reserveBridgeStart(input)!;
      const id = `br-tracked-${status}`;
      remote.bridgeCall.mockResolvedValueOnce({ ...call, id, request_id: id });
      await startPaidBridge(opts(key));
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
      remote.getBridgeCall.mockImplementationOnce(async () => {
        ledger.insertCall({
          prospectId,
          member: input.member,
          provider: "oneshot",
          bridgeStartKey: key,
          callRef: id,
          startedAt: input.nowIso,
          status: "ringing_founder",
        });
        // The row exists, but finishBridgeStart has not yet run.
        return { id, status, recording: { mode: "always", status: "ready" } };
      });
      await recoverPendingBridgeStarts();
      expect(remote.getBridgeCall).toHaveBeenCalledWith(id);
      expect(ledger.pendingBridgeStarts("9999")).toEqual([{ key, tracked: 1 }]);
      expect(remote.hangupBridgeCall).not.toHaveBeenCalled();
      expect(remote.deleteBridgeRecordings).not.toHaveBeenCalled();
    },
  );

  it.each(["holding", "ended"])(
    "prevents late adoption during %s orphan cleanup",
    async (status) => {
      const prospectId = ledger.upsertProspect({
        name: "Late",
        email: `late-${status}@example.org`,
      });
      const key = ledger.reserveBridgeStart({ ...start, prospectId })!;
      const id = `br-late-${status}`;
      remote.bridgeCall.mockResolvedValueOnce({ ...call, id, request_id: id });
      await startPaidBridge(opts(key));
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
      remote.getBridgeCall.mockResolvedValueOnce({
        id,
        status,
        recording: { mode: "always", status: "ready" },
      });
      const sent = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const control = status === "ended" ? remote.deleteBridgeRecordings : remote.hangupBridgeCall;
      control.mockImplementationOnce(async () => {
        sent.resolve();
        await gate.promise;
        return { id, recording: { status: "deleting" } };
      });
      const cleanup = recoverPendingBridgeStarts();
      await sent.promise;
      try {
        expect(() =>
          ledger.insertCall({
            prospectId,
            member,
            provider: "oneshot",
            bridgeStartKey: key,
            callRef: id,
            startedAt: start.nowIso,
            status: "ringing_founder",
          }),
        ).toThrow(/reservation/);
        expect(ledger.reserveBridgeStart({ ...start, prospectId })).toBeNull();
      } finally {
        gate.resolve();
        await cleanup;
        ledger.finishBridgeStart(key, id);
      }
    },
  );

  it("holds the quote until settlement, then counts only the actual charge once", async () => {
    const before = dailySpendStatus().spentUsd;
    const k = ledger.reserveBridgeStart(start)!;
    remote.bridgeCall.mockImplementationOnce(async (o: BridgeCallOptions) => {
      o.onRequestCreated?.({ idempotencyKey: k });
      return { ...call, status: "ringing", charge: { settled: false } };
    });
    const admission = await startPaidBridge(opts(k));
    expect(remote.bridgeCall).toHaveBeenCalledWith(
      expect.objectContaining({ maxCost: 1.5, idempotencyKey: k }),
    );
    expect(estimateBridgeCost(10)).toBe(1.5);
    expect(dailySpendStatus().reservedUsd).toBe(1.5);
    accountBridgeCharge(admission);
    expect(listPaymentHolds()).toHaveLength(1);
    accountBridgeCharge(call);
    accountBridgeCharge(call);
    expect(listPaymentHolds()).toHaveLength(0);
    expect(dailySpendStatus().reservedUsd).toBe(0);
    expect(dailySpendStatus().spentUsd).toBeCloseTo(before + 0.15);
  });
  it("updates one matching settled receipt when a carrier corrects the minutes", async () => {
    const before = dailySpendStatus().spentUsd;
    const id = "br-corrected";
    const original = { ...call, id, request_id: id, receipt_id: "r-corrected" };
    remote.bridgeCall.mockResolvedValueOnce(original);
    accountBridgeCharge(await startPaidBridge(opts(ledger.reserveBridgeStart(start)!)));
    const adjusted = {
      ...original,
      charge: { ...original.charge, charged: "0.30", credit_issued: "1.20" },
    };
    accountBridgeCharge(adjusted);
    accountBridgeCharge(adjusted);
    accountBridgeCharge({ ...original, receipt_id: "wrong" });
    accountBridgeCharge({ ...original, charge: { ...original.charge, settled: false } });
    expect(dailySpendStatus().spentUsd).toBeCloseTo(before + 0.3);
    const receipts = () => ledger.listReceipts().filter((r) => r.oneshot_request_id === id);
    expect(receipts()).toHaveLength(1);
    expect(receipts()[0]?.memo).toContain("credit 1.20 USD");
    const free = {
      ...original,
      charge: { ...original.charge, charged: "0", credit_issued: "1.50" },
    };
    accountBridgeCharge(free);
    accountBridgeCharge(free);
    expect(dailySpendStatus().spentUsd).toBeCloseTo(before);
    expect(receipts()[0]?.cost_usd).toBe(0);
    expect(listPaymentHolds()).toHaveLength(0);
  });

  it.each([
    [501, "caller_ids_unsupported"],
    [503, "outbound_guard_unavailable"],
    [503, "controls_unavailable"],
    [503, "payer_proof_unavailable"],
    [503, "request_not_started"],
    [503, "service_unavailable", "Bridged calls are not available on this deployment."],
  ] as const)("releases a bridge-only non-admission (%i %s)", async (status, error, message?) => {
    const k = ledger.reserveBridgeStart(start)!;
    const failure = new ToolError(
      "Tool request failed",
      status,
      JSON.stringify({ error, message }),
    );
    remote.bridgeCall.mockRejectedValueOnce(failure);
    const result = await startPaidBridge(opts(k)).catch((e) => e);
    expect(result).toBe(failure);
    expect(isBridgeStartUncertain(result)).toBe(false);
    expect(classifyPaidCallFailure(result, "email").kind).toBe("held");
    expect(listPaymentHolds()).toHaveLength(0);
    expect(dailySpendStatus().reservedUsd).toBe(0);
  });

  it.each([
    [409, { error: "request_in_flight" }],
    [503, { error: "admission_unknown", request_id: "br-unknown" }],
    [503, { error: "service_unavailable" }],
    [503, { error: "request_not_started", request_id: "conflicting" }],
  ] as const)("preserves an ambiguous start (%i %o)", async (status, body) => {
    const k = ledger.reserveBridgeStart(start)!;
    const failure = new ToolError("Tool request failed", status, JSON.stringify(body));
    remote.bridgeCall.mockImplementationOnce(async (o: BridgeCallOptions) => {
      o.onRequestCreated?.({ idempotencyKey: k });
      throw failure;
    });
    const error = await startPaidBridge(opts(k)).catch((e) => e);
    expect(isBridgeStartUncertain(error)).toBe(true);
    expect(listPaymentHolds()).toMatchObject([
      { idempotency_key: k, request_id: failure.requestId ?? null },
    ]);
    expect(dailySpendStatus().reservedUsd).toBe(1.5);
    expect(ledger.reserveBridgeStart(start)).toBeNull();
  });

  it("retries unacknowledged orphan deletion before releasing the start", async () => {
    const k = ledger.reserveBridgeStart(start)!;
    const id = "br-orphan";
    const orphan = {
      ...call,
      id,
      request_id: id,
      recording: { mode: "always", status: "processing" },
    };
    remote.bridgeCall.mockImplementationOnce(async (o: BridgeCallOptions) => {
      o.onRequestCreated?.({ idempotencyKey: k });
      return orphan;
    });
    await startPaidBridge({ ...opts(k), record: "always" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    remote.getBridgeCall.mockResolvedValueOnce(orphan).mockResolvedValueOnce(orphan);
    remote.deleteBridgeRecordings
      .mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce({ id, recording: { status: "deleting" } });
    await recoverPendingBridgeStarts();
    expect(ledger.reserveBridgeStart(start)).toBeNull();
    expect(listPaymentHolds()).toHaveLength(1);
    await recoverPendingBridgeStarts();
    expect(remote.deleteBridgeRecordings).toHaveBeenCalledWith(id);
    expect(remote.deleteBridgeRecordings).toHaveBeenCalledTimes(2);
    expect(listPaymentHolds()).toHaveLength(0);
    expect(ledger.pendingBridgeStarts("9999")).toEqual([]);
    expect(remote.bridgeCall).toHaveBeenCalledTimes(1);
  });

  it("recovers an uncertain call by read, ends an orphan, never rings twice", async () => {
    const k = ledger.reserveBridgeStart(start)!;
    remote.bridgeCall.mockImplementationOnce(async (o: BridgeCallOptions) => {
      o.onRequestCreated?.({ idempotencyKey: k });
      throw new Error("transport uncertain");
    });
    const err = await startPaidBridge(opts(k)).catch((e) => e);
    expect(isBridgeStartUncertain(err)).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    recover.mockResolvedValueOnce({ request_id: "br-2" });
    remote.getBridgeCall
      .mockResolvedValueOnce({ id: "br-2", status: "holding" })
      .mockResolvedValueOnce({ ...call, id: "br-2", request_id: "br-2" });
    await recoverPendingBridgeStarts();
    expect(recover).toHaveBeenCalledWith("voice/bridge", k);
    expect(remote.hangupBridgeCall).toHaveBeenCalledWith("br-2");
    await recoverPendingBridgeStarts();
    expect(listPaymentHolds()).toEqual([]);
    expect(ledger.pendingBridgeStarts("9999")).toEqual([]);
    expect(remote.deleteBridgeRecordings).not.toHaveBeenCalled();
    expect(remote.bridgeCall).toHaveBeenCalledTimes(1);
  });
  it("refuses an unsafe start before payment", async () => {
    const err = await startPaidBridge({ ...opts("key"), connect: "auto" }).catch((e) => e);
    expect(isBridgeStartUncertain(err)).toBe(false);
    expect(remote.bridgeCall).not.toHaveBeenCalled();
  });
});
