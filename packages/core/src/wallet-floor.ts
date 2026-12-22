import { loadConfig } from "./config.ts";
import { logEvent } from "./events.ts";
import { oneshotStatusReads } from "./oneshot.ts";

/** How long one balance read answers for: finders start minutes apart. */
const FLOOR_CACHE_MS = 5 * 60_000;
/** The scheduler that starts finders also polls the inbox: never hold it up. */
const READ_WAIT_MS = 5_000;
let last: { usd: Promise<number | null>; at: number } | null = null;

/** The balance, or null when it can't be read in time. Never throws. */
async function readBalance(): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("balance read timed out")), READ_WAIT_MS);
    });
    // Outside the outage breaker: a failed balance read says nothing about lookups.
    const read = oneshotStatusReads().then((reads) => reads.balance());
    const usd = Number(await Promise.race([read, late]));
    return Number.isFinite(usd) ? usd : null;
  } catch (err) {
    logEvent(
      "error.swallowed",
      { kind: "wallet-floor", message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a finder must not start: the wallet is under `finderWalletFloorUsd`, so
 * what is left is kept for sends and replies. Null when it may run: no floor
 * set, enough balance, or a balance that could not be read (an RPC failure is
 * not evidence of an empty wallet, and the payment itself still refuses one).
 */
export async function finderWalletFloorReason(now = Date.now()): Promise<string | null> {
  const floor = loadConfig().finderWalletFloorUsd;
  if (floor == null) return null;
  if (!last || now - last.at >= FLOOR_CACHE_MS) last = { usd: readBalance(), at: now };
  const usd = await last.usd;
  if (usd == null || usd >= floor) return null;
  return `wallet at $${usd.toFixed(2)}, under the $${floor.toFixed(2)} finder floor: fund it, or change it with 'oneshot-gtm config finder-wallet-floor'`;
}

/** Test-only: forget the last balance read. */
export function _resetWalletFloor(): void {
  last = null;
}
