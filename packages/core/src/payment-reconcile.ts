import { logEvent } from "./events.ts";
import { getLedger } from "./ledger.ts";
import { oneshotStatusReads } from "./oneshot.ts";
import { listPaymentHolds, resolvePaymentHold } from "./payment-holds.ts";
import { recordPaymentReceipt } from "./payment-reconciliation.ts";
import { getSharedDb, type PaymentHold } from "./shared-db.ts";
import { sqliteToIso } from "./time.ts";

/** OneShot's read-only answers about a paid call. `null`: OneShot has nothing under that id. */
export interface HoldLookups {
  wallet: string;
  request(requestId: string): Promise<Record<string, unknown> | null>;
  recover(endpoint: string, idempotencyKey: string): Promise<Record<string, unknown> | null>;
}

export type HoldAction = "record" | "release" | "wait" | "leave";
export interface HoldDecision {
  action: HoldAction;
  /** Machine-readable reason, safe for the event log. */
  code: string;
  note: string;
  requestId?: string;
  costUsd?: number;
}

/** Methods whose submission key `GET /v1/submissions/recover` accepts. */
const recoverEndpoints: Readonly<Record<string, string>> = {
  personProfile: "lookup/person-profile",
  personEmail: "lookup/person-email",
  personEmailStatus: "lookup/person-email-status",
  email: "email",
  sms: "sms",
  voice: "voice",
  browser: "browser",
};
// A durable submission is kept for good, so a key OneShot cannot find was never
// admitted. Other endpoints forget keys after a day, which proves nothing.
const durable = new Set([
  "lookup/person-profile",
  "lookup/person-email",
  "lookup/person-email-status",
]);
const settledAway = new Set(["failed", "refunded", "voided", "credited"]);
// Releasing a completed one would let the same send, call or purchase run again.
const sideEffects = new Set(["email", "voice", "sms", "browser", "build", "buyDomain", "tool"]);

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** What a `GET /v1/requests/:id` answer means for the hold. */
export function decideFromRequest(job: Record<string, unknown>, method = ""): HoldDecision {
  const requestId = str(job["request_id"]);
  const status = str(job["status"]) ?? "unknown";
  const settlement = str(job["settlement_status"]) ?? "unknown";
  const result = job["result"];
  const r = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  // A browser task's final charge is `billed_cost`, as browserTaskCost reads it.
  const cost =
    method === "browser" ? (r["billed_cost"] ?? r["cost"] ?? r["total_cost_usd"]) : r["cost"];
  const at = `OneShot request ${requestId ?? "(no id)"}: ${status}, settlement ${settlement}`;
  if (status === "completed") {
    if (settlement !== "settled")
      return { action: "wait", code: "completed_unsettled", note: at, requestId };
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)
      return { action: "leave", code: "completed_cost_unknown", note: `${at}, no cost`, requestId };
    if (sideEffects.has(method))
      return {
        action: "leave",
        code: "completed_side_effect",
        note: `${at}, cost ${cost}: it ran, so record it and resolve it by hand rather than allow a repeat`,
        requestId,
        costUsd: cost,
      };
    if (cost === 0)
      return { action: "release", code: "completed_free", note: `${at}, cost 0`, requestId };
    return {
      action: "record",
      code: "completed_charged",
      note: `${at}, cost ${cost}`,
      requestId,
      costUsd: cost,
    };
  }
  if (status === "failed" || status === "cancelled") {
    if (settledAway.has(settlement))
      return { action: "release", code: "failed_not_charged", note: at, requestId };
    return { action: "wait", code: "failed_refund_pending", note: at, requestId };
  }
  if (["pending", "processing", "queued", "running"].includes(status))
    return { action: "wait", code: "running", note: at, requestId };
  return { action: "leave", code: "status_unknown", note: at, requestId };
}

/** Reads OneShot for one hold; changes nothing. */
export async function decideHold(hold: PaymentHold, lookups: HoldLookups): Promise<HoldDecision> {
  let requestId = hold.request_id ?? undefined;
  if (!requestId && hold.idempotency_key) {
    const endpoint = recoverEndpoints[hold.method];
    if (!endpoint)
      return {
        action: "leave",
        code: "no_recover_endpoint",
        note: `${hold.method} has no recovery lookup`,
      };
    const found = await lookups.recover(endpoint, hold.idempotency_key);
    // A caller that never returned may only be suspended between saving its
    // key and sending: a miss proves nothing until it has given up.
    if (!found && hold.call_returned !== 1)
      return {
        action: "leave",
        code: "caller_never_returned",
        note: `OneShot has no ${endpoint} submission under key ${hold.idempotency_key} yet, but the call never returned: release it by hand once that process is gone`,
      };
    if (!found)
      return durable.has(endpoint)
        ? {
            action: "release",
            code: "never_admitted",
            note: `OneShot has no ${endpoint} submission under key ${hold.idempotency_key}: never admitted, nothing charged`,
          }
        : {
            action: "leave",
            code: "key_not_found",
            note: `OneShot no longer knows key ${hold.idempotency_key}`,
          };
    requestId = str(found["request_id"]);
    if (!requestId) return decideFromRequest(found, hold.method);
  }
  if (!requestId)
    return {
      action: "leave",
      code: "no_ids",
      note: "No request ID or submission key was stored: reconcile it by hand",
    };
  const job = await lookups.request(requestId);
  if (!job)
    return {
      action: "leave",
      code: "unknown_request",
      note: `OneShot has no request ${requestId}`,
      requestId,
    };
  return decideFromRequest(
    { ...job, request_id: str(job["request_id"]) ?? requestId },
    hold.method,
  );
}

