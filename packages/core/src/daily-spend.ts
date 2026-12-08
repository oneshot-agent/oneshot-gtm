import { loadConfig } from "./config.ts";
import { getLedger } from "./ledger.ts";
import { PaymentLiabilityUnavailableError } from "./ledger-spend.ts";
import { toSqliteUtc } from "./time.ts";
import { todayStartSqliteUtc } from "./send-routing.ts";

/**
 * Install-wide daily USD spend ceiling (issue #481). Per-run caps
 * (`maxCostUsd` on a finder, `maxSpendPerRun` on x-reposters) bound one
 * automated call; this bounds total automated spend over the local calendar
 * day, including scheduled and ad-hoc finder runs and automatic drains. Manual `/queue` row actions
 * (approve, reject, mark-sent, send-draft) never consult this: a founder
 * reviewing and sending ONE email by hand is a deliberate decision the
 * ceiling should never block.
 *
 * Two numbers make up "effective" spend for the day:
 *  - `spentUsd`: already-posted receipts (`receipts.cost_usd`, the same
 *                   column every other spend rollup in this codebase reads).
 *  - `reservedUsd`: live run reservations plus attributed payment holds.
 *                    Unsettled purchases must remain counted
 *                    after a run ends, including across midnight, because
 *                    the provider may already have charged for them.
 *
 * Posted receipts reset at local midnight. An unexpired reservation still
 * covers calls that may post receipts today, even when admitted yesterday.
 * A paid call under `withPaymentLiability` counts at its estimate from its
 * claim until its receipt posts. One with no known outcome has no receipt and
 * outlives its run's reservation: it counts on every later day too, until its
 * hold is resolved. With a ceiling set, unreadable holds refuse paid work.
 */

/**
 * A held-open reservation older than this is presumed orphaned by a crashed
 * process and swept. Must stay ABOVE `find/src/registry.ts`'s
 * `MAX_RUN_AGE_MS` (4h). That's the threshold governing how long a
 * trigger's own claim (`running_started_at`) is still treated as a
 * legitimately-running, non-crashed process. `core` can't import that
 * constant directly (`find` depends on `core`, not the reverse), so this is
 * a deliberately-generous fixed value instead of a shared import; if
 * `MAX_RUN_AGE_MS` ever changes, this needs a matching bump. A shorter
 * staleness window here than the claim's own would let any concurrent
 * `tryReserveDailySpend` caller sweep (and re-grant to someone else) the
 * reservation of a run that's still legitimately in flight and whose real
 * spend hasn't posted to `receipts` yet.
 */
const SPEND_RESERVATION_STALE_MS = 5 * 3600 * 1000;

/**
 * Reservation estimate for an automated call whose own config doesn't state
 * a spend cap (e.g. `breakup-revive`, which is ledger-only and spends
 * nothing): small on purpose so a truly free finder can't starve the day's
 * budget for other finders on the tiny chance it collides with a paid one.
 */
export const DEFAULT_SPEND_RESERVATION_USD = 1;

/**
 * Worst-case per-row reservation for an automatic drain call. Drain rows are
 * already enriched (email found + verified) at enqueue time, so a drain's
 * per-row cost is just drafting (LLM) + send, but `tryReserveDailySpend`'s
 * own contract requires callers pass their worst-case bound, not a typical
 * or low-end estimate. This repo's own launch copy quotes "$0.05-$2 per
 * outbound touch" depending on what enrichment/research is stacked on, so
 * the worst case for a drafting+send touch is the top of that range, not
 * the bottom: reserving the low end would let a batch of real per-touch
 * cost above $0.05 blow through the install-wide ceiling substantially
 * before the release-on-completion true-up ever catches it.
 */
export const DEFAULT_DRAIN_ROW_RESERVATION_USD = 2;

export interface DailySpendStatus {
  /** The configured ceiling, or null when unlimited (default). */
  ceilingUsd: number | null;
  /** Sum of posted receipts since local midnight. */
  spentUsd: number;
  /** Sum of unexpired run reservations and unsettled payment holds. */
  reservedUsd: number;
  /** spentUsd + reservedUsd: what the ceiling is actually compared against. */
  effectiveUsd: number;
  /** ceilingUsd - effectiveUsd, floored at 0; null when unlimited. */
  remainingUsd: number | null;
  /** True when effectiveUsd has reached (>=) the ceiling. Always false when unlimited. */
  ceilingReached: boolean;
  /** A ceiling is set and the unresolved paid calls cannot be read: it then reads as reached. */
  unresolvedUnreadable?: true;
}

function activeReservationsSince(now: Date): string {
  return toSqliteUtc(new Date(now.getTime() - SPEND_RESERVATION_STALE_MS));
}

