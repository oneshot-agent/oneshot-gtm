import { activeSendCount, currentWorkspaceName, getLedger, isDraining } from "@oneshot-gtm/core";
import { jsonResponse } from "../server.ts";

/**
 * Liveness + in-flight-send count. Exposes the same in-memory `activeSendCount()`
 * the shutdown drain reads, so an external restart flow can wait for sends to
 * finish before sending SIGTERM (instead of force-killing through them). The DB
 * `sending_started_at` markers can't substitute. They survive a crash and lag
 * the live counter, so they over-report.
 *
 * `workspace` names the workspace this server acts as. Another dashboard's
 * probe (api/workspace.ts) reads it to tell this server from a different one
 * answering on the same port.
 */
export function health(req: Request): Response {
  return jsonResponse(
    {
      ok: true,
      workspace: currentWorkspaceName(),
      inFlightSends: activeSendCount(),
      draining: isDraining(),
      // This build answers a move's source on how the move ended (queue.ts),
      // from the ledger this token names; without one, no move is sent here.
      queueMoveReports: true,
      ...ledgerToken(),
    },
    200,
    req,
  );
}

/** The ledger's token, or nothing when the ledger cannot be read: liveness never depends on it. */
function ledgerToken(): { ledger?: string } {
  try {
    return { ledger: getLedger().ledgerIdentity() };
  } catch {
    return {};
  }
}
