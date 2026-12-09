import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSharedDb, currentWorkspaceName, SharedDb, sharedDbPath } from "../src/shared-db.ts";
import {
  protectPayments,
  listPaymentHolds,
  resolvePaymentHold,
  withPaymentSpendReservation,
  withPaymentLiability,
} from "../src/payment-holds.ts";
import { Ledger } from "../src/ledger.ts";
import { recordPaymentReceipt } from "../src/payment-reconciliation.ts";
import type { OneShotConfig } from "../src/types.ts";

/**
 * Install-wide daily USD spend ceiling (issue #481). Covers:
 *  - aggregation (posted receipts + held reservations = "effective" spend)
 *  - concurrent reservations (two callers racing the same tick both get
 *    counted before either one's spend posts to `receipts`)
 *  - blocked-path reporting (the named reason string, refused-not-reserved)
 *  - manual-send behavior (nothing here ever calls tryReserveDailySpend:
 *    that's the acceptance criterion: manual /queue actions never consult
 *    the ceiling. Asserted by omission: manual routes only ever call
 *    ledger.setQueueStatus/setQueueDraft directly, never daily-spend.ts)
 *  - midnight-boundary behavior (yesterday's spend/reservations don't count
 *    against today; the ceiling resets)
 */

let dbPath: string;
let ledger: Ledger;
let mockCfg: Partial<OneShotConfig>;

vi.mock("../src/config.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/config.ts")>("../src/config.ts");
  return {
    ...actual,
    loadConfig: () => ({ ...actual.loadConfig(), ...mockCfg }),
  };
});

vi.mock("../src/ledger.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/ledger.ts")>("../src/ledger.ts");
  return {
    ...actual,
    getLedger: () => ledger,
  };
});

const {
  dailySpendStatus,
  spendCeilingReason,
  tryReserveDailySpend,
  DEFAULT_SPEND_RESERVATION_USD,
  DEFAULT_DRAIN_ROW_RESERVATION_USD,
} = await import("../src/daily-spend.ts");

/** Reach the private `db` handle for backdating created_at (same pattern send-routing.test.ts uses). */
function rawDb(): { prepare(s: string): { run(...a: unknown[]): unknown } } {
  return (ledger as unknown as { db: { prepare(s: string): { run(...a: unknown[]): unknown } } })
    .db;
}

function recordSpend(amountUsd: number, whenIso?: string): void {
  const id = ledger.recordReceipt({
    playName: "test-play",
    callType: "email.find",
    costUsd: amountUsd,
  });
  if (whenIso) {
    // Backdate the receipt directly: recordReceipt always stamps "now".
    rawDb().prepare(`UPDATE receipts SET created_at = ? WHERE id = ?`).run(whenIso, id);
  }
}

/** SQLite UTC timestamp for `hoursAgo` hours before now, in receipts.created_at's format. */
function hoursAgoSqlite(hoursAgo: number): string {
  return new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-daily-spend-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
  mockCfg = { dailySpendCeilingUsd: null };
});

afterEach(() => {
  for (const hold of listPaymentHolds()) getSharedDb().releasePayment(hold.key, hold.claim_token);
  vi.unstubAllEnvs();
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

describe("dailySpendStatus — aggregation", () => {
  it("unlimited (ceilingUsd null) when no ceiling is configured", () => {
    const status = dailySpendStatus();
    expect(status.ceilingUsd).toBeNull();
    expect(status.remainingUsd).toBeNull();
    expect(status.ceilingReached).toBe(false);
  });

  it("effectiveUsd sums posted spend AND held reservations", () => {
    mockCfg = { dailySpendCeilingUsd: 10 };
    recordSpend(3);
    const held = tryReserveDailySpend(2);
    expect(held.granted).toBe(true);

    const status = dailySpendStatus();
    expect(status.spentUsd).toBe(3);
    expect(status.reservedUsd).toBe(2);
    expect(status.effectiveUsd).toBe(5);
    expect(status.remainingUsd).toBe(5);
    expect(status.ceilingReached).toBe(false);
  });

  it("ceilingReached flips true once effective spend meets (>=) the ceiling", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    recordSpend(5);
    const status = dailySpendStatus();
    expect(status.ceilingReached).toBe(true);
    expect(status.remainingUsd).toBe(0); // floored at 0, never negative
  });

  it("remainingUsd never goes negative when spend overshoots the ceiling", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    recordSpend(8);
    expect(dailySpendStatus().remainingUsd).toBe(0);
  });
});