/** Current daily spend status. Pure read. Never mutates reservations. */
export function dailySpendStatus(now = new Date()): DailySpendStatus {
  const ceilingUsd = loadConfig().dailySpendCeilingUsd;
  const sinceIso = todayStartSqliteUtc(now);
  const ledger = getLedger();
  // Read in the order a run moves a cost along (reservation, hold, receipt):
  // one that moves mid-read is counted twice, never missed.
  let reservedUsd: number;
  let unreadable = false;
  try {
    reservedUsd = ledger.reservedSpendUsd(activeReservationsSince(now));
  } catch (error) {
    if (!(error instanceof PaymentLiabilityUnavailableError)) throw error;
    reservedUsd = error.reservedUsd;
    unreadable = ceilingUsd != null;
  }
  const spentUsd = ledger.totalSpendUsd({ sinceIso });
  const effectiveUsd = spentUsd + reservedUsd;
  const remainingUsd =
    ceilingUsd == null ? null : unreadable ? 0 : Math.max(0, ceilingUsd - effectiveUsd);
  return {
    ceilingUsd,
    spentUsd,
    reservedUsd,
    effectiveUsd,
    remainingUsd,
    ceilingReached: unreadable || (ceilingUsd != null && effectiveUsd >= ceilingUsd),
    ...(unreadable ? { unresolvedUnreadable: true as const } : {}),
  };
}

/** The named reason string surfaced on trigger cards, in `doctor`, and in drain output. */
export function spendCeilingReason(status: DailySpendStatus): string {
  // effectiveUsd (posted + reserved) is what ceilingReached and the
  // reservation refusal actually compare against the ceiling: quoting
  // spentUsd here would understate the number that triggered the halt
  // whenever another in-flight call is holding a reservation (e.g. ceiling
  // $10, posted $1, a concurrent run holding a $9.50 reservation: refusing
  // at effectiveUsd=$10.50 while reporting "$1.00/$10.00 spent" reads as
  // the ceiling being reached with $9 of headroom still open).
  if (status.unresolvedUnreadable)
    return "daily spend ceiling reached (unresolved payments could not be read)";
  return `daily spend ceiling reached ($${status.effectiveUsd.toFixed(2)}/$${(status.ceilingUsd ?? 0).toFixed(2)} spent or reserved today)`;
}

export type SpendReservationOutcome =
  | {
      granted: true;
      id: number;
      expiresAtMs: number;
      release: () => void;
      status: DailySpendStatus;
    }
  | { granted: false; reason: string; status: DailySpendStatus };

/**
 * Gate + reserve in one call: the shared entry point for every automated
 * paid path (finder trigger runs, automatic drains). Sweeps orphaned
 * reservations first so a crashed process can't hold spend hostage for the
 * rest of the day, then checks the ceiling and reserves atomically. A call
 * that would push effective spend OVER the ceiling is refused outright
 * rather than reserved-then-immediately-over. Landing exactly on it is
 * allowed (the ceiling is a cap, not a fence: see
 * `Ledger.reserveSpendIfUnderCeiling`); once effective spend has reached
 * it, `ceilingReached` halts everything after.
 *
 * Ledger.reserveSpendIfUnderCeiling uses BEGIN IMMEDIATE to serialize the
 * check and reservation across processes. Without it, the server scheduler
 * and a separate `find watch --once` process could both read the available
 * budget before either reserves it.
 *
 * `estimateUsd` is the caller's worst-case bound for this call, such as a
 * finder's maxCostUsd or a drain's per-batch estimate. It protects against
 * concurrent reservations; receipts still record the actual spend.
 */
export function tryReserveDailySpend(
  estimateUsd: number,
  now = new Date(),
): SpendReservationOutcome {
  const ledger = getLedger();
  ledger.sweepStaleSpendReservations(SPEND_RESERVATION_STALE_MS, now);
  const amountUsd = Math.max(0, estimateUsd);
  const ceilingUsd = loadConfig().dailySpendCeilingUsd;

  // With no ceiling, there is no reservation race. Reserve
  // directly so `reservedUsd` still reports accurately, same as before.
  let id: number | null = null;
  let admissionUnreadable = false;
  try {
    id =
      ceilingUsd == null
        ? ledger.reserveSpend(amountUsd)
        : ledger.reserveSpendIfUnderCeiling({
            sinceIso: todayStartSqliteUtc(now),
            reservationsSinceIso: activeReservationsSince(now),
            ceilingUsd,
            amountUsd,
          });
  } catch (error) {
    if (!(error instanceof PaymentLiabilityUnavailableError)) throw error;
    admissionUnreadable = true;
  }

  let status: DailySpendStatus;
  try {
    status = dailySpendStatus(now);
  } catch (error) {
    // The caller has no release handle until status and admission both succeed.
    if (id != null) ledger.releaseSpendReservation(id);
    throw error;
  }
  if (admissionUnreadable) {
    status = { ...status, unresolvedUnreadable: true, ceilingReached: true, remainingUsd: 0 };
  }
  if (id == null || status.unresolvedUnreadable) {
    if (id != null) ledger.releaseSpendReservation(id);
    return { granted: false, reason: spendCeilingReason(status), status };
  }
  let released = false;
  return {
    granted: true,
    id,
    expiresAtMs: Math.floor(now.getTime() / 1000) * 1000 + SPEND_RESERVATION_STALE_MS,
    status,
    release: () => {
      if (released) return; // idempotent. A finally + an explicit release must not double-delete
      released = true;
      ledger.releaseSpendReservation(id);
    },
  };
}
