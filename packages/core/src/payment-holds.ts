import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { currentWorkspaceName, getSharedDb } from "./shared-db.ts";
import { getLedger } from "./ledger.ts";
import { logEvent } from "./events.ts";

export function isSettlementAmbiguous(err: unknown): boolean {
  const e = err as { name?: string } | null;
  return e?.name === "SettlementAmbiguousError" || e?.name === "PaymentHeldError";
}

interface HeldExecution {
  requestId?: string;
  idempotencyKey?: string;
  executionUncertain?: boolean;
  localRefusal?: boolean;
}
export class PaymentHeldError extends Error {
  readonly requestId?: string;
  readonly idempotencyKey?: string;
  readonly executionUncertain: boolean;
  readonly localPaymentRefusal: boolean;
  constructor(
    readonly holdKey: string,
    readonly settlementId?: string,
    execution: HeldExecution = {},
  ) {
    super(
      `${execution.executionUncertain ? "Paid call outcome unresolved" : "Payment unresolved"}${settlementId ? ` (${settlementId})` : ""}${execution.requestId ? ` (request ${execution.requestId})` : ""}; operation not retried. Reconcile it, then resolve hold ${holdKey} with 'oneshot-gtm payments resolve'.`,
    );
    this.name = "PaymentHeldError";
    this.requestId = execution.requestId;
    this.idempotencyKey = execution.idempotencyKey;
    this.executionUncertain = execution.executionUncertain ?? false;
    this.localPaymentRefusal = execution.localRefusal ?? false;
  }
}
export function isLocalPaymentRefusal(err: unknown): boolean {
  return (err as { localPaymentRefusal?: unknown } | null)?.localPaymentRefusal === true;
}
export function isPaymentExecutionUncertain(err: unknown): boolean {
  return (err as { executionUncertain?: unknown } | null)?.executionUncertain === true;
}
/**
 * What a failed paid call left behind. `refused`: OneShot answered before
 * running it, with any payment returned. `failed`: OneShot ran it and reports the job failed,
 * so a settled charge comes back as credit. `held`: the outcome is unknown.
 */
export type PaidCallFailure =
  | { kind: "definite" }
  | { kind: "refused"; status?: number; code: string }
  | { kind: "failed"; status?: number; code?: string; requestId: string; receiptId?: string }
  | { kind: "held"; execution: HeldExecution };

// Error codes OneShot sends only when the request took nothing: the replay
// store, the payment rail, or a same-key twin refused it before the handler.
const refusalCodes = new Set([
  "proof_store_unavailable",
  "payment_processing_unavailable",
  "request_in_flight",
]);
// OneShot's own wording, as a clause of its own: "...; no payment has been
// taken." A page that merely mentions the words ("cannot confirm that...") is not it.
const refusalText = /(?:^|[.;]\s+)(?:nothing was run or charged|no payment has been taken)[.;]/i;

