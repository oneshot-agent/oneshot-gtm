import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logEvent } from "../src/events.ts";
import { getLedger } from "../src/ledger.ts";
import { listPaymentHolds, protectPayments } from "../src/payment-holds.ts";
import {
  decideFromRequest,
  readStatusReply,
  reconcilePaymentHolds,
  type HoldLookups,
} from "../src/payment-reconcile.ts";
import { getSharedDb, sharedDbPath } from "../src/shared-db.ts";

vi.mock("../src/events.ts", () => ({ logEvent: vi.fn() }));

const WALLET = "0xWallet";
const later = () => Date.now() + 2 * 60 * 60_000;
const audit = { decisionContext: { playName: "local-business", callType: "email.find" } };

beforeEach(() => {
  for (const h of listPaymentHolds()) getSharedDb().releasePayment(h.key, h.claim_token);
  vi.mocked(logEvent).mockClear();
});
afterEach(() => {
  for (const h of listPaymentHolds()) getSharedDb().releasePayment(h.key, h.claim_token);
});
const receiptFor = (requestId: string) =>
  getLedger()
    .listReceipts()
    .find((r) => r.oneshot_request_id === requestId);

/** A call OneShot accepted whose reply never arrived (the laptop slept, the process died). */
async function lostAfterAccept(method: string, ids: { requestId?: string; key?: string }) {
  const call = vi.fn(
    async (opts: {
      onRequestCreated?: (e: { idempotencyKey: string }) => void;
      onAccepted?: (e: { request_id: string }) => void;
    }) => {
      if (ids.key) opts.onRequestCreated?.({ idempotencyKey: ids.key });
      if (ids.requestId) opts.onAccepted?.({ request_id: ids.requestId });
      throw new TypeError("fetch failed");
    },
  );
  const agent = protectPayments({ [method]: call }, WALLET) as Record<
    string,
    (o: unknown) => Promise<unknown>
  >;
  await expect(agent[method]!({ name: "A B", ...audit })).rejects.toMatchObject({
    name: "PaymentHeldError",
  });
  return listPaymentHolds().find((h) => h.method === method)!;
}

function lookups(answers: {
  request?: Record<string, Record<string, unknown> | null>;
  recover?: Record<string, Record<string, unknown> | null>;
}): HoldLookups & { request: ReturnType<typeof vi.fn>; recover: ReturnType<typeof vi.fn> } {
  return {
    wallet: WALLET,
    request: vi.fn(async (id: string) => answers.request?.[id] ?? null),
    recover: vi.fn(async (_endpoint: string, key: string) => answers.recover?.[key] ?? null),
  };
}

const job = (status: string, settlement: string, cost?: number) => ({
  request_id: "req_1",
  status,
  settlement_status: settlement,
  execution_status: status,
  result: cost === undefined ? null : { cost },
});

describe("decideFromRequest", () => {
  it.each([
    [job("completed", "settled", 0.005), "record", "completed_charged"],
    [job("completed", "settled", 0), "release", "completed_free"],
    [job("completed", "settled"), "leave", "completed_cost_unknown"],
    [job("completed", "pending", 0.005), "wait", "completed_unsettled"],
    [job("failed", "failed"), "release", "failed_not_charged"],
    [job("failed", "settled"), "wait", "failed_refund_pending"],
    [job("processing", "pending"), "wait", "running"],
    [job("mystery", "settled"), "leave", "status_unknown"],
  ])("%j -> %s", (body, action, code) => {
    expect(decideFromRequest(body)).toMatchObject({ action, code });
  });
});

describe("charges and side effects", () => {
  it("a browser task is charged its billed cost", () => {
    const body = { ...job("completed", "settled"), result: { cost: 0.1, billed_cost: 0.12 } };
    expect(decideFromRequest(body, "personProfile")).toMatchObject({ costUsd: 0.1 });
    expect(decideFromRequest(body, "browser")).toMatchObject({ costUsd: 0.12 });
  });

  it.each(["email", "sms", "voice", "browser", "buyDomain", "tool"])(
    "a completed %s is left held so it cannot run again",
    (method) => {
      expect(decideFromRequest(job("completed", "settled", 0.01), method)).toMatchObject({
        action: "leave",
        code: "completed_side_effect",
        costUsd: 0.01,
      });
      expect(decideFromRequest(job("failed", "failed"), method)).toMatchObject({
        action: "release",
      });
    },
  );
});

describe("readStatusReply", () => {
  it("only a 404 means nothing is there; a malformed answer is an error", async () => {
    const notFound = Object.assign(new Error("not found"), { statusCode: 404 });
    await expect(readStatusReply(async () => Promise.reject(notFound))).resolves.toBeNull();
    for (const body of [null, "submission_not_found", [], 0])
      await expect(readStatusReply(async () => body)).rejects.toThrow("Malformed");
    await expect(readStatusReply(async () => ({ status: "completed" }))).resolves.toEqual({
      status: "completed",
    });
  });
});

