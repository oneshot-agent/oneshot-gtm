import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeCallOptions, BridgeCallResult } from "@oneshot-agent/sdk";
import { getLedger } from "../src/ledger.ts";
import { listPaymentHolds, protectPayments, resolvePaymentHold } from "../src/payment-holds.ts";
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
};
const recover = vi.fn();
vi.mock("../src/oneshot.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/oneshot.ts")>()),
  getAgent: async () => protectPayments(remote, remote.address),
  oneshotStatusReads: async () => ({ wallet: remote.address, recover }),
}));
const ledger = getLedger();
const member = "test@example.org";
const start = { prospectId: 3, member, nowIso: "2026-01-01T00:00:00.000Z" };
const call = {
  id: "br-1",
  request_id: "br-1",
  receipt_id: "receipt",
  status: "ended",
  charge: { settled: true, charged: "0.15", credit_issued: "1.35" },
} as BridgeCallResult;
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
    expect(remote.bridgeCall).toHaveBeenCalledTimes(1);
  });
  it("refuses an unsafe start before payment", async () => {
    const err = await startPaidBridge({ ...opts("key"), connect: "auto" }).catch((e) => e);
    expect(isBridgeStartUncertain(err)).toBe(false);
    expect(remote.bridgeCall).not.toHaveBeenCalled();
  });
});
