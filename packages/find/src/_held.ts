import {
  isLocalPaymentRefusal,
  isPaymentExecutionUncertain,
  isSettlementAmbiguous,
  logEvent,
} from "@oneshot-gtm/core";
import type { CallContext } from "@oneshot-gtm/core";

// Lost replies this process may skip past before a run stops spending: one is
// one candidate, a run of them is a broken rail. An ambiguous settlement is
// the payment rail itself, so it stops at once.
const NEW_HOLDS_TO_SKIP = 2;
const NEW_HOLD_WINDOW_MS = 15 * 60_000;
let newHolds: number[] = [];

/** Test hook: forget the new holds counted so far. */
export function resetNewHoldCount(): void {
  newHolds = [];
}

/**
 * A call refused locally because the same input is already held (nothing
 * was sent or paid) returns true, and the caller skips just this candidate.
 * A new call whose reply was lost skips the candidate too, up to two in 15
 * minutes in this process; the third, or any ambiguous settlement, rethrows
 * and the run stops spending.
 * Measured 2026-11: one held verifyEmail failed 41 local-business runs in a row.
 */
export function skippedHeld(ctx: CallContext, call: string, err: unknown): boolean {
  if (!isSettlementAmbiguous(err)) return false;
  const key = (err as { holdKey?: string }).holdKey;
  if (isLocalPaymentRefusal(err)) {
    logEvent("finder.skipped_held", { name: ctx.playName, method: call, key }, "warn");
    return true;
  }
  if (!isPaymentExecutionUncertain(err)) throw err;
  const now = Date.now();
  newHolds = newHolds.filter((at) => now - at < NEW_HOLD_WINDOW_MS);
  newHolds.push(now);
  if (newHolds.length > NEW_HOLDS_TO_SKIP) throw err;
  logEvent(
    "finder.skipped_uncertain",
    {
      name: ctx.playName,
      method: call,
      key,
    },
    "warn",
  );
  return true;
}

// Sentinels a safe wrapper returned for a held call: the contact spine keeps
// them off the breaker, since the call never reached OneShot.
const heldSentinels = new WeakSet<object>();

/** True when a safe wrapper returned this sentinel because its call was held. */
export function wasHeld(res: object): boolean {
  return heldSentinels.has(res);
}

export function markHeld<T extends object>(isHeld: boolean, res: T): T {
  if (isHeld) heldSentinels.add(res);
  return res;
}