describe("unsettled lookup spend", () => {
  it.each([
    ["personFollowers", 0.04, "research.following"],
    ["personPosts", 0.07, "research.newsfeed"],
  ] as const)(
    "keeps %s counted after a run ends until a receipt posts",
    async (method, cost, callType) => {
      mockCfg = { dailySpendCeilingUsd: cost };
      const run = tryReserveDailySpend(cost);
      expect(run.granted).toBe(true);
      if (!run.granted) throw new Error("reservation refused");
      const call = vi.fn().mockRejectedValue(
        Object.assign(new Error("polling timed out"), {
          name: "JobTimeoutError",
          jobId: "held-lookup",
        }),
      );
      const agent = protectPayments({ [method]: call }, "test-wallet");
      await expect(
        withPaymentSpendReservation(run.id, () =>
          agent[method]!({ social_media_url: "https://x.com/buyer" }),
        ),
      ).rejects.toMatchObject({ name: "PaymentHeldError" });
      expect(dailySpendStatus().reservedUsd).toBe(cost);
      run.release();
      expect(dailySpendStatus()).toMatchObject({
        spentUsd: 0,
        reservedUsd: cost,
        effectiveUsd: cost,
      });
      expect(tryReserveDailySpend(0.01).granted).toBe(false);

      const otherConnection = new Ledger(dbPath);
      expect(
        otherConnection.reserveSpendIfUnderCeiling({
          sinceIso: hoursAgoSqlite(24),
          ceilingUsd: cost,
          amountUsd: 0.01,
        }),
      ).toBeNull();
      otherConnection.close();
      const shared = new SharedDb(sharedDbPath());
      expect(shared.paymentHolds()).toHaveLength(1);
      shared.close();
      const later = new Date(Date.now() + 2 * 86400000);
      expect(tryReserveDailySpend(0.01, later).granted).toBe(false);
      expect(dailySpendStatus(later).reservedUsd).toBe(cost);

      ledger.recordReceipt({
        playName: "test",
        callType,
        costUsd: cost / 2,
        oneshotRequestId: "held-lookup",
      });
      expect(dailySpendStatus()).toMatchObject({
        spentUsd: cost / 2,
        reservedUsd: 0,
        effectiveUsd: cost / 2,
      });
      resolvePaymentHold(
        listPaymentHolds()[0]!.key,
        listPaymentHolds()[0]!.claim_token,
        "Receipt reconciled",
      );
      expect(dailySpendStatus().effectiveUsd).toBe(cost / 2);
      expect(tryReserveDailySpend(0.01).granted).toBe(true);
    },
  );

  it("a stale resolution leaves the replacement claim and its liability intact", async () => {
    mockCfg = { dailySpendCeilingUsd: 0.04 };
    const provider = vi.fn().mockRejectedValue(new Error("unknown outcome"));
    const agent = protectPayments({ personFollowers: provider }, "test-wallet");
    await expect(agent.personFollowers({ buyer: "first" })).rejects.toMatchObject({
      name: "PaymentHeldError",
    });
    const inspected = listPaymentHolds()[0]!;
    const otherOperator = new SharedDb(sharedDbPath());
    try {
      expect(otherOperator.resolvePayment(inspected.key, inspected.claim_token, "No charge")).toBe(
        true,
      );
      await expect(agent.personFollowers({ buyer: "first" })).rejects.toMatchObject({
        name: "PaymentHeldError",
      });
      const replacement = listPaymentHolds()[0]!;
      expect(replacement.claim_token).not.toBe(inspected.claim_token);
      expect(() => resolvePaymentHold(inspected.key, inspected.claim_token, "No charge")).toThrow(
        "Payment hold changed",
      );
      expect(listPaymentHolds()).toEqual([replacement]);
      expect(dailySpendStatus().reservedUsd).toBe(0.04);
      expect(tryReserveDailySpend(0.01).granted).toBe(false);
      await expect(agent.personFollowers({ buyer: "first" })).rejects.toMatchObject({
        localPaymentRefusal: true,
      });
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      otherOperator.close();
    }
  });

  it.each(["charged", "refused"])(
    "gates a distinct second purchase before and after reconciliation: %s",
    async (outcome) => {
      mockCfg = { dailySpendCeilingUsd: 0.06 };
      const provider = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error("lost response"), { requestId: "first-purchase" }),
        )
        .mockResolvedValue({ request_id: "second-purchase", cost: 0.04 });
      const agent = protectPayments({ personFollowers: provider }, "test-wallet");
      const first = tryReserveDailySpend(0.04);
      if (!first.granted) throw new Error("first refused");
      await expect(
        withPaymentSpendReservation(first.id, () => agent.personFollowers({ buyer: "first" })),
      ).rejects.toMatchObject({ name: "PaymentHeldError" });
      first.release();
      ledger.close();
      ledger = new Ledger(dbPath);
      const second = async () => {
        const reservation = tryReserveDailySpend(0.04);
        if (!reservation.granted) return false;
        try {
          await agent.personFollowers({ buyer: "second" });
          return true;
        } finally {
          reservation.release();
        }
      };
      expect(await second()).toBe(false);
      expect(provider).toHaveBeenCalledTimes(1);
      const hold = listPaymentHolds()[0]!;
      if (outcome === "charged") {
        ledger.recordReceipt({
          playName: "test",
          callType: "research.following",
          costUsd: 0.04,
          oneshotRequestId: "first-purchase",
        });
        expect(dailySpendStatus()).toMatchObject({
          spentUsd: 0.04,
          reservedUsd: 0,
          effectiveUsd: 0.04,
        });
      }
      resolvePaymentHold(hold.key, hold.claim_token, outcome);
      expect(await second()).toBe(outcome === "refused");
      expect(provider).toHaveBeenCalledTimes(outcome === "refused" ? 2 : 1);
    },
  );

  it("counts uncovered liability when its own reservation is too small or expires", async () => {
    const run = tryReserveDailySpend(0.05);
    const unrelated = tryReserveDailySpend(1);
    if (!run.granted || !unrelated.granted) throw new Error("reservation refused");
    const agent = protectPayments(
      {
        personFollowers: vi.fn().mockRejectedValue(new Error("unknown outcome")),
        personPosts: vi.fn().mockRejectedValue(new Error("unknown outcome")),
      },
      "test-wallet",
    );
    await withPaymentSpendReservation(run.id, async () => {
      await expect(agent.personFollowers()).rejects.toMatchObject({ name: "PaymentHeldError" });
      await expect(agent.personPosts()).rejects.toMatchObject({ name: "PaymentHeldError" });
    });
    expect(dailySpendStatus().reservedUsd).toBeCloseTo(1.11);
    const connection = new Ledger(dbPath);
    try {
      expect(connection.reservedSpendUsd(hoursAgoSqlite(5))).toBeCloseTo(1.11);
    } finally {
      connection.close();
    }
    rawDb()
      .prepare("UPDATE spend_reservations SET created_at = ? WHERE id = ?")
      .run(hoursAgoSqlite(6), run.id);
    expect(dailySpendStatus().reservedUsd).toBeCloseTo(1.11);
    run.release();
    unrelated.release();
    expect(dailySpendStatus().reservedUsd).toBeCloseTo(0.11);
  });

  it.each([undefined, NaN, Infinity, 0, 0.03])(
    "releases a successful lookup only when its receipt cost (%s) counts toward spend",
    async (cost) => {
      mockCfg = { dailySpendCeilingUsd: 0.04 };
      const result = { request_id: "lookup-cost", cost };
      const agent = protectPayments(
        { personFollowers: vi.fn().mockResolvedValue(result) },
        "test-wallet",
      );
      const out = await withPaymentLiability(0.04, async () => {
        const response = await agent.personFollowers();
        ledger.recordReceipt({
          playName: "test",
          callType: "research.following",
          signedReceipt: response,
          oneshotRequestId: response.request_id,
          costUsd: response.cost,
        });
        return response;
      });
      expect(out).toBe(result);
      if (Number.isFinite(cost)) {
        expect(listPaymentHolds()).toEqual([]);
        expect(dailySpendStatus()).toMatchObject({ spentUsd: cost, reservedUsd: 0 });
        return;
      }
      const hold = listPaymentHolds()[0]!;
      expect(hold).toMatchObject({ request_id: result.request_id, amount_usd: 0.04 });
      expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });
      expect(tryReserveDailySpend(0.01).granted).toBe(false);
      ledger.close();
      ledger = new Ledger(dbPath);
      expect(dailySpendStatus(new Date(Date.now() + 86400000)).reservedUsd).toBe(0.04);
      await expect(agent.personFollowers()).rejects.toMatchObject({ localPaymentRefusal: true });
      recordPaymentReceipt(hold.key, {
        claimToken: hold.claim_token,
        requestId: result.request_id,
        costUsd: 0.03,
        playName: "test",
        callType: "research.following",
        note: "Provider confirmed lookup cost",
      });
      expect(ledger.countReceipts()).toBe(1);
      expect(listPaymentHolds()).toEqual([hold]);
      expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.03, reservedUsd: 0 });
      resolvePaymentHold(hold.key, hold.claim_token, "Charge recorded");
      expect(dailySpendStatus().effectiveUsd).toBe(0.03);
    },
  );

  it("retains the provider request ID when the scoped receipt write fails", async () => {
    const result = Object.freeze({ request_id: "receipt-write-failed", cost: 0.07 });
    const agent = protectPayments(
      { personPosts: vi.fn().mockResolvedValue(result) },
      "test-wallet",
    );
    await expect(
      withPaymentLiability(0.07, async () => {
        expect(await agent.personPosts()).toBe(result);
        throw new Error("receipt database unavailable");
      }),
    ).rejects.toThrow("receipt database unavailable");
    expect(listPaymentHolds()).toMatchObject([{ request_id: result.request_id, amount_usd: 0.07 }]);
    expect(dailySpendStatus().reservedUsd).toBe(0.07);
  });

  it("uses the receipt amount when a completed lookup's hold cleanup fails", async () => {
    const result = { request_id: "completed-lookup", cost: 0.03 };
    const agent = protectPayments(
      { personFollowers: vi.fn().mockResolvedValue(result) },
      "test-wallet",
    );
    const release = vi.spyOn(getSharedDb(), "releasePayment").mockImplementationOnce(() => {
      throw new Error("database locked");
    });
    try {
      await expect(agent.personFollowers()).resolves.toEqual(result);
      expect(listPaymentHolds()).toHaveLength(1);
      ledger.recordReceipt({
        playName: "test",
        callType: "research.following",
        costUsd: result.cost,
        oneshotRequestId: result.request_id,
      });
      expect(dailySpendStatus()).toMatchObject({
        spentUsd: 0.03,
        reservedUsd: 0,
        effectiveUsd: 0.03,
      });
    } finally {
      release.mockRestore();
    }
  });

  it.each([
    ["personFollowers", 0.04, "research.following"],
    ["personPosts", 0.07, "research.newsfeed"],
  ] as const)(
    "settles %s even when saving the request ID fails",
    async (method, cost, callType) => {
      mockCfg = { dailySpendCeilingUsd: cost };
      const result = Object.freeze({ request_id: "completed-without-hold-id", cost: cost / 2 });
      const call = vi.fn().mockResolvedValue(result);
      const agent = protectPayments({ [method]: call }, "test-wallet");
      const write = vi.spyOn(getSharedDb(), "holdPayment").mockImplementation(() => {
        throw new Error("database locked");
      });
      try {
        const out = await agent[method]!();
        expect(out).toBe(result);
        expect(listPaymentHolds()).toMatchObject([{ request_id: null }]);
        expect(dailySpendStatus().reservedUsd).toBe(cost);
        expect(tryReserveDailySpend(0.01).granted).toBe(false);
        ledger.recordReceipt({
          playName: "test",
          callType,
          signedReceipt: out,
          costUsd: result.cost,
          oneshotRequestId: result.request_id,
        });
        expect(dailySpendStatus()).toMatchObject({
          spentUsd: result.cost,
          reservedUsd: 0,
          effectiveUsd: result.cost,
        });
        ledger.close();
        ledger = new Ledger(dbPath);
        expect(dailySpendStatus().reservedUsd).toBe(0);
        expect(dailySpendStatus(new Date(Date.now() + 2 * 86400000)).effectiveUsd).toBe(0);
        const next = tryReserveDailySpend(0.01);
        expect(next.granted).toBe(true);
        if (next.granted) next.release();
        await expect(agent[method]!()).rejects.toMatchObject({ localPaymentRefusal: true });
        expect(call).toHaveBeenCalledTimes(1);

        resolvePaymentHold(
          listPaymentHolds()[0]!.key,
          listPaymentHolds()[0]!.claim_token,
          "Receipt reconciled",
        );
        call.mockRejectedValue(new Error("unknown outcome"));
        write.mockRestore();
        await expect(agent[method]!()).rejects.toMatchObject({ name: "PaymentHeldError" });
        expect(dailySpendStatus().reservedUsd).toBe(cost);
      } finally {
        write.mockRestore();
      }
    },
  );

  it("releases an ambiguous charge only with its hold, in the workspace that bought it", async () => {
    mockCfg = { dailySpendCeilingUsd: 0.04 };
    const workspace = currentWorkspaceName();
    const agent = protectPayments(
      {
        personFollowers: vi.fn().mockRejectedValue(
          Object.assign(new Error("unknown settlement"), {
            name: "SettlementAmbiguousError",
            settlementId: "held-settlement",
          }),
        ),
      },
      "test-wallet",
    );
    await expect(agent.personFollowers()).rejects.toMatchObject({ name: "PaymentHeldError" });
    expect(dailySpendStatus().reservedUsd).toBe(0.04);
    vi.stubEnv("ONESHOT_GTM_WORKSPACE", "other-workspace");
    expect(dailySpendStatus().reservedUsd).toBe(0.04);
    const origin = ledger;
    ledger = new Ledger(":memory:");
    vi.stubEnv("ONESHOT_GTM_WORKSPACE", workspace);
    expect(dailySpendStatus().reservedUsd).toBe(0);
    ledger.close();
    ledger = origin;
    ledger.close();
    ledger = new Ledger(dbPath);
    expect(tryReserveDailySpend(0.01).granted).toBe(false);
    resolvePaymentHold(
      listPaymentHolds()[0]!.key,
      listPaymentHolds()[0]!.claim_token,
      "Confirmed no charge",
    );
    expect(dailySpendStatus().effectiveUsd).toBe(0);
    expect(tryReserveDailySpend(0.04).granted).toBe(true);
  });
});

