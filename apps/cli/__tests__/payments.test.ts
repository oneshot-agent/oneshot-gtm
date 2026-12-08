import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  Ledger,
  dailySpendStatus,
  getSharedDb,
  listPaymentHolds,
  protectPayments,
} from "@oneshot-gtm/core";
import { commandPaymentsRecord, commandPaymentsResolve } from "../src/commands/identities.ts";

let ledger: Ledger;
vi.mock("../../../packages/core/src/ledger.ts", async () => ({
  ...(await vi.importActual<typeof import("../../../packages/core/src/ledger.ts")>(
    "../../../packages/core/src/ledger.ts",
  )),
  getLedger: () => ledger,
}));
vi.mock("../src/output.ts", () => ({ ok: vi.fn() }));
beforeEach(() => {
  ledger = new Ledger(":memory:");
});

afterEach(() => {
  for (const hold of listPaymentHolds()) getSharedDb().releasePayment(hold.key, hold.claim_token);
  ledger.close();
});

it("resolves only the claim token supplied by the operator", async () => {
  const agent = protectPayments(
    { personFollowers: vi.fn().mockRejectedValue(new Error("unknown outcome")) },
    "test-wallet",
  );
  await expect(agent.personFollowers()).rejects.toMatchObject({ name: "PaymentHeldError" });
  const hold = listPaymentHolds()[0]!;
  await expect(
    commandPaymentsResolve(hold.key, {
      claimToken: "earlier-claim",
      note: "Confirmed refusal",
    }),
  ).rejects.toThrow("Payment hold changed");
  expect(listPaymentHolds()).toEqual([hold]);
  await commandPaymentsResolve(hold.key, {
    claimToken: hold.claim_token,
    note: "Confirmed refusal",
  });
  expect(listPaymentHolds()).toEqual([]);
});

const confirmed = {
  requestId: "confirmed-request",
  costUsd: "0.03",
  play: "influencer",
  callType: "research.following",
  note: "Provider confirmed completed lookup",
};
async function heldLookup() {
  const agent = protectPayments(
    { personFollowers: vi.fn().mockRejectedValue(new Error("unknown outcome")) },
    "test-wallet",
  );
  await expect(agent.personFollowers()).rejects.toMatchObject({ name: "PaymentHeldError" });
  return listPaymentHolds()[0]!;
}

it("posts a confirmed charge once before resolving, including a hold with no request ID", async () => {
  const hold = await heldLookup();
  expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });
  const opts = { ...confirmed, claimToken: hold.claim_token };
  await commandPaymentsRecord(hold.key, opts);
  await commandPaymentsRecord(hold.key, opts);
  expect(listPaymentHolds()).toEqual([hold]);
  expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.03, reservedUsd: 0 });
  expect(ledger.getReceipt(1)?.memo).toBe(confirmed.note);
  await expect(commandPaymentsRecord(hold.key, { ...opts, costUsd: "0.02" })).rejects.toThrow(
    "Conflicting receipt",
  );
  await expect(
    commandPaymentsRecord(hold.key, { ...opts, requestId: "another-request" }),
  ).rejects.toThrow("Conflicting receipt");
  await commandPaymentsResolve(hold.key, { claimToken: hold.claim_token, note: "Charge recorded" });
  expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.03, reservedUsd: 0 });
});

it("refuses stale claims, another ledger, invalid costs and a different provider request", async () => {
  const hold = await heldLookup();
  const opts = { ...confirmed, claimToken: hold.claim_token };
  await expect(
    commandPaymentsRecord(hold.key, { ...opts, claimToken: "earlier-claim" }),
  ).rejects.toThrow("Payment hold changed");
  for (const costUsd of ["", "NaN", "-1", "Infinity"])
    await expect(commandPaymentsRecord(hold.key, { ...opts, costUsd })).rejects.toThrow(
      "nonnegative finite",
    );
  const origin = ledger;
  ledger = new Ledger(":memory:");
  try {
    await expect(commandPaymentsRecord(hold.key, opts)).rejects.toThrow(
      "originating workspace ledger",
    );
    expect(ledger.totalSpendUsd()).toBe(0);
  } finally {
    ledger.close();
    ledger = origin;
  }
  getSharedDb().holdPayment(hold.key, hold.claim_token, { requestId: "actual-request" });
  await expect(commandPaymentsRecord(hold.key, opts)).rejects.toThrow("Request ID does not match");
  expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });
});

it("requires explicit origin confirmation for legacy holds and refuses a receipt without cost", async () => {
  getSharedDb().claimPayment("legacy-hold", "test-wallet", "personFollowers", "legacy-claim");
  const opts = { ...confirmed, claimToken: "legacy-claim" };
  await expect(commandPaymentsRecord("legacy-hold", opts)).rejects.toThrow("--confirm-origin");
  ledger.recordReceipt({
    playName: confirmed.play,
    callType: confirmed.callType,
    oneshotRequestId: confirmed.requestId,
  });
  await expect(
    commandPaymentsRecord("legacy-hold", { ...opts, confirmOrigin: true }),
  ).rejects.toThrow("Conflicting receipt");
  await commandPaymentsRecord("legacy-hold", {
    ...opts,
    requestId: "legacy-confirmed",
    confirmOrigin: true,
  });
  expect(dailySpendStatus().spentUsd).toBe(0.03);
  expect(listPaymentHolds()).toHaveLength(1);
});
