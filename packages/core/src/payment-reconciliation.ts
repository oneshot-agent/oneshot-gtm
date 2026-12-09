import { getLedger } from "./ledger.ts";
import { listPaymentHolds } from "./payment-holds.ts";

export function recordPaymentReceipt(
  key: string,
  input: {
    claimToken: string;
    requestId: string;
    costUsd: number;
    playName: string;
    callType: string;
    note: string;
    confirmOrigin?: boolean;
  },
): number {
  if (!Number.isFinite(input.costUsd) || input.costUsd < 0)
    throw new Error("Confirmed cost must be a nonnegative finite USD amount");
  for (const value of [
    input.claimToken,
    input.requestId,
    input.playName,
    input.callType,
    input.note,
  ]) {
    if (typeof value !== "string" || !value.trim())
      throw new Error(
        "Claim token, request ID, play, call type and reconciliation note are required",
      );
  }
  const hold = listPaymentHolds().find(
    (row) => row.key === key && row.claim_token === input.claimToken,
  );
  if (!hold) throw new Error("Payment hold changed; inspect it again before recording a receipt");
  const ledger = getLedger();
  if (hold.ledger_identity != null && hold.ledger_identity !== ledger.ledgerIdentity())
    throw new Error("Select the originating workspace ledger before recording its receipt");
  if (hold.ledger_identity == null && !input.confirmOrigin)
    throw new Error(
      "Legacy hold has no ledger identity; confirm the originating ledger with --confirm-origin",
    );
  if (hold.request_id && hold.request_id !== input.requestId)
    throw new Error("Request ID does not match the inspected payment hold");
  return ledger.recordReconciledPayment({ ...input, holdRequestId: hold.request_id });
}