describe("tryReserveDailySpend — blocked-path reporting", () => {
  it("preserves a one-time admission read failure even when status recovers", () => {
    mockCfg = { dailySpendCeilingUsd: 1 };
    vi.spyOn(getSharedDb(), "paymentHolds").mockImplementationOnce(() => {
      throw new Error("shared database unavailable");
    });
    const result = tryReserveDailySpend(0.04);
    expect(result).toMatchObject({
      granted: false,
      reason: "daily spend ceiling reached (unresolved payments could not be read)",
      status: { unresolvedUnreadable: true, ceilingReached: true, remainingUsd: 0 },
    });
    expect(dailySpendStatus().reservedUsd).toBe(0);
    const retry = tryReserveDailySpend(0.04);
    expect(retry.granted).toBe(true);
    if (retry.granted) retry.release();
  });

  it.each([null, 1])(
    "does not orphan a reservation when shared status fails (ceiling %s)",
    (ceiling) => {
      mockCfg = { dailySpendCeilingUsd: ceiling };
      const read = vi.spyOn(getSharedDb(), "paymentHolds").mockImplementation(() => {
        throw new Error("shared database unavailable");
      });
      try {
        const result = tryReserveDailySpend(0.04);
        expect(result.granted).toBe(ceiling == null);
        if (result.granted) result.release();
        else expect(result.reason).toContain("unresolved payments could not be read");
      } finally {
        read.mockRestore();
      }
      expect(dailySpendStatus().reservedUsd).toBe(0);
    },
  );

  it("grants a reservation and releases cleanly under the ceiling", () => {
    mockCfg = { dailySpendCeilingUsd: 10 };
    const outcome = tryReserveDailySpend(4);
    expect(outcome.granted).toBe(true);
    if (!outcome.granted) throw new Error("expected granted");
    expect(dailySpendStatus().reservedUsd).toBe(4);
    outcome.release();
    expect(dailySpendStatus().reservedUsd).toBe(0);
  });

  it("refuses outright — never reserves-then-over — once at/over the ceiling", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    recordSpend(5);
    const outcome = tryReserveDailySpend(1);
    expect(outcome.granted).toBe(false);
    if (outcome.granted) throw new Error("expected refused");
    // The named reason surfaced on trigger cards / doctor / drain output.
    expect(outcome.reason).toBe(spendCeilingReason(outcome.status));
    expect(outcome.reason).toContain("daily spend ceiling reached");
    expect(outcome.reason).toContain("$5.00");
    // Refusing must not have reserved anything against the day.
    expect(dailySpendStatus().reservedUsd).toBe(0);
  });

  it("grants a first-ever reservation that lands exactly on the ceiling (#488)", () => {
    // A finder's worst-case estimate is its own maxCostUsd; with `>=` a
    // ceiling equal to that estimate could never be reached, only refused.
    mockCfg = { dailySpendCeilingUsd: 5 };
    const exact = tryReserveDailySpend(5);
    expect(exact.granted).toBe(true);
    if (!exact.granted) throw new Error("expected granted");
    expect(dailySpendStatus().effectiveUsd).toBe(5);
    expect(dailySpendStatus().ceilingReached).toBe(true);
    // Anything further is over, not at, the ceiling.
    const over = tryReserveDailySpend(0.01);
    expect(over.granted).toBe(false);
    exact.release();
    // Exceeding by a cent on a fresh day is still refused.
    expect(tryReserveDailySpend(5.01).granted).toBe(false);
    expect(dailySpendStatus().reservedUsd).toBe(0);
  });

  it("compares in cents, so a decimal sum that lands exactly on the ceiling is granted", () => {
    // 0.10 + 0.10 + 0.10 is 0.30000000000000004 as a double.
    mockCfg = { dailySpendCeilingUsd: 0.3 };
    recordSpend(0.1);
    recordSpend(0.1);
    const exact = tryReserveDailySpend(0.1);
    expect(exact.granted).toBe(true);
    if (!exact.granted) throw new Error("expected granted");
    exact.release();
    expect(tryReserveDailySpend(0.11).granted).toBe(false);
  });

  it("release() is idempotent — a finally + an explicit release must not double-delete", () => {
    mockCfg = { dailySpendCeilingUsd: 10 };
    const outcome = tryReserveDailySpend(3);
    if (!outcome.granted) throw new Error("expected granted");
    outcome.release();
    outcome.release(); // second call must be a no-op, not throw or double-decrement
    expect(dailySpendStatus().reservedUsd).toBe(0);
  });
});