describe("reconcilePaymentHolds", () => {
  it("keeps the request ID and key from the SDK callbacks while the call is in flight", async () => {
    let finish!: () => void;
    const call = vi.fn(
      (opts: {
        name: string;
        onRequestCreated: (e: { idempotencyKey: string }) => void;
        onAccepted: (e: { request_id: string }) => void;
      }) => {
        opts.onRequestCreated({ idempotencyKey: "0xkey" });
        opts.onAccepted({ request_id: "req_live" });
        return new Promise<void>((resolve) => (finish = resolve));
      },
    );
    const agent = protectPayments({ personEmail: call }, WALLET);
    const pending = agent.personEmail({
      name: "A B",
      ...audit,
      onRequestCreated: () => {},
      onAccepted: () => {},
    });
    // What a crash here would leave behind.
    const db = new Database(sharedDbPath(), { readonly: true });
    expect(
      db.query("SELECT request_id, idempotency_key, play_name, call_type FROM payment_holds").get(),
    ).toEqual({
      request_id: "req_live",
      idempotency_key: "0xkey",
      play_name: "local-business",
      call_type: "email.find",
    });
    db.close();
    finish();
    await pending;
    expect(listPaymentHolds()).toEqual([]);
  });

  it("posts a completed charge to the originating ledger, then releases", async () => {
    const hold = await lostAfterAccept("personEmail", { requestId: "req_done" });
    expect(hold.ledger_identity).toBe(getLedger().ledgerIdentity());
    const read = lookups({
      request: { req_done: { ...job("completed", "settled", 0.005), request_id: "req_done" } },
    });
    const [out] = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out).toMatchObject({ applied: true, decision: { action: "record", costUsd: 0.005 } });
    expect(listPaymentHolds()).toEqual([]);
    expect(receiptFor("req_done")).toMatchObject({
      cost_usd: 0.005,
      oneshot_request_id: "req_done",
      play_name: "local-business",
      call_type: "email.find",
    });
    expect(logEvent).toHaveBeenCalledWith(
      "payment.reconcile",
      expect.objectContaining({
        key: hold.key,
        action: "record",
        code: "completed_charged",
        applied: true,
      }),
      "info",
    );
  });

  it("a dry run reads OneShot and changes nothing", async () => {
    await lostAfterAccept("personEmail", { requestId: "req_dry" });
    const before = listPaymentHolds();
    const read = lookups({ request: { req_dry: job("completed", "settled", 0.005) } });
    const [out] = await reconcilePaymentHolds({ lookups: read, now: later() });
    expect(out).toMatchObject({ applied: false, decision: { action: "record" } });
    expect(listPaymentHolds()).toEqual(before);
    expect(receiptFor("req_dry")).toBeUndefined();
  });

  it("releases a failed job whose charge came back, waits on one still to be refunded", async () => {
    await lostAfterAccept("personProfile", { requestId: "req_refunded" });
    await lostAfterAccept("companyProfile", { requestId: "req_owed" });
    const read = lookups({
      request: { req_refunded: job("failed", "failed"), req_owed: job("failed", "settled") },
    });
    const out = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out.map((o) => [o.method, o.decision.action, o.applied])).toEqual([
      ["personProfile", "release", true],
      ["companyProfile", "wait", false],
    ]);
    expect(listPaymentHolds().map((h) => h.method)).toEqual(["companyProfile"]);
  });

  it("recovers by key: a durable lookup OneShot never admitted is released", async () => {
    await lostAfterAccept("personEmailStatus", { key: "0xnever" });
    const read = lookups({ recover: { "0xnever": null } });
    const [out] = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(read.recover).toHaveBeenCalledWith("lookup/person-email-status", "0xnever");
    expect(out).toMatchObject({ applied: true, decision: { code: "never_admitted" } });
    expect(listPaymentHolds()).toEqual([]);
  });

  it("a key miss for a call that never returned is left: the caller may only be suspended", async () => {
    const agent = protectPayments(
      {
        personEmailStatus: (opts: {
          email: string;
          onRequestCreated: (e: { idempotencyKey: string }) => void;
        }) => {
          opts.onRequestCreated({ idempotencyKey: "0xsleeping" });
          return new Promise(() => {});
        },
      },
      WALLET,
    );
    void agent.personEmailStatus({ email: "a@b.example", onRequestCreated: () => {} });
    const read = lookups({ recover: { "0xsleeping": null } });
    const [out] = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out).toMatchObject({ applied: false, decision: { code: "caller_never_returned" } });
    expect(listPaymentHolds()).toHaveLength(1);
  });

  it("a key miss after an ambiguous settlement came back is released", async () => {
    const agent = protectPayments(
      {
        personEmail: async (opts: {
          name: string;
          onRequestCreated: (e: { idempotencyKey: string }) => void;
        }) => {
          opts.onRequestCreated({ idempotencyKey: "0xambiguous" });
          throw Object.assign(new Error("settlement_ambiguous"), {
            name: "SettlementAmbiguousError",
          });
        },
      },
      WALLET,
    );
    await agent.personEmail({ name: "A B", onRequestCreated: () => {} }).catch(() => {});
    expect(listPaymentHolds()[0]).toMatchObject({ execution_uncertain: 0, call_returned: 1 });
    const read = lookups({ recover: { "0xambiguous": null } });
    const [out] = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out).toMatchObject({ applied: true, decision: { code: "never_admitted" } });
  });

  it("a late normal completion fills the reconciled receipt's envelope, once", async () => {
    await lostAfterAccept("personEmail", { requestId: "req_late" });
    const read = lookups({
      request: { req_late: { ...job("completed", "settled", 0.005), request_id: "req_late" } },
    });
    await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    const id = receiptFor("req_late")!.id;
    expect(
      getLedger().recordReceipt({
        playName: "local-business",
        callType: "email.find",
        costUsd: 0.005,
        oneshotRequestId: "req_late",
        signedReceipt: { request_id: "req_late", receipt_id: "rcpt_late" },
      }),
    ).toBe(id);
    expect(getLedger().getReceipt(id)?.signed_receipt).toContain("rcpt_late");
  });

  it("does not act on a hold that changed while OneShot was being read", async () => {
    await lostAfterAccept("personEmailStatus", { key: "0xmoving" });
    const read = lookups({});
    read.recover.mockImplementationOnce(async () => {
      const h = listPaymentHolds()[0]!;
      getSharedDb().notePaymentRequest(h.key, h.claim_token, { requestId: "req_arrived" });
      return null;
    });
    const [out] = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out).toMatchObject({ applied: false, decision: { code: "never_admitted" } });
    expect(listPaymentHolds()).toHaveLength(1);
  });

  it("recovers by key, then reads the request it names", async () => {
    await lostAfterAccept("personProfile", { key: "0xfound" });
    const read = lookups({
      recover: { "0xfound": { request_id: "req_found", status: "completed" } },
      request: { req_found: { ...job("completed", "settled", 0), request_id: "req_found" } },
    });
    const [out] = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out!.decision).toMatchObject({
      action: "release",
      code: "completed_free",
      requestId: "req_found",
    });
  });

  it("leaves a hold with no IDs, and one whose key OneShot may have forgotten", async () => {
    await lostAfterAccept("webRead", {});
    await lostAfterAccept("email", { key: "0xold" });
    const read = lookups({});
    const out = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out.map((o) => o.decision.code)).toEqual(["no_ids", "key_not_found"]);
    expect(listPaymentHolds()).toHaveLength(2);
  });

  it("holds with nothing to look up never fill the batch, and waiting ones rotate", async () => {
    for (const n of [1, 2, 3]) {
      const agent = protectPayments(
        { webRead: vi.fn().mockRejectedValue(new TypeError("fetch failed")) },
        WALLET,
      );
      await agent.webRead({ url: `https://example.com/${n}` }).catch(() => {});
    }
    await lostAfterAccept("personProfile", { requestId: "req_wait" });
    await lostAfterAccept("personEmail", { requestId: "req_next" });
    const read = lookups({
      request: { req_wait: job("processing", "pending"), req_next: job("processing", "pending") },
    });
    const first = await reconcilePaymentHolds({
      write: true,
      limit: 1,
      lookups: read,
      now: later(),
    });
    expect(first.map((o) => o.decision.code)).toEqual(["no_ids", "no_ids", "no_ids", "running"]);
    const second = await reconcilePaymentHolds({
      write: true,
      limit: 1,
      lookups: read,
      now: later() + 1,
    });
    expect(second.at(-1)!.method).toBe("personEmail");
    // The waiting oldest hold went to the back; the next one got its turn.
    expect(read.request.mock.calls.map(([id]) => id)).toEqual(["req_wait", "req_next"]);
  });

  it("skips young holds, other wallets and other ledgers", async () => {
    await lostAfterAccept("personEmail", { requestId: "req_1" });
    const read = lookups({ request: { req_1: job("failed", "failed") } });
    expect(await reconcilePaymentHolds({ write: true, lookups: read })).toEqual([]);
    expect(
      await reconcilePaymentHolds({
        write: true,
        lookups: { ...read, wallet: "0xother" },
        now: later(),
      }),
    ).toEqual([]);
    const db = new Database(sharedDbPath());
    db.run("UPDATE payment_holds SET ledger_identity = 'another-ledger'");
    db.close();
    expect(await reconcilePaymentHolds({ write: true, lookups: read, now: later() })).toEqual([]);
    expect(read.request).not.toHaveBeenCalled();
  });

  it("a lookup failure is logged and the batch carries on", async () => {
    await lostAfterAccept("personProfile", { requestId: "req_err" });
    await lostAfterAccept("personEmail", { requestId: "req_ok" });
    const read = lookups({ request: { req_ok: job("failed", "failed") } });
    read.request.mockImplementationOnce(async () => {
      throw new Error("503");
    });
    const out = await reconcilePaymentHolds({ write: true, lookups: read, now: later() });
    expect(out.map((o) => [o.method, o.applied, o.error])).toEqual([
      ["personProfile", false, "503"],
      ["personEmail", true, undefined],
    ]);
    expect(logEvent).toHaveBeenCalledWith(
      "payment.reconcile_failed",
      expect.objectContaining({ method: "personProfile" }),
      "warn",
    );
  });
});
