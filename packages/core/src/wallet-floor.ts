import { loadConfig } from "./config.ts";
import { logEvent } from "./events.ts";
import { getBalance } from "./oneshot.ts";

/** How long one balance read answers for: finders start minutes apart. */
const FLOOR_CACHE_MS = 5 * 60_000;
let last: { usd: number; at: number } | null = null;

/**
 * Why a finder must not start: the wallet is under `finderWalletFloorUsd`, so
 * what is left is kept for sends and replies. Null when it may run: no floor
 * set, enough balance, or a balance that could not be read (an RPC failure is
 * not evidence of an empty wallet, and the payment itself still refuses one).
 */
export async function finderWalletFloorReason(now = Date.now()): Promise<string | null> {
  const floor = loadConfig().finderWalletFloorUsd;
  if (floor == null) return null;
  if (!last || now - last.at >= FLOOR_CACHE_MS) {
    try {
      const usd = Number((await getBalance()).balance);
      if (!Number.isFinite(usd)) return null;
      last = { usd, at: now };
    } catch (err) {
      logEvent(
        "error.swallowed",
        { kind: "wallet-floor", message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
      return null;
    }
  }
  if (last.usd >= floor) return null;
  return `wallet at $${last.usd.toFixed(2)}, under the $${floor.toFixed(2)} finder floor: fund it, or change it with 'oneshot-gtm config finder-wallet-floor'`;
}

/** Test-only: forget the last balance read. */
export function _resetWalletFloor(): void {
  last = null;
}