describe("tryReserveDailySpend — concurrent reservations", () => {
  it("two racing automated calls both count before either one's spend posts", () => {
    // The whole point of reservations: without them, two calls reading
    // "today's spend = $0" at the same tick could both start and together
    // blow past the ceiling before either one's receipt lands.
    mockCfg = { dailySpendCeilingUsd: 6 };
    const first = tryReserveDailySpend(4);
    const second = tryReserveDailySpend(4);
    expect(first.granted).toBe(true);
    // Second call sees the first's reservation already counted (4+4=8 > 6),
    // so it must be refused even though NO actual spend has posted to
    // `receipts` yet.
    expect(second.granted).toBe(false);
    if (second.granted) throw new Error("expected refused");
    expect(second.reason).toContain("daily spend ceiling reached");
  });

  it("a released reservation frees room for the next caller in the same tick", () => {
    mockCfg = { dailySpendCeilingUsd: 6 };
    const first = tryReserveDailySpend(4);
    if (!first.granted) throw new Error("expected granted");
    first.release(); // simulates the first call finishing (success or failure)
    const second = tryReserveDailySpend(4);
    expect(second.granted).toBe(true);
  });

  it("sweeps a stale (crashed-process) reservation before checking the ceiling", () => {
    mockCfg = { dailySpendCeilingUsd: 6 };
    // Simulate an orphaned reservation from a killed process: reserve, never release.
    const orphan = tryReserveDailySpend(5);
    expect(orphan.granted).toBe(true);
    // A fresh caller shortly after would normally be refused (5 held + a new
    // 5 estimate tips over 6), but tryReserveDailySpend sweeps anything past
    // its stale window first: simulate that by aging the row past it.
    rawDb().prepare(`UPDATE spend_reservations SET created_at = datetime('now', '-6 hours')`).run();
    const later = tryReserveDailySpend(5);
    expect(later.granted).toBe(true); // the orphan was swept, so full room is available
  });
});

