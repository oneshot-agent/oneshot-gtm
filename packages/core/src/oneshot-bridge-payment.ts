import type { BridgeCallOptions, BridgeCallResult } from "@oneshot-agent/sdk";
import { estimateBridgeCost } from "@oneshot-gtm/shared-types";
import { tryReserveDailySpend } from "./daily-spend.ts";
import { sqliteToIso } from "./time.ts";
import { logEvent } from "./events.ts";
import { getLedger } from "./ledger.ts";
import { getAgent, oneshotStatusReads } from "./oneshot.ts";
import {
  classifyPaidCallFailure,
  isLocalPaymentRefusal,
  listPaymentHolds,
  resolvePaymentHold,
  withPaymentLiability,
  withPaymentOperation,
  withPaymentSpendReservation,
} from "./payment-holds.ts";
import { readStatusReply } from "./payment-reconcile.ts";
import { getSharedDb, type PaymentHold } from "./shared-db.ts";

class BridgeRefusal extends Error {}

export function isBridgeStartUncertain(error: unknown): boolean {
  return (
    !(error instanceof BridgeRefusal) &&
    !isLocalPaymentRefusal(error) &&
    classifyPaidCallFailure(error, "bridgeCall").kind === "held"
  );
}

/** Reserve both legs before the first network write. The claim outlives admission until actual settlement. */
export async function startPaidBridge(options: BridgeCallOptions): Promise<BridgeCallResult> {
  const key = options.idempotencyKey;
  const minutes = options.max_minutes ?? 10;
  if (
    !key ||
    options.connect !== "on_confirm" ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > 60
  )
    throw new BridgeRefusal("Missing call key, confirmation, or valid time limit");
  const cap = estimateBridgeCost(minutes);
  const reservation = tryReserveDailySpend(cap);
  if (!reservation.granted) throw new BridgeRefusal(reservation.reason);
  try {
    const agent = await getAgent();
    const ledger = getLedger();
    return await withPaymentSpendReservation(reservation.id, () =>
      withPaymentLiability(cap, () =>
        withPaymentOperation(
          key,
          () =>
            agent.bridgeCall({
              ...options,
              idempotencyKey: key,
              maxCost: cap,
              totalTimeoutMs: 60_000,
              decisionContext: { playName: "calls", callType: "voice.bridge" },
            }),
          // Serialize the admission-to-hold handoff with recovery, never a network request.
          (claim) =>
            ledger.inTransaction(() => {
              if (!ledger.untrackedBridgeStart(key))
                throw new BridgeRefusal("Call reservation expired before dialing");
              return claim();
            }),
        ),
      ),
    );
  } finally {
    reservation.release();
  }
}

function bridgeHolds() {
  const identity = getLedger().ledgerIdentity();
  return listPaymentHolds().filter(
    (h) => h.method === "bridgeCall" && h.ledger_identity === identity,
  );
}

function settle(call: BridgeCallResult, hold?: PaymentHold) {
  const charge = call.charge;
  if (!charge?.settled || !charge.charged || call.status !== "ended") return;
  const costUsd = Number(charge.charged);
  if (!Number.isFinite(costUsd) || costUsd < 0 || !charge.charged.trim()) return;
  const note = `OneShot bridge ${call.id}, receipt ${call.receipt_id ?? "pending"}, charge ${charge.charged} USD, credit ${charge.credit_issued ?? "pending"} USD`;
  const ledger = getLedger();
  if (call.receipt_id)
    ledger.reviseBridgeCharge({
      requestId: call.id,
      receiptId: call.receipt_id,
      costUsd,
      note,
      claimToken: hold?.claim_token,
    });
  if (!hold) return;
  ledger.recordReconciledPayment({
    receiptId: call.receipt_id,
    claimToken: hold.claim_token,
    requestId: call.id,
    costUsd,
    playName: "calls",
    callType: "voice.bridge",
    note,
    holdRequestId: hold.request_id,
  });
  resolvePaymentHold(hold.key, hold.claim_token, note);
}

/** Status polling must still work when the accounting store needs a retry. */
export function accountBridgeCharge(call: BridgeCallResult): void {
  if (!call.charge?.settled || call.status !== "ended") return;
  try {
    const hold = bridgeHolds().find((h) => h.request_id === call.id);
    settle(call, hold);
  } catch {
    logEvent("call.settlement_pending", { call_id: call.id }, "warn");
  }
}

/** No automatic redial. Recover only by the original wallet, admission key and returned bridge ID. */
export async function recoverPendingBridgeStarts(): Promise<void> {
  const ledger = getLedger();
  const before = Date.now() - 120_000;
  const beforeIso = new Date(before).toISOString();
  const holds = ledger.inTransaction(() => {
    const current = bridgeHolds();
    for (const attempt of ledger.pendingBridgeStarts(beforeIso)) {
      if (attempt.tracked || !current.some((h) => h.idempotency_key === attempt.key))
        ledger.finishBridgeStart(attempt.key);
    }
    return current;
  });
  if (!holds.length) return;
  const agent = await getAgent();
  const due = holds
    .filter(
      (h) =>
        h.wallet === agent.address.toLowerCase() && Date.parse(sqliteToIso(h.created_at)) <= before,
    )
    .toSorted((a, b) => (a.checked_at ?? "").localeCompare(b.checked_at ?? ""))
    .slice(0, 5);
  for (const hold of due) {
    try {
      getSharedDb().markPaymentChecked(hold.key, hold.claim_token);
      const key = hold.idempotency_key;
      let id = hold.request_id;
      if (!id && key) {
        const reads = await oneshotStatusReads();
        const recovered = await readStatusReply(() => reads.recover("voice/bridge", key));
        if (typeof recovered?.["request_id"] !== "string") continue;
        id = recovered["request_id"];
        getSharedDb().notePaymentRequest(hold.key, hold.claim_token, { requestId: id });
      }
      if (!id) continue;
      const call = await agent.getBridgeCall(id);
      if (call.id !== id) continue;
      // Fence a late admission before sending any irreversible orphan controls.
      if (key && ledger.claimBridgeCleanup(key, id, beforeIso)) {
        // A crash between admission and the local call insert must never connect a prospect.
        if (call.status !== "ended") {
          await agent.hangupBridgeCall(id);
          continue;
        }
        // The member's leg alone may have recorded. A successful DELETE
        // revokes access and durably queues erasure. Retry if not acknowledged.
        if (
          call.recording.mode !== "off" &&
          !["deleting", "deleted"].includes(call.recording.status)
        ) {
          const discard = await agent.deleteBridgeRecordings(id);
          if (discard.id !== id || !["deleting", "deleted"].includes(discard.recording.status))
            continue;
        }
        ledger.finishBridgeStart(key, id);
      }
      settle(call, hold);
    } catch {
      logEvent("call.recovery_pending", { key: hold.key }, "warn");
    }
  }
}