function replyBody(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Reads OneShot's reply to a failed paid call; only a missing or unreadable answer holds. */
export function classifyPaidCallFailure(err: unknown, method?: string): PaidCallFailure {
  const execution = uncertainExecution(err);
  if (isSettlementAmbiguous(err)) return { kind: "held", execution: execution ?? {} };
  if (!execution) return { kind: "definite" };
  const e = err as { phase?: string; statusCode?: number; responseBody?: unknown } | null;
  // A reply while polling describes the poll, not the submitted job.
  if (e?.phase === "polling" || typeof e?.statusCode !== "number")
    return { kind: "held", execution };
  const status = e.statusCode;
  const body = replyBody(e.responseBody);
  const code = text(body?.["error_code"]) ?? text(body?.["error"]);
  const requestId = text(body?.["request_id"]);
  if (body?.["status"] === "failed" && requestId)
    return { kind: "failed", status, code, requestId, receiptId: text(body["receipt_id"]) };
  if (method === "bridgeCall") {
    // A same-key bridge may still be admitted, even if a duplicate request was refused.
    if (code === "request_in_flight") return { kind: "held", execution };
    // These are explicit quote refusals or a guaranteed non-admission. Generic
    // service_unavailable also occurs on ambiguous errors, so match the route's reply.
    if (
      !requestId &&
      !execution.requestId &&
      ((status === 501 && code === "caller_ids_unsupported") ||
        (status === 503 &&
          (code === "outbound_guard_unavailable" ||
            code === "controls_unavailable" ||
            code === "payer_proof_unavailable" ||
            code === "request_not_started" ||
            (code === "service_unavailable" &&
              body?.["message"] === "Bridged calls are not available on this deployment."))))
    )
      return { kind: "refused", status, code };
  }
  if (code && refusalCodes.has(code)) return { kind: "refused", status, code };
  if (body && !code && refusalText.test(text(body["message"]) ?? ""))
    return { kind: "refused", status, code: "refused_before_payment" };
  return {
    kind: "held",
    execution: {
      ...execution,
      idempotencyKey: execution.idempotencyKey ?? text(body?.["idempotency_key"]),
    },
  };
}

function uncertainExecution(err: unknown): HeldExecution | null {
  const e = err as {
    name?: string;
    phase?: string;
    statusCode?: number;
    jobId?: string;
    requestId?: string;
    idempotencyKey?: string;
  } | null;
  // Explicit SDK refusals and terminal job results are authoritative. Unknown
  // transport/parse errors may follow a paid submission, even without metadata
  // (voice/SMS/browser/build use a separate SDK quote-to-pay path).
  const definite = [
    "ValidationError",
    "ContentBlockedError",
    "EmergencyNumberError",
    "BudgetExceededError",
    "BudgetSyncError",
    "InsufficientCreditsError",
    "ApprovalRequiredError",
    "ActionDeniedError",
    "PaymentError",
    "JobError",
  ];
  if (definite.includes(e?.name ?? "")) return null;
  if (e?.name === "SettlementAmbiguousError") return null;
  const rejected =
    e?.phase !== "polling" &&
    [400, 401, 403, 404, 405, 410, 413, 415, 422, 429].includes(e?.statusCode ?? 0);
  if (rejected) return null;
  return {
    requestId: e?.requestId ?? e?.jobId,
    idempotencyKey: e?.idempotencyKey,
    executionUncertain: true,
  };
}

// Audit and polling controls do not make a new purchase. Object order must not either.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k, v]) =>
            ![
              "memo",
              "decisionContext",
              "signal",
              "timeout",
              "totalTimeoutMs",
              "wait",
              "fresh",
              "maxCost",
            ].includes(k) &&
            typeof v !== "function" &&
            v !== undefined,
        )
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

type ClaimGuard = (claim: () => boolean) => boolean;
const operation = new AsyncLocalStorage<{ key: string; guard?: ClaimGuard }>();
export function withPaymentOperation<T>(
  key: string,
  run: () => Promise<T>,
  guard?: ClaimGuard,
): Promise<T> {
  return operation.run({ key, guard }, run);
}
const spendReservation = new AsyncLocalStorage<
  { id: number; ledgerIdentity: string } | undefined
>();
export function withPaymentSpendReservation<T>(
  id: number | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return spendReservation.run(
    id == null ? undefined : { id, ledgerIdentity: getLedger().ledgerIdentity() },
    run,
  );
}
const lookupSpendEstimates: Readonly<Record<string, number>> = {
  personFollowers: 0.04,
  personPosts: 0.07,
};
// Carry the pre-dispatch claim to the workspace receipt even if shared-DB cleanup fails.
const receiptClaims = new WeakMap<object, string>();
export function paymentReceiptClaim(result: unknown): string | undefined {
  return result && typeof result === "object" ? receiptClaims.get(result) : undefined;
}

interface Liability {
  ledger: ReturnType<typeof getLedger>;
  workspace: string;
  ledgerIdentity: string;
  amountUsd: number;
  /** Holds of calls that returned, kept until the run that posts their receipts returns too. */
  settled: Array<() => void>;
  closed: boolean;
}
const liability = new AsyncLocalStorage<Liability>();

/**
 * Paid calls made by `run` carry `estimateUsd` on their hold from the claim,
 * before dispatch, so the daily ceiling counts it through a failure or a
 * crash. A returned call's hold goes only when `run` returns, with its receipt
 * posted; a refusal the provider confirms drops it at once. Any other end
 * leaves it counted until `resolvePaymentHold`.
 */