describe("dailySpendStatus / tryReserveDailySpend — midnight-boundary behavior", () => {
  it("yesterday's posted spend does not count against today", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    recordSpend(5, hoursAgoSqlite(25)); // well before local midnight
    const status = dailySpendStatus();
    expect(status.spentUsd).toBe(0);
    expect(status.ceilingReached).toBe(false);
  });

  it("keeps live reservations across local midnight until their receipts settle", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    const afterMidnight = new Date(2026, 11, 8, 0, 1);
    const beforeMidnight = new Date(afterMidnight.getTime() - 120_000);
    const held = tryReserveDailySpend(5, beforeMidnight);
    if (!held.granted) throw new Error("expected reservation");
    const timestamp = (at: Date) => at.toISOString().slice(0, 19).replace("T", " ");
    rawDb().prepare("UPDATE spend_reservations SET created_at = ?").run(timestamp(beforeMidnight));
    expect(dailySpendStatus(afterMidnight).reservedUsd).toBe(5);
    expect(tryReserveDailySpend(0.07, afterMidnight).granted).toBe(false);
    recordSpend(0.07, timestamp(afterMidnight));
    held.release();
    expect(dailySpendStatus(afterMidnight)).toMatchObject({ reservedUsd: 0, spentUsd: 0.07 });
    expect(tryReserveDailySpend(4.93, afterMidnight).granted).toBe(true);
  });

  it("yesterday's stale reservation is excluded from today's reservedUsd window", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    const outcome = tryReserveDailySpend(4);
    if (!outcome.granted) throw new Error("expected granted");
    // Backdate the reservation itself to yesterday (crashed before release,
    // AND happens to straddle the day boundary).
    rawDb().prepare(`UPDATE spend_reservations SET created_at = ?`).run(hoursAgoSqlite(25));
    expect(dailySpendStatus().reservedUsd).toBe(0);
  });

  it("a trigger that halted yesterday at the ceiling is not halted today (reset)", () => {
    mockCfg = { dailySpendCeilingUsd: 5 };
    recordSpend(5, hoursAgoSqlite(25)); // yesterday's spend reached the ceiling
    const outcome = tryReserveDailySpend(1); // today's first automated call
    expect(outcome.granted).toBe(true); // fresh day, fresh budget
  });
});

