import { AsyncLocalStorage } from "node:async_hooks";
import {
  isLocalPaymentRefusal,
  isPaymentExecutionUncertain,
  isSettlementAmbiguous,
  logEvent,
} from "@oneshot-gtm/core";
import type { CallContext } from "@oneshot-gtm/core";
import { isCircuitOpen } from "./_breaker.ts";
import type { FinderResult } from "./_types.ts";

/** The new hold that ends a finder run: the third one, as local-business always had. */
export const MAX_NEW_HOLDS_PER_RUN = 3;

/**
 * What a paid call was buying. `candidate`: one person's or business's
 * lookup, which a hold drops alone. `search`: the run's own source (a
 * location, list or industry search), which a new hold ends the run on.
 */
export type HeldScope = "candidate" | "search";

interface HoldBudget {
  /** New holds this run, the one that stopped it included. */
  fresh: number;
  /** Candidates skipped for a held lookup, new holds and already-held inputs alike. */
  skipped: number;
  /** Why the run stopped spending, once a hold stopped it. */
  stopped: string | null;
  /** The new hold that stopped it, thrown again at every later paid call. */
  stopError: unknown;
  /**
   * Each new hold's decision, so one passing several handlers counts once.
   * Per run: concurrent runs joined on one paid lookup share its error.
   */
  decided: WeakMap<object, "skip" | "stop">;
}

const budgets = new AsyncLocalStorage<HoldBudget>();

/** Run one finder with a hold budget, reusing the caller's when there is one. */
export function withHoldBudget<T>(run: () => Promise<T>): Promise<T> {
  if (budgets.getStore()) return run();
  return budgets.run(
    { fresh: 0, skipped: 0, stopped: null, stopError: null, decided: new WeakMap() },
    run,
  );
}

/** This run's held-lookup tally, or null outside a finder run. */
export function holdBudget(): Readonly<{
  fresh: number;
  skipped: number;
  stopped: string | null;
}> | null {
  return budgets.getStore() ?? null;
}

/** After a hold stopped the run, any further paid call throws that hold again. */
export function assertHoldsAllowSpend(): void {
  const budget = budgets.getStore();
  if (budget?.stopped) throw budget.stopError;
}

function stopReason(err: unknown, scope: HeldScope, budget: HoldBudget): string | null {
  if (budget.stopped) return budget.stopped;
  if (scope === "search") return "search_unresolved";
  if (!isPaymentExecutionUncertain(err)) return "settlement_ambiguous";
  if (isCircuitOpen()) return "breaker_open";
  return budget.fresh >= MAX_NEW_HOLDS_PER_RUN ? "hold_limit" : null;
}

/**
 * Decide a held paid call: null when `err` is no hold, "skip" to drop this
 * candidate and go on, "stop" to end the run. An input already held was
 * refused locally (nothing sent or paid) and is always a skip. A new hold is
 * a skip only inside a finder run, for a candidate's own lookup, while the
 * breaker is closed, below `MAX_NEW_HOLDS_PER_RUN`; an ambiguous settlement
 * is the payment rail, not the call, and always stops. Decided once per error.
 */
export function heldDecision(
  ctx: CallContext,
  call: string,
  err: unknown,
  scope: HeldScope = "candidate",
): "skip" | "stop" | null {
  if (!isSettlementAmbiguous(err)) return null;
  const key = (err as { holdKey?: string }).holdKey;
  const budget = budgets.getStore();
  if (isLocalPaymentRefusal(err)) {
    if (budget) budget.skipped++;
    logEvent("finder.skipped_held", { name: ctx.playName, method: call, key }, "warn");
    return "skip";
  }
  // Outside a finder run a new hold always stops.
  if (!budget) return "stop";
  // A new hold is counted once per run, however many handlers it passes through.
  const known = err && typeof err === "object" ? budget.decided.get(err) : undefined;
  if (known) return known;
  let decision: "skip" | "stop" = "skip";
  budget.fresh++;
  const reason = stopReason(err, scope, budget);
  if (reason) {
    if (!budget.stopped) {
      budget.stopped = reason;
      budget.stopError = err;
    }
    logEvent(
      "finder.held_stop",
      { name: ctx.playName, method: call, key, reason, holds: budget.fresh },
      "warn",
    );
    decision = "stop";
  } else {
    budget.skipped++;
    logEvent(
      "finder.skipped_held",
      { name: ctx.playName, method: call, key, fresh: true, holds: budget.fresh },
      "warn",
    );
  }
  if (err && typeof err === "object") budget.decided.set(err, decision);
  return decision;
}

/** True to skip this candidate for a held call (see `heldDecision`); throws `err` to stop the run. */
export function skippedHeld(
  ctx: CallContext,
  call: string,
  err: unknown,
  scope: HeldScope = "candidate",
): boolean {
  const decision = heldDecision(ctx, call, err, scope);
  if (decision === "stop") throw err;
  return decision === "skip";
}

/**
 * Book this run's held lookups on its result: the skip count, and a stop a
 * finder caught on its own still stops the paid stages after it.
 */
export function stampHeld(result: FinderResult): FinderResult {
  const budget = budgets.getStore();
  if (!budget) return result;
  if (budget.skipped > 0) result.skippedHeld = budget.skipped;
  if (budget.stopped) {
    result.stopPaid = true;
    result.halted ??= heldStopMessage(budget.stopped, budget.fresh);
  }
  return result;
}

/** The `halted` text for a run a hold stopped. */
export function heldStopMessage(reason: string, holds: number): string {
  const reconcile = "reconcile with 'oneshot-gtm payments list'";
  if (reason === "settlement_ambiguous") return `a payment settlement is unresolved: ${reconcile}`;
  if (reason === "search_unresolved")
    return `a search's payment outcome is unresolved: ${reconcile}`;
  if (reason === "breaker_open")
    return `a paid call was left unresolved during a OneShot outage: ${reconcile}`;
  return `${holds} paid calls left unresolved in this run: ${reconcile}`;
}

// Sentinels a safe wrapper returned for a held call: the contact spine keeps
// them off the breaker and skips the candidate.
const heldSentinels = new WeakSet<object>();

/** True when a safe wrapper returned this sentinel because its call was held. */
export function wasHeld(res: object): boolean {
  return heldSentinels.has(res);
}

export function markHeld<T extends object>(isHeld: boolean, res: T): T {
  if (isHeld) heldSentinels.add(res);
  return res;
}
