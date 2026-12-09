import { logEvent } from "./events.ts";
import { getLedger } from "./ledger.ts";
import { getAgent } from "./oneshot.ts";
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

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** What a `GET /v1/requests/:id` answer means for the hold. */
export function decideFromRequest(job: Record<string, unknown>): HoldDecision {
  const requestId = str(job["request_id"]);
  const status = str(job["status"]) ?? "unknown";
  const settlement = str(job["settlement_status"]) ?? "unknown";
  const result = job["result"];
  const cost =
    result && typeof result === "object" ? (result as Record<string, unknown>)["cost"] : undefined;
  const at = `OneShot request ${requestId ?? "(no id)"}: ${status}, settlement ${settlement}`;
  if (status === "completed") {
    if (settlement !== "settled")
      return { action: "wait", code: "completed_unsettled", note: at, requestId };
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)
      return { action: "leave", code: "completed_cost_unknown", note: `${at}, no cost`, requestId };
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
    if (!requestId) return decideFromRequest(found);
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
  return decideFromRequest({ ...job, request_id: str(job["request_id"]) ?? requestId });
}

export interface ReconcileOutcome {
  key: string;
  claimToken: string;
  method: string;
  decision: HoldDecision;
  applied: boolean;
  error?: string;
}

const orNull = async (read: () => Promise<unknown>) => {
  try {
    const body = await read();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch (err) {
    if ((err as { statusCode?: unknown }).statusCode === 404) return null;
    throw err;
  }
};

async function agentLookups(): Promise<HoldLookups> {
  const agent = await getAgent();
  return {
    wallet: agent.address,
    request: (id) => orNull(() => agent.route("GET", "/v1/requests/{id}", { params: { id } })),
    recover: (endpoint, key) =>
      orNull(() => agent.route("GET", "/v1/submissions/recover", { query: { endpoint, key } })),
  };
}

const MIN_AGE_MS = 60 * 60_000;
// Holds still waiting go to the back of the line, so they cannot keep newer
// ones out of the batch. Per process: a restart just starts the rotation again.
const lastChecked = new Map<string, number>();

/** Whether OneShot can be asked about this hold at all. */
function lookupable(hold: PaymentHold): boolean {
  return !!hold.request_id || (!!hold.idempotency_key && !!recoverEndpoints[hold.method]);
}

/**
 * Checks the oldest open holds of this wallet and ledger, one at a time, with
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
  const open = new Set(listPaymentHolds().map((h) => h.key));
  for (const key of lastChecked.keys()) if (!open.has(key)) lastChecked.delete(key);
  const batch = due
    .filter(lookupable)
    .toSorted((a, b) => (lastChecked.get(a.key) ?? 0) - (lastChecked.get(b.key) ?? 0))
    .slice(0, opts.limit ?? 5);
  for (const hold of batch) {
    lastChecked.set(hold.key, now);
    const row: ReconcileOutcome = {
      key: hold.key,
      claimToken: hold.claim_token,
      method: hold.method,
      decision: { action: "leave", code: "lookup_failed", note: "" },
      applied: false,
    };
    try {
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