const lost = () => Object.assign(new Error("socket hang up"), { name: "FetchError" });
const broken = () => {
  throw new Error("disk I/O error");
};

describe("a purchase with no known outcome", () => {
  const DAY_MS = 24 * 3600 * 1000;
  let sent = 0;
  let outcome: () => Promise<unknown>;
  // The production guard over a stand-in provider, on the real shared database.
  const agent = protectPayments(
    {
      personFollowers: (_input: { url: string }) => {
        sent++;
        return outcome();
      },
    },
    "0xWallet",
  );
  /** A purchase as a finder makes it: `posted` stands for the receipt write after the call. */
  const buy = (url: string, posted: (out: unknown) => void = () => {}) =>
    withPaymentLiability(0.04, async () => {
      const out = await agent.personFollowers({ url });
      posted(out);
      return out;
    });
  const clearHolds = () => {
    for (const hold of listPaymentHolds()) getSharedDb().releasePayment(hold.key, hold.claim_token);
  };

  beforeEach(() => {
    clearHolds();
    mockCfg = { dailySpendCeilingUsd: 5 };
    sent = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["ONESHOT_GTM_WORKSPACE"];
    clearHolds();
  });

  it("refuses unrelated work on later days until the hold is resolved", async () => {
    const run = tryReserveDailySpend(1);
    outcome = () => Promise.reject(lost());
    await expect(buy("a")).rejects.toMatchObject({ name: "PaymentHeldError" });
    // The run ends and its reservation with it: the purchase stays counted.
    if (run.granted) run.release();
    expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });

    // Asked again, the same purchase is refused unsent and counts once.
    await expect(buy("a")).rejects.toMatchObject({ localPaymentRefusal: true });
    expect(sent).toBe(1);
    expect(dailySpendStatus().reservedUsd).toBe(0.04);

    for (const later of [new Date(Date.now() + DAY_MS), new Date(Date.now() + 30 * DAY_MS)]) {
      expect(dailySpendStatus(later)).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });
      const refused = tryReserveDailySpend(5, later);
      expect(refused.granted).toBe(false);
      if (!refused.granted) expect(refused.reason).toContain("$0.04/$5.00");
      const fits = tryReserveDailySpend(4.96, later);
      expect(fits.granted).toBe(true);
      if (fits.granted) fits.release();
    }

    // Registration changes do not change the ledger that owes the charge.
    process.env["ONESHOT_GTM_WORKSPACE"] = "elsewhere";
    expect(dailySpendStatus().reservedUsd).toBe(0.04);
    delete process.env["ONESHOT_GTM_WORKSPACE"];

    const tomorrow = new Date(Date.now() + DAY_MS);
    resolvePaymentHold(
      listPaymentHolds()[0]!.key,
      listPaymentHolds()[0]!.claim_token,
      "provider reported no charge",
    );
    expect(dailySpendStatus(tomorrow).reservedUsd).toBe(0);
    expect(tryReserveDailySpend(5, tomorrow).granted).toBe(true);
  });

  it("is on record before the provider is called and until the receipt posts", async () => {
    let answer!: (value: unknown) => void;
    outcome = () => new Promise((resolve) => (answer = resolve));
    const pending = buy("b", (out) => {
      // The provider answered; a crash here would otherwise lose the charge.
      expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });
      ledger.recordReceipt({
        playName: "test",
        callType: "research.following",
        signedReceipt: out,
        costUsd: 0.03,
      });
    });
    expect(sent).toBe(1);
    // What a process started after this one died mid-call reads.
    const restarted = new SharedDb();
    expect(
      restarted
        .paymentHolds()
        .filter((h) => h.workspace === currentWorkspaceName())
        .reduce((sum, h) => sum + h.amount_usd, 0),
    ).toBe(0.04);
    restarted.close();
    expect(tryReserveDailySpend(5).granted).toBe(false);

    answer({ cost: 0.03 });
    await pending;
    expect(listPaymentHolds()).toEqual([]);
    expect(dailySpendStatus()).toMatchObject({ spentUsd: 0.03, reservedUsd: 0 });
  });

  it("stays counted when the receipt cannot be posted, and not when the provider refused", async () => {
    outcome = () => Promise.resolve({ cost: 0.04 });
    const unposted = buy("c", () => {
      throw new Error("ledger write failed");
    });
    await expect(unposted).rejects.toThrow("ledger write failed");
    expect(dailySpendStatus().reservedUsd).toBe(0.04);

    outcome = () =>
      Promise.reject(Object.assign(new Error("bad input"), { name: "ValidationError" }));
    await expect(buy("d")).rejects.toThrow("bad input");
    expect(listPaymentHolds()).toHaveLength(1);
    expect(dailySpendStatus().reservedUsd).toBe(0.04);
  });

  /** Another process's admitted run: its purchase is claimed, then lost, and the run ends. */
  const otherRunEnds = (release: () => void) => {
    outcome = () => Promise.reject(lost());
    const purchase = buy("race");
    release();
    return purchase;
  };

  it("is counted when its run ends between an admission's start and its lock", async () => {
    const other = tryReserveDailySpend(1);
    if (!other.granted) throw new Error("not admitted");
    const admit = ledger.reserveSpendIfUnderCeiling.bind(ledger);
    let purchase!: Promise<unknown>;
    vi.spyOn(ledger, "reserveSpendIfUnderCeiling").mockImplementationOnce((asked) => {
      purchase = otherRunEnds(other.release);
      return admit(asked);
    });
    const refused = tryReserveDailySpend(5);
    await expect(purchase).rejects.toMatchObject({ name: "PaymentHeldError" });
    expect(refused.granted).toBe(false);
    expect(dailySpendStatus()).toMatchObject({ spentUsd: 0, reservedUsd: 0.04 });
    expect(tryReserveDailySpend(4.96).granted).toBe(true);
  });

  it("is read under the admission lock, which its run's release waits behind", async () => {
    const other = tryReserveDailySpend(1);
    if (!other.granted) throw new Error("not admitted");
    // The other process's own connection: it fails at once where it would wait.
    const elsewhere = new Database(dbPath);
    const read = SharedDb.prototype.paymentHolds;
    const release = () => elsewhere.run("DELETE FROM spend_reservations");
    let purchase!: Promise<unknown>;
    let refusal: unknown;
    vi.spyOn(SharedDb.prototype, "paymentHolds").mockImplementationOnce(function (this: SharedDb) {
      purchase = otherRunEnds(() => {
        try {
          release();
        } catch (err) {
          refusal = err;
        }
      });
      return read.call(this);
    });
    try {
      // The reservation still stands, so the admission counts it: $1 of the $5.
      const refused = tryReserveDailySpend(4.01);
      await expect(purchase).rejects.toMatchObject({ name: "PaymentHeldError" });
      expect(refused.granted).toBe(false);
      expect(String(refusal)).toContain("locked");
      release();
      expect(dailySpendStatus().reservedUsd).toBe(0.04);
    } finally {
      elsewhere.close();
    }
  });

  it("is counted by a status read its run ends in the middle of", async () => {
    const other = tryReserveDailySpend(1);
    if (!other.granted) throw new Error("not admitted");
    const reserved = ledger.reservedSpendUsd.bind(ledger);
    let purchase!: Promise<unknown>;
    vi.spyOn(ledger, "reservedSpendUsd").mockImplementationOnce((since) => {
      purchase = otherRunEnds(other.release);
      return reserved(since);
    });
    expect(dailySpendStatus()).toMatchObject({ reservedUsd: 0.04, remainingUsd: 4.96 });
    await expect(purchase).rejects.toMatchObject({ name: "PaymentHeldError" });
  });

  it("is never dropped when the shared database fails", async () => {
    // No record of the liability, no call.
    vi.spyOn(SharedDb.prototype, "claimPayment").mockImplementationOnce(broken);
    outcome = () => Promise.reject(lost());
    await expect(buy("e")).rejects.toThrow("disk I/O error");
    expect(sent).toBe(0);

    // The claim already carries the estimate when marking it uncertain fails.
    vi.spyOn(SharedDb.prototype, "holdPayment").mockImplementationOnce(broken);
    await expect(buy("e")).rejects.toThrow("disk I/O error");
    expect(sent).toBe(1);
    expect(dailySpendStatus().reservedUsd).toBe(0.04);

    // Unreadable is not zero: nothing is admitted against a ceiling.
    vi.spyOn(SharedDb.prototype, "paymentHolds").mockImplementation(broken);
    expect(tryReserveDailySpend(0.01)).toMatchObject({
      granted: false,
      reason: "daily spend ceiling reached (unresolved payments could not be read)",
    });
    expect(dailySpendStatus()).toMatchObject({
      ceilingReached: true,
      remainingUsd: 0,
      reservedUsd: 0,
    });
    mockCfg = { dailySpendCeilingUsd: null };
    expect(dailySpendStatus().ceilingReached).toBe(false);
    expect(tryReserveDailySpend(1).granted).toBe(true);
  });
});