export async function withPaymentLiability<T>(
  estimateUsd: number,
  run: () => Promise<T>,
): Promise<T> {
  const ledger = getLedger();
  const owed: Liability = {
    ledger,
    workspace: currentWorkspaceName(),
    ledgerIdentity: ledger.ledgerIdentity(),
    amountUsd: Number.isFinite(estimateUsd) && estimateUsd > 0 ? estimateUsd : 0,
    settled: [],
    closed: false,
  };
  try {
    const out = await liability.run(owed, run);
    for (const release of owed.settled.splice(0)) release();
    return out;
  } finally {
    owed.closed = true;
  }
}

const guarded = new Set([
  "email",
  "voice",
  "bridgeCall",
  "sms",
  "browser",
  "build",
  "buyDomain",
  "personProfile",
  "personFind",
  "personEmail",
  "personEmailStatus",
  "personDossier",
  "personPosts",
  "personFollowers",
  "companyFind",
  "companyProfile",
  "research",
  "webRead",
  "webSearch",
  "businessFind",
  "businessResolve",
  "recordSolicitationsFind",
  "tool",
]);

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function auditOrigin(options: Record<string, unknown> | undefined) {
  const context = plainObject(options?.["decisionContext"]);
  return { playName: text(context?.["playName"]), callType: text(context?.["callType"]) };
}
/** Required when the claim carries an estimate; otherwise best effort (no open ledger). */
function currentLedgerIdentity(required: boolean): string | undefined {
  try {
    return getLedger().ledgerIdentity();
  } catch (err) {
    if (required) throw err;
    return undefined;
  }
}

