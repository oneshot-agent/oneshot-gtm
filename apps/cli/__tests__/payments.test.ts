import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  Ledger,
  SharedDb,
  sharedDbPath,
  dailySpendStatus,
  getSharedDb,
  listPaymentHolds,
  protectPayments,
} from "@oneshot-gtm/core";
import {
  commandPaymentsReconcile,
  commandPaymentsRecord,
  commandPaymentsResolve,
} from "../src/commands/identities.ts";
import { ok } from "../src/output.ts";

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

it("fills the request ID on a receipt recorded by its claim token alone", async () => {
  const hold = await heldLookup();
  const id = ledger.recordReceipt({ playName: confirmed.play, callType: confirmed.callType });
  (ledger as unknown as { db: Database }).db
    .prepare("UPDATE receipts SET payment_claim_token = ? WHERE id = ?")
    .run(hold.claim_token, id);
  const opts = { ...confirmed, claimToken: hold.claim_token };
  await commandPaymentsRecord(hold.key, opts);
  expect(ledger.countReceipts()).toBe(1);
  expect(ledger.getReceipt(id)).toMatchObject({
    oneshot_request_id: confirmed.requestId,
    payment_claim_token: hold.claim_token,
    cost_usd: 0.03,
  });
  expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.03, reservedUsd: 0 });
  await expect(
    commandPaymentsRecord(hold.key, { ...opts, requestId: "another-request" }),
  ).rejects.toThrow("Conflicting receipt");
});

it("links a costed receipt with no claim only when the hold recorded its request ID", async () => {
  const hold = await heldLookup();
  const unrelated = ledger.recordReceipt({
    playName: confirmed.play,
    callType: confirmed.callType,
    costUsd: 0.03,
    oneshotRequestId: confirmed.requestId,
  });
  const opts = { ...confirmed, claimToken: hold.claim_token };
  await expect(commandPaymentsRecord(hold.key, opts)).rejects.toThrow("Conflicting receipt");
  expect(ledger.getReceipt(unrelated)).toMatchObject({ payment_claim_token: null });
  expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.03, reservedUsd: 0.04 });
  getSharedDb().holdPayment(hold.key, hold.claim_token, { requestId: confirmed.requestId });
  await commandPaymentsRecord(hold.key, opts);
  expect(ledger.countReceipts()).toBe(1);
  expect(ledger.getReceipt(unrelated)).toMatchObject({ payment_claim_token: hold.claim_token });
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

it("fills a domain receipt's missing cost once before resolving its cleanup hold", async () => {
  const result = { request_id: "domain-purchase", domain: "example.com" };
  const agent = protectPayments({ buyDomain: vi.fn().mockResolvedValue(result) }, "test-wallet");
  vi.spyOn(getSharedDb(), "releasePayment").mockImplementationOnce(() => {
    throw new Error("database locked");
  });
  try {
    expect(await agent.buyDomain()).toBe(result);
  } finally {
    vi.restoreAllMocks();
  }
  // A hold written before every claim named its ledger.
  const legacy = new Database(sharedDbPath());
  legacy.run("UPDATE payment_holds SET ledger_identity = NULL, workspace = NULL");
  legacy.close();
  const hold = listPaymentHolds()[0]!;
  const id = ledger.recordReceipt({
    playName: "setup",
    callType: "domain.setup",
    oneshotRequestId: result.request_id,
    signedReceipt: result,
  });
  (ledger as unknown as { db: Database }).db
    .prepare("UPDATE receipts SET created_at = datetime('now', '-2 days') WHERE id = ?")
    .run(id);
  const before = ledger.getReceipt(id)!;
  const opts = {
    ...confirmed,
    claimToken: hold.claim_token,
    requestId: result.request_id,
    costUsd: "12",
    play: "setup",
    callType: "domain.setup",
  };
  await expect(commandPaymentsRecord(hold.key, opts)).rejects.toThrow("--confirm-origin");
  await commandPaymentsRecord(hold.key, { ...opts, confirmOrigin: true });
  await commandPaymentsRecord(hold.key, { ...opts, confirmOrigin: true });
  expect(ledger.countReceipts()).toBe(1);
  expect(ledger.getReceipt(id)).toMatchObject({
    id,
    cost_usd: 12,
    signed_receipt: before.signed_receipt,
    decision_context: before.decision_context,
    memo: confirmed.note,
  });
  expect(dailySpendStatus().spentUsd).toBe(12);
  expect(listPaymentHolds()).toEqual([hold]);
  await expect(
    commandPaymentsRecord(hold.key, { ...opts, confirmOrigin: true, costUsd: "13" }),
  ).rejects.toThrow("Conflicting receipt");
  await commandPaymentsResolve(hold.key, { claimToken: hold.claim_token, note: "Charge recorded" });
  expect(listPaymentHolds()).toEqual([]);
  expect(dailySpendStatus().spentUsd).toBe(12);
});

it.each([false, true])(
  "records a migrated legacy claim before resolution (token column already exists: %s)",
  async (hasTokenColumn) => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-payment-"));
    vi.stubEnv("ONESHOT_GTM_SHARED", dir);
    try {
      const raw = new Database(sharedDbPath());
      raw.exec(`CREATE TABLE payment_holds (
        key TEXT PRIMARY KEY, wallet TEXT NOT NULL, method TEXT NOT NULL,
        settlement_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        ${hasTokenColumn ? ", claim_token TEXT NOT NULL DEFAULT ''" : ""}
      )`);
      raw.run("INSERT INTO payment_holds(key, wallet, method) VALUES (?, ?, ?)", [
        "legacy-one",
        "wallet",
        "personFollowers",
      ]);
      raw.run("INSERT INTO payment_holds(key, wallet, method) VALUES (?, ?, ?)", [
        "legacy-two",
        "wallet",
        "personPosts",
      ]);
      raw.close();
      const holds = listPaymentHolds();
      const hold = holds.find((row) => row.key === "legacy-one")!;
      const opts = { ...confirmed, claimToken: hold.claim_token, confirmOrigin: true };
      await commandPaymentsRecord(hold.key, opts);
      expect(hold.claim_token).not.toBe("");
      expect(new Set(holds.map((row) => row.claim_token)).size).toBe(2);
      const reopened = new SharedDb(sharedDbPath());
      try {
        expect(reopened.paymentHolds()).toEqual(holds);
      } finally {
        reopened.close();
      }
      await commandPaymentsRecord(hold.key, opts);
      expect(ledger.countReceipts()).toBe(1);
      expect(dailySpendStatus().spentUsd).toBe(0.03);
      expect(listPaymentHolds()).toEqual(holds);
      await commandPaymentsResolve(hold.key, {
        claimToken: hold.claim_token,
        note: "Charge recorded",
      });
      getSharedDb().claimPayment(hold.key, "wallet", "personFollowers", "replacement");
      await expect(commandPaymentsRecord(hold.key, opts)).rejects.toThrow("Payment hold changed");
      await expect(
        commandPaymentsResolve(hold.key, { claimToken: hold.claim_token, note: "Stale review" }),
      ).rejects.toThrow("Payment hold changed");
      expect(listPaymentHolds().find((row) => row.key === hold.key)?.claim_token).toBe(
        "replacement",
      );
    } finally {
      vi.unstubAllEnvs();
      getSharedDb();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("payments reconcile is a dry run by default and rejects a bad limit", async () => {
  await commandPaymentsReconcile({});
  expect(ok).toHaveBeenLastCalledWith(
    "Dry run: 0 holds checked, nothing changed. Pass --write to apply.",
  );
  await expect(commandPaymentsReconcile({ limit: "0" })).rejects.toThrow("--limit");
});