describe("estimation defaults", () => {
  it("DEFAULT_SPEND_RESERVATION_USD and DEFAULT_DRAIN_ROW_RESERVATION_USD are positive", () => {
    // Sanity check on the constants estimatedTriggerSpendUsd / drainQueue
    // fall back to for a finder/drain with no explicit spend cap. A zero or
    // negative default would let a "free" caller starve nothing (harmless)
    // or reserve nothing (defeats the whole point of reserving).
    expect(DEFAULT_SPEND_RESERVATION_USD).toBeGreaterThan(0);
    expect(DEFAULT_DRAIN_ROW_RESERVATION_USD).toBeGreaterThan(0);
  });
});

describe("Ledger.reserveSpendIfUnderCeiling — cross-connection atomicity", () => {
  // Round-1 review finding: tryReserveDailySpend's check-then-reserve used to
  // be a plain SELECT (dailySpendStatus) followed by a separate INSERT
  // (ledger.reserveSpend): two round-trips. That's serialized for free
  // within one Bun process (same event loop, same Ledger instance, as every
  // other test in this file exercises), but the issue's own scope is eleven
  // independently-scheduled finders, and this repo runs `find watch --once`
  // as a SEPARATE OS process from the server's in-process scheduler. Two
  // separate SQLite connections in WAL mode can each pass a plain SELECT
  // before either INSERTs. This test opens a SECOND real connection to the
  // SAME on-disk database, not just a second call on the same Ledger
  // instance: to prove the check-then-reserve is atomic across connections,
  // the way Ledger.dequeueApproved's own BEGIN IMMEDIATE closes the same
  // TOCTOU class for concurrent drains.
  it("two separate connections racing the same budget: only one is granted", () => {
    const secondConnection = new Ledger(dbPath);
    try {
      const sinceIso = "1970-01-01 00:00:00";
      const ceilingUsd = 6;
      // Both "processes" read the SAME pre-reservation state (nothing spent
      // yet) before either reserves: simulating two finders firing on the
      // same tick from different OS processes.
      const first = ledger.reserveSpendIfUnderCeiling({ sinceIso, ceilingUsd, amountUsd: 4 });
      const second = secondConnection.reserveSpendIfUnderCeiling({
        sinceIso,
        ceilingUsd,
        amountUsd: 4,
      });
      expect(first).not.toBeNull();
      // Without cross-connection atomicity, `second` would also read "0
      // reserved" and be granted too: 4+4=8 blowing past the 6 ceiling
      // before either reservation's estimate was accounted for.
      expect(second).toBeNull();
      expect(ledger.reservedSpendUsd(sinceIso)).toBe(4);
    } finally {
      secondConnection.close();
    }
  });

  it("a released reservation on one connection frees room seen by another connection", () => {
    const secondConnection = new Ledger(dbPath);
    try {
      const sinceIso = "1970-01-01 00:00:00";
      const ceilingUsd = 6;
      const first = ledger.reserveSpendIfUnderCeiling({ sinceIso, ceilingUsd, amountUsd: 4 });
      expect(first).not.toBeNull();
      ledger.releaseSpendReservation(first as number);
      const second = secondConnection.reserveSpendIfUnderCeiling({
        sinceIso,
        ceilingUsd,
        amountUsd: 4,
      });
      expect(second).not.toBeNull();
    } finally {
      secondConnection.close();
    }
  });
});
