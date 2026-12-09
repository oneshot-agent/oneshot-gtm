import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  activeSendCount,
  configDir,
  currentWorkspaceName,
  isDraining,
  openLedgerSession,
} from "@oneshot-gtm/core";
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
      // from the ledger this token names and the open handle this session
      // names; without both, no move is sent here.
      queueMoveReports: true,
      ...ledgerToken(),
      ...ledgerSession(),
    },
    200,
    req,
  );
}

function ledgerSession(): { ledgerSession?: string } {
  const session = openLedgerSession();
  return session ? { ledgerSession: session } : {};
}

let token: string | undefined;
/**
 * The ledger's token, or nothing when it cannot be read: liveness never
 * depends on it. Read once, straight from the file and read-only, so a
 * probe never waits on the ledger's write lock.
 */
function ledgerToken(): { ledger?: string } {
  if (token === undefined) {
    try {
      const db = new Database(join(configDir(), "ledger.sqlite"), { readonly: true });
      try {
        const row = db.query("SELECT token FROM ledger_identity WHERE id = 1").get() as {
          token: string;
        } | null;
        token = row?.token;
      } finally {
        db.close();
      }
    } catch {
      return {};
    }
  }
  return token ? { ledger: token } : {};
}