/** Persist before dispatch. A crash leaves a hold for explicit reconciliation, never a timed retry. */
export function protectPayments<T extends object>(agent: T, wallet: string): T {
  return new Proxy(agent, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (typeof prop !== "string" || !guarded.has(prop)) return value.bind(target);
      return async (...args: unknown[]) => {
        // A replacement domain quote must not bypass an unresolved purchase.
        const op = operation.getStore();
        const input = op?.key ? { operation: op.key } : prop === "buyDomain" ? [args[0]] : args;
        const key = createHash("sha256")
          .update(JSON.stringify([wallet.toLowerCase(), prop, canonical(input)]))
          .digest("hex");
        const db = getSharedDb();
        const claimToken = randomUUID();
        const owed = liability.getStore();
        const amountUsd = owed?.amountUsd ?? lookupSpendEstimates[prop];
        const workspace = owed?.workspace ?? currentWorkspaceName();
        // Every claim names its ledger, so a reconciled charge can be posted there.
        const ledgerIdentity = owed?.ledgerIdentity ?? currentLedgerIdentity(amountUsd != null);
        const reservation = spendReservation.getStore();
        const optionsAt = prop === "tool" ? 1 : prop === "buyDomain" ? 2 : 0;
        const options = plainObject(args[optionsAt]);
        const claim = () =>
          db.claimPayment(
            key,
            wallet.toLowerCase(),
            prop,
            claimToken,
            ledgerIdentity == null
              ? undefined
              : {
                  workspace,
                  ledgerIdentity,
                  amountUsd: amountUsd ?? 0,
                  reservationId:
                    reservation?.ledgerIdentity === ledgerIdentity ? reservation?.id : undefined,
                },
            prop === "bridgeCall"
              ? { ...auditOrigin(options), idempotencyKey: text(options?.["idempotencyKey"]) }
              : auditOrigin(options),
          );
        if (!(op?.guard ? op.guard(claim) : claim())) {
          const hold = db.paymentHolds().find((h) => h.key === key);
          throw new PaymentHeldError(key, hold?.settlement_id ?? undefined, {
            requestId: hold?.request_id ?? undefined,
            idempotencyKey: hold?.idempotency_key ?? undefined,
            executionUncertain: hold?.execution_uncertain === 1,
            localRefusal: true,
          });
        }
        if (options) {
          const note = (ids: { requestId?: string; idempotencyKey?: string }) => {
            try {
              db.notePaymentRequest(key, claimToken, ids);
            } catch {
              logEvent("payment.hold_note_failed", { key, method: prop }, "warn");
            }
          };
          const created = options["onRequestCreated"];
          const accepted = options["onAccepted"];
          args[optionsAt] = {
            ...options,
            onRequestCreated: (event: { idempotencyKey: string }) => {
              note({ idempotencyKey: event.idempotencyKey });
              if (typeof created === "function") created(event);
            },
            onAccepted: (event: { request_id: string; idempotencyKey?: string }) => {
              note({ requestId: event.request_id, idempotencyKey: event.idempotencyKey });
              if (typeof accepted === "function") accepted(event);
            },
          };
        }
        let out: unknown;
        try {
          out = await value.apply(target, args);
        } catch (err) {
          const failure = classifyPaidCallFailure(err, prop);
          if (failure.kind === "held") {
            const settlementId = (err as { settlementId?: string }).settlementId;
            db.holdPayment(key, claimToken, { settlementId, ...failure.execution });
            logEvent("payment.held", { key, method: prop }, "warn");
            throw new PaymentHeldError(key, settlementId, failure.execution);
          }
          if (failure.kind === "definite") db.releasePayment(key, claimToken);
          else {
            // The reply is the evidence: keep it with the released claim.
            const note =
              failure.kind === "failed"
                ? `OneShot reported request ${failure.requestId}${failure.receiptId ? ` (receipt ${failure.receiptId})` : ""} failed (${failure.code ?? "no code"}, HTTP ${failure.status}); a settled charge comes back as credit`
                : failure.code === "request_not_started"
                  ? `OneShot confirmed the bridge did not start (${failure.code}, HTTP ${failure.status}); a settled charge comes back as credit`
                  : `OneShot refused the call before payment (${failure.code}, HTTP ${failure.status})`;
            let resolved = false;
            try {
              resolved = db.resolvePayment(key, claimToken, note);
            } catch {
              // Without the note there is no record of the handoff: keep the claim.
              try {
                db.holdPayment(key, claimToken, {
                  requestId: failure.kind === "failed" ? failure.requestId : undefined,
                  executionUncertain: true,
                });
              } catch {
                // The claim row itself still blocks a retry.
              }
              logEvent("payment.hold_cleanup_failed", { key, method: prop }, "warn");
              throw new PaymentHeldError(key, undefined, {
                requestId: failure.kind === "failed" ? failure.requestId : undefined,
                executionUncertain: true,
              });
            }
            if (resolved)
              logEvent(
                failure.kind === "failed" || failure.code === "request_not_started"
                  ? "payment.refund_pending"
                  : "payment.refused",
                failure.kind === "failed"
                  ? {
                      key,
                      method: prop,
                      status: failure.status,
                      requestId: failure.requestId,
                      receiptId: failure.receiptId,
                    }
                  : { key, method: prop, status: failure.status, code: failure.code },
                "warn",
              );
          }
          throw err;
        }
        if (amountUsd != null && out && typeof out === "object") receiptClaims.set(out, claimToken);
        // A local cleanup failure must not turn a completed paid call into a
        // provider failure or attempt a second release. Leave it held for reconciliation.
        let requestSaved = true;
        const requestId = (out as { request_id?: unknown } | null)?.request_id;
        try {
          if (amountUsd != null && typeof requestId === "string")
            db.holdPayment(key, claimToken, { requestId });
        } catch {
          requestSaved = false;
          logEvent("payment.hold_cleanup_failed", { key, method: prop }, "warn");
        }
        const release = () => {
          if (!requestSaved) return;
          try {
            if (
              owed &&
              !owed.ledger.hasSettledPaymentReceipt(
                claimToken,
                typeof requestId === "string" ? requestId : undefined,
              )
            )
              return;
            db.releasePayment(key, claimToken);
          } catch {
            logEvent("payment.hold_cleanup_failed", { key, method: prop }, "warn");
          }
        };
        if (owed && !owed.closed) owed.settled.push(release);
        else release();
        return out;
      };
    },
  });
}

export function listPaymentHolds() {
  return getSharedDb().paymentHolds();
}
export function resolvePaymentHold(key: string, claimToken: string, note: string): void {
  if (!note?.trim()) throw new Error("A reconciliation note is required");
  if (typeof claimToken !== "string") throw new Error("The inspected claim token is required");
  if (!getSharedDb().resolvePayment(key, claimToken, note.trim()))
    throw new Error("Payment hold changed; inspect it again before resolving");
  logEvent("payment.hold_resolved", { key });
}