export interface ReconcileOutcome {
  key: string;
  claimToken: string;
  method: string;
  decision: HoldDecision;
  applied: boolean;
  error?: string;
}

/** A status read's answer; `null` only for OneShot's 404. */
export const readStatusReply = async (read: () => Promise<unknown>) => {
  try {
    const body = await read();
    // Only a 404 says "nothing there"; a malformed answer proves nothing.
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error("Malformed OneShot status reply");
    return body as Record<string, unknown>;
  } catch (err) {
    if ((err as { statusCode?: unknown }).statusCode === 404) return null;
    throw err;
  }
};

async function agentLookups(): Promise<HoldLookups> {
  const reads = await oneshotStatusReads();
  return {
    wallet: reads.wallet,
    request: (id) => readStatusReply(() => reads.request(id)),
    recover: (endpoint, key) => readStatusReply(() => reads.recover(endpoint, key)),
  };
}

const MIN_AGE_MS = 60 * 60_000;

/** Whether OneShot can be asked about this hold at all. */
function lookupable(hold: PaymentHold): boolean {
  return !!hold.request_id || (!!hold.idempotency_key && !!recoverEndpoints[hold.method]);
}

/**
 * Checks open holds of this wallet and ledger, least recently checked first, one at a time, with
 * read-only OneShot lookups. With `write`, a completed charge is posted to the
 * originating ledger and released; a failed or never-admitted call is
 * released. Holds younger than an hour are skipped: their call may still be
 * in flight in another process. A hold with nothing to look up is reported
 * as left and does not count against `limit`.
 */
export async function reconcilePaymentHolds(
  opts: { write?: boolean; limit?: number; lookups?: HoldLookups; now?: number } = {},
): Promise<ReconcileOutcome[]> {
  if (!opts.lookups && listPaymentHolds().length === 0) return [];
  const lookups = opts.lookups ?? (await agentLookups());
  const ledgerIdentity = getLedger().ledgerIdentity();
  const now = opts.now ?? Date.now();
  const due = listPaymentHolds().filter(
    (h) =>
      // Bridges settle per leg through getBridgeCall, not the generic job endpoint.
      h.method !== "bridgeCall" &&
      h.wallet === lookups.wallet.toLowerCase() &&
      (h.ledger_identity == null || h.ledger_identity === ledgerIdentity) &&
      now - Date.parse(sqliteToIso(h.created_at)) >= MIN_AGE_MS,
  );
  const out: ReconcileOutcome[] = due
    .filter((h) => !lookupable(h))
    .map((h) => ({
      key: h.key,
      claimToken: h.claim_token,
      method: h.method,
      decision: {
        action: "leave",
        code: "no_ids",
        note: "No request ID or recoverable submission key was stored: reconcile it by hand",
      },
      applied: false,
    }));
  if (out.length) logEvent("payment.reconcile_unreadable", { holds: out.length });
  // Least recently checked first (never checked before all), so holds that keep
  // waiting cannot crowd out the rest, across processes and CLI runs.
  const batch = due
    .filter(lookupable)
    .toSorted((a, b) => (a.checked_at ?? "").localeCompare(b.checked_at ?? ""))
    .slice(0, opts.limit ?? 5);
  for (const hold of batch) {
    const row: ReconcileOutcome = {
      key: hold.key,
      claimToken: hold.claim_token,
      method: hold.method,
      decision: { action: "leave", code: "lookup_failed", note: "" },
      applied: false,
    };
    try {
      if (opts.write) getSharedDb().markPaymentChecked(hold.key, hold.claim_token);
      row.decision = await decideHold(hold, lookups);
      if (row.decision.action === "record" && hold.ledger_identity == null)
        row.decision = {
          ...row.decision,
          action: "leave",
          code: "no_ledger",
          note: `${row.decision.note}; the hold names no ledger: post it with 'payments record --confirm-origin'`,
        };
      if (opts.write) row.applied = apply(hold, row.decision);
    } catch (err) {
      row.error = String(err instanceof Error ? err.message : err).slice(0, 200);
      row.decision = { ...row.decision, note: row.error };
    }
    logEvent(
      row.error ? "payment.reconcile_failed" : "payment.reconcile",
      {
        key: hold.key,
        method: hold.method,
        action: row.decision.action,
        code: row.decision.code,
        requestId: row.decision.requestId,
        applied: row.applied,
      },
      row.error ? "warn" : "info",
    );
    out.push(row);
  }
  return out;
}

function apply(hold: PaymentHold, decision: HoldDecision): boolean {
  // The decision holds only for the row it was made on.
  const now = listPaymentHolds().find(
    (h) => h.key === hold.key && h.claim_token === hold.claim_token,
  );
  if (
    !now ||
    now.request_id !== hold.request_id ||
    now.idempotency_key !== hold.idempotency_key ||
    now.execution_uncertain !== hold.execution_uncertain ||
    now.call_returned !== hold.call_returned
  )
    return false;
  if (decision.requestId && !hold.request_id)
    getSharedDb().notePaymentRequest(hold.key, hold.claim_token, { requestId: decision.requestId });
  const note = `Reconciled automatically: ${decision.note}`;
  if (decision.action === "record") {
    recordPaymentReceipt(hold.key, {
      claimToken: hold.claim_token,
      requestId: decision.requestId!,
      costUsd: decision.costUsd!,
      playName: hold.play_name ?? "unattributed",
      callType: hold.call_type ?? hold.method,
      note,
    });
    resolvePaymentHold(hold.key, hold.claim_token, note);
    return true;
  }
  if (decision.action === "release") {
    resolvePaymentHold(hold.key, hold.claim_token, note);
    return true;
  }
  return false;
}
