import { isSettlementAmbiguous } from "./payment-holds.ts";
import { loadConfig } from "./config.ts";
import { logEvent } from "./events.ts";
import { LEGACY_GMAIL_ID, LEGACY_ONESHOT_ID, resolveIdentities } from "./identities.ts";
import { getLedger } from "./ledger.ts";
import { isMailboxCredentialsMissingFor } from "./mailbox.ts";
import { TRANSIENT_TOOL_CODES, VERDICT_CODES } from "./platform-health.ts";
import { sqliteToIso, toSqliteUtc } from "./time.ts";
import type { EmailIdentity } from "./types.ts";

export type SendDeferredReason = "daily_cap" | "credentials_missing";

/**
 * Thrown by sendEmail / resolveSenderSlot (pre-flight, before any network or
 * LLM spend) when capacity is exhausted or a sender is missing direct mailbox
 * credentials. Callers leave work queued with drafts intact.
 */
export class SendDeferredError extends Error {
  readonly reason: SendDeferredReason;
  readonly identityId?: string;
  constructor(message: string, opts: { reason?: SendDeferredReason; identityId?: string } = {}) {
    super(message);
    // Explicit name so isSendDeferred works across module instances /
    // serialization boundaries where instanceof would lie.
    this.name = "SendDeferredError";
    this.reason = opts.reason ?? "daily_cap";
    if (opts.identityId !== undefined) this.identityId = opts.identityId;
  }
}

export function isSendDeferred(err: unknown): boolean {
  // An unknown send outcome (UncertainSendError, oneshot.ts) defers too: the
  // work stays queued with its draft intact until the confirm sweep settles
  // the key. The next attempt then replays the send or retries it (SMTP reuses
  // the Message-ID; Gmail assigns a new one). Name-based for the same cross-module reason.
  return (
    err instanceof Error && (err.name === "SendDeferredError" || err.name === "UncertainSendError")
  );
}

/** True when a send was deferred specifically because direct mailbox credentials are missing. */
export function isCredentialsMissingDeferred(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "SendDeferredError" &&
    (err as { reason?: unknown }).reason === "credentials_missing"
  );
}

/**
 * Thrown by sendEmail (pre-flight) when the recipient has previously HARD
 * bounced. Permanent: callers must not re-queue, no retry can succeed.
 * Name-based for the same cross-module reason.
 */
export class SuppressedRecipientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SuppressedRecipientError";
  }
}

export function isSuppressedRecipient(err: unknown): boolean {
  return err instanceof Error && err.name === "SuppressedRecipientError";
}

/**
 * Thrown by sendEmail (pre-flight) when ANOTHER workspace emailed this
 * recipient within the hold window. Unlike a hard-bounce this is a judgement
 * call, so it is overridable: the manual queue send passes
 * `allowContactedElsewhere`, auto paths (drain, cadence) do not.
 */
export class RecentlyContactedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecentlyContactedError";
  }
}

export function isRecentlyContacted(err: unknown): boolean {
  return err instanceof Error && err.name === "RecentlyContactedError";
}

const MAX_RETRY_AFTER_S = 120;

/**
 * `retry_after` seconds from a OneShot 429 (`rate_limit_exceeded`, limited
 * per wallet), capped at two minutes; null when the error is not a rate limit.
 */
export function rateLimitRetryAfterS(err: unknown): number | null {
  const e = err as { statusCode?: unknown; responseBody?: unknown; message?: unknown };
  const status = typeof e?.statusCode === "number" ? e.statusCode : null;
  const body = typeof e?.responseBody === "string" ? e.responseBody : "";
  const message = typeof e?.message === "string" ? e.message : "";
  // An explicit status decides: a 403 whose message mentions a rate limit is
  // still a 403. Body and message are read only when no status came back.
  const limited =
    status !== null
      ? status === 429
      : /rate_limit_exceeded/.test(body) || /\b429\b|rate limit/i.test(message);
  if (!limited) return null;
  try {
    const parsed = JSON.parse(body) as { retry_after?: unknown };
    if (typeof parsed.retry_after === "number" && parsed.retry_after > 0) {
      return Math.min(parsed.retry_after, MAX_RETRY_AFTER_S);
    }
  } catch {
    // no body: fall back to the limiter's window
  }
  return 60;
}

/**
 * True when an error is a TRANSIENT platform/transport failure rather than a
 * genuine negative ("not found", "undeliverable" → false). Callers must NOT
 * treat transient failures as durable verdicts. Do not drop or negative-cache;
 * defer/retry. Message-based so it works across the SDK's thrown errors, the
 * `withDeadline` rejection, and serialized boundaries.
 */
export function isTransientToolError(err: unknown): boolean {
  if (isSettlementAmbiguous(err)) return false;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (TRANSIENT_TOOL_CODES.has(code)) return true;
    if (VERDICT_CODES.has(code)) return false;
  }
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes("temporarily unavailable") ||
    msg.includes("tool execution failed") || // OneShot worker crash (generic)
    msg.includes("tool request failed") || // SDK: the tool's HTTP request itself failed (generic, not a verdict)
    msg.includes("timed out") || // job/operation timeout
    msg.includes("timeout") ||
    msg.includes("deadline exceeded") || // withDeadline rejection
    msg.includes("operation timed out") ||
    msg.includes("fetch failed") || // undici/network
    msg.includes("could not fetch") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    // Bare "network" over-matches genuine negatives (e.g. "professional
    // network"). The econn*/fetch-failed/socket checks already cover real
    // network faults; match only explicit network errors.
    /network (error|unreachable|timeout)/.test(msg) ||
    msg.includes("rate limit") || // rate-limited → back off + retry, not a verdict
    /\b(5[0-9]{2}|429)\b/.test(msg) || // any 5xx / rate-limit HTTP statuses (520 from an edge, too)
    // The wallet, not the person: an empty or unfunded wallet refuses every
    // paid call at the payment rail. A top-up fixes it; a 3-day negative
    // cache on the person would not.
    msg.includes("payment rejected") ||
    msg.includes("insufficient credits") ||
    msg.includes("insufficient funds") ||
    msg.includes("insufficient_funds") ||
    msg.includes("credit balance does not cover") ||
    msg.includes("execution reverted") ||
    // Not called at all: OneShot was paused after repeated failures (platform-health.ts).
    msg.includes("oneshot unavailable:")
  );
}

/**
 * Start of the founder's current LOCAL calendar day, rendered in the SQLite
 * UTC format the receipts column actually stores. Caps are "per day" in the
 * founder's mental model, so the boundary is local midnight, not UTC.
 */
export function todayStartSqliteUtc(now = new Date()): string {
  const localMidnight = new Date(now);
  localMidnight.setHours(0, 0, 0, 0);
  return toSqliteUtc(localMidnight);
}

/** `days` ago in the SQLite UTC format receipts.created_at stores: trailing-window queries (doctor's bounce rate). */
export function daysAgoSqliteUtc(days: number, now = new Date()): string {
  return toSqliteUtc(new Date(now.getTime() - days * 24 * 3600 * 1000));
}

const MS_PER_WEEK = 7 * 24 * 3600 * 1000;
const DEFAULT_WARMUP_MAX = 50;

/**
 * Today's send ceiling for an identity. Uncapped (Infinity) only when both
 * maxPerDay and warmup are null. With a warmup ramp, capacity grows from
 * startPerDay by incrementPerWeek for each full week since the identity's
 * first recorded send, clamped to maxPerDay.
 */
export function warmupCap(
  identity: EmailIdentity,
  firstSendAtSqliteUtc: string | null,
  now = new Date(),
): number {
  if (identity.maxPerDay == null && identity.warmup == null) return Infinity;
  const max = identity.maxPerDay ?? DEFAULT_WARMUP_MAX;
  if (!identity.warmup) return max;
  if (!firstSendAtSqliteUtc) return Math.min(identity.warmup.startPerDay, max);
  const firstMs = new Date(sqliteToIso(firstSendAtSqliteUtc)).getTime();
  const weeks = Number.isFinite(firstMs)
    ? Math.max(0, Math.floor((now.getTime() - firstMs) / MS_PER_WEEK))
    : 0;
  return Math.min(identity.warmup.startPerDay + weeks * identity.warmup.incrementPerWeek, max);
}

/**
 * The unit that shares one daily ceiling + warm-up ramp. OneShot reputation is
 * PER-DOMAIN, so oneshot identities with the same sendingDomain share a budget.
 * Gmail and Smartlead warm per-account, so each of those is its own group
 * keyed by id.
 */
export function capGroupKey(identity: EmailIdentity): string {
  if (identity.provider === "oneshot") {
    return `domain:${(identity.sendingDomain ?? "__sdk_default__").trim().toLowerCase()}`;
  }
  return `id:${identity.id}`;
}

interface GroupCapacity {
  cap: number;
  sent: number;
  remaining: number;
}

interface PoolCapacity {
  byGroup: Map<string, GroupCapacity>;
  /** identity.id → its cap-group key. */
  groupOf: Map<string, string>;
  /** identity.id → its OWN sends today (0 for uncapped groups unless countUncapped). */
  identitySent: Map<string, number>;
}

/**
 * Today's capacity per cap-group: ceiling = MAX member warm-up cap, anchor =
 * EARLIEST member first-send, used = SUM of member sends. An uncapped member
 * short-circuits the group to Infinity with NO ledger read on the routing
 * path; display callers pass `countUncapped` for real counts anyway.
 */
function computeCapacities(
  identities: EmailIdentity[],
  now = new Date(),
  opts: { countUncapped?: boolean } = {},
): PoolCapacity {
  const members = new Map<string, EmailIdentity[]>();
  const groupOf = new Map<string, string>();
  for (const identity of identities) {
    const key = capGroupKey(identity);
    groupOf.set(identity.id, key);
    let arr = members.get(key);
    if (!arr) {
      arr = [];
      members.set(key, arr);
    }
    arr.push(identity);
  }

  const byGroup = new Map<string, GroupCapacity>();
  const identitySent = new Map<string, number>();
  const todayStart = todayStartSqliteUtc(now);
  const reserved = getLedger().liveSendReservations(now);
  for (const [key, group] of members) {
    const eligible = routableIdentities(group);
    const uncapped = eligible.some((i) => i.maxPerDay == null && i.warmup == null);
    if (uncapped && !opts.countUncapped) {
      byGroup.set(key, { cap: Infinity, sent: 0, remaining: Infinity });
      for (const i of group) identitySent.set(i.id, 0);
      continue;
    }
    if (eligible.length === 0 && !opts.countUncapped) {
      byGroup.set(key, { cap: 0, sent: 0, remaining: 0 });
      for (const i of group) identitySent.set(i.id, 0);
      continue;
    }
    const ledger = getLedger();
    let firstSendAt: string | null = null;
    // Used = confirmed receipts + live reservations (picked, receipt not yet
    // written). A confirmed send drops its reservation in the receipt's own
    // transaction, so one send is never counted twice (#794).
    let sent = reserved.byGroup.get(key) ?? 0;
    for (const i of group) {
      // SQLite "YYYY-MM-DD HH:MM:SS" UTC strings sort lexicographically.
      const first = ledger.firstEmailSendAt(i.id);
      if (first && (firstSendAt == null || first < firstSendAt)) firstSendAt = first;
      const confirmed = ledger.countEmailSendsSince(i.id, todayStart);
      identitySent.set(i.id, confirmed + (reserved.byIdentity.get(i.id) ?? 0));
      sent += confirmed;
    }
    const cap =
      eligible.length === 0
        ? 0
        : uncapped
          ? Infinity
          : Math.max(...eligible.map((i) => warmupCap(i, firstSendAt, now)));
    byGroup.set(key, {
      cap,
      sent,
      remaining: cap === Infinity ? Infinity : Math.max(0, cap - sent),
    });
  }
  return { byGroup, groupOf, identitySent };
}

/** This identity's view of its group's capacity: shared remaining + its own sends (for tie-breaking). */
function capacityFor(
  pool: PoolCapacity,
  identity: EmailIdentity,
): { remaining: number; sent: number } {
  const key = pool.groupOf.get(identity.id) ?? capGroupKey(identity);
  return {
    remaining: pool.byGroup.get(key)?.remaining ?? 0,
    sent: pool.identitySent.get(identity.id) ?? 0,
  };
}

/** Identities eligible for rotation and daily-cap totals (excludes SMTP mailboxes missing credentials). */
function routableIdentities(identities: EmailIdentity[]): EmailIdentity[] {
  return identities.filter((i) => !isMailboxCredentialsMissingFor(i));
}

export function remainingToday(identity: EmailIdentity, now = new Date()): number {
  if (isMailboxCredentialsMissingFor(identity)) return 0;
  const identities = resolveIdentities(loadConfig());
  const pool = computeCapacities(identities, now);
  if (pool.groupOf.has(identity.id)) return capacityFor(pool, identity).remaining;
  // Identity not in the active pool: evaluate it as its own group.
  return capacityFor(computeCapacities([identity], now), identity).remaining;
}

/** True when at least one cap-group can still send today: lets the cadence engine skip LLM drafting on fully capped days. */
export function hasAnySendCapacity(now = new Date()): boolean {
  const pool = computeCapacities(resolveIdentities(loadConfig()), now);
  for (const g of pool.byGroup.values()) if (g.remaining > 0) return true;
  return false;
}

/** Per-identity capacity for display (setup / doctor / CLI): the shared domain ceiling + both the domain total and this mailbox's own sends today. */
export interface IdentityCapacityView {
  /** Domain (group) ceiling after the ramp; Infinity = uncapped. */
  capToday: number;
  /** Sends across the whole cap-group today (the shared budget used). */
  domainSentToday: number;
  /** This identity's own sends today. */
  identitySentToday: number;
  /** Group remaining today. */
  remaining: number;
}

export function identityCapacities(now = new Date()): Map<string, IdentityCapacityView> {
  const identities = resolveIdentities(loadConfig());
  const pool = computeCapacities(identities, now, { countUncapped: true });
  const out = new Map<string, IdentityCapacityView>();
  for (const identity of identities) {
    const key = pool.groupOf.get(identity.id)!;
    const g = pool.byGroup.get(key)!;
    const missing = isMailboxCredentialsMissingFor(identity);
    out.set(identity.id, {
      capToday: missing ? 0 : g.cap,
      domainSentToday: g.sent,
      identitySentToday: pool.identitySent.get(identity.id) ?? 0,
      remaining: missing ? 0 : g.remaining,
    });
  }
  return out;
}

/**
 * Whole-pool sends-today figure for the dashboard. Aggregated per cap-GROUP
 * (a shared OneShot domain's budget counts once, not per mailbox).
 * `capToday: null` when any group is uncapped: there is no honest finite
 * total; render as "X/∞".
 */
export function poolSendCapacity(now = new Date()): { sentToday: number; capToday: number | null } {
  const pool = computeCapacities(resolveIdentities(loadConfig()), now, {
    countUncapped: true,
  });
  let sent = 0;
  let cap = 0;
  let uncapped = false;
  for (const g of pool.byGroup.values()) {
    sent += g.sent;
    if (Number.isFinite(g.cap)) cap += g.cap;
    else uncapped = true;
  }
  return { sentToday: sent, capToday: uncapped ? null : cap };
}

/**
 * Non-mutating check: true when `to` is already pinned to a configured sender
 * whose direct mailbox credentials are missing. Never selects, pins, or
 * reserves a send slot.
 */
export function isPinnedSenderCredentialsMissing(to: string): boolean {
  const trimmed = to.trim();
  if (!trimmed) return false;
  const assigned = getLedger().getSenderAssignment(trimmed);
  if (!assigned) return false;
  const identity = resolveIdentities(loadConfig()).find((i) => i.id === assigned);
  return identity ? isMailboxCredentialsMissingFor(identity) : false;
}

/** Reusable per-scan snapshot so batch preflights avoid re-reading config and overrides per row. */
export interface EmailSendPreflightCache {
  snapshot?: {
    emailProvider: string | undefined;
    identities: EmailIdentity[];
    byId: Map<string, EmailIdentity>;
    missingIds: Set<string>;
  };
}

/**
 * Non-mutating preflight matching `resolveSenderSlot`: healthy existing pins
 * (and prior-send legacy identities) bypass fresh pool capacity, while
 * missing-credential pins and unpinned rows on an exhausted pool defer.
 */
export function isEmailSendDeferred(
  to: string | null | undefined,
  opts: { hasPoolCapacity?: boolean; now?: Date; cache?: EmailSendPreflightCache } = {},
): boolean {
  const trimmed = to?.trim() ?? "";
  if (trimmed) {
    const ledger = getLedger();
    let snap = opts.cache?.snapshot;
    if (!snap) {
      const cfg = loadConfig();
      const identities = resolveIdentities(cfg);
      const byId = new Map(identities.map((i) => [i.id, i]));
      const missingIds = new Set<string>();
      for (const identity of identities) {
        if (isMailboxCredentialsMissingFor(identity)) missingIds.add(identity.id);
      }
      snap = { emailProvider: cfg.emailProvider, identities, byId, missingIds };
      if (opts.cache) opts.cache.snapshot = snap;
    }
    const assigned = ledger.getSenderAssignment(trimmed);
    if (assigned) {
      return snap.byId.has(assigned) ? snap.missingIds.has(assigned) : false;
    }
    if (ledger.hasPriorEmailSend(trimmed)) {
      const legacyId = snap.emailProvider === "gmail" ? LEGACY_GMAIL_ID : LEGACY_ONESHOT_ID;
      const legacy =
        snap.byId.get(legacyId) ??
        snap.identities.find(
          (i) => i.provider === (snap.emailProvider === "gmail" ? "gmail" : "oneshot"),
        );
      if (legacy) return snap.missingIds.has(legacy.id);
    }
  }
  return !(opts.hasPoolCapacity ?? hasAnySendCapacity(opts.now));
}

function resolveAssigned(
  to: string,
  assigned: string,
  byId: Map<string, EmailIdentity>,
): { identity: EmailIdentity; reservationId: null; assignedFresh: false } {
  const identity = byId.get(assigned);
  if (!identity) {
    throw new Error(
      `prospect ${to} is pinned to sender identity '${assigned}' which is no longer configured — restore it in emailIdentities or reassign explicitly`,
    );
  }
  if (isMailboxCredentialsMissingFor(identity)) {
    throw new SendDeferredError(
      `sender identity '${identity.id}' is missing direct mailbox credentials — send deferred until credentials are connected`,
      { reason: "credentials_missing", identityId: identity.id },
    );
  }
  return { identity, reservationId: null, assignedFresh: false };
}

/**
 * The existing pin for `to`, resolved for a send. A pin whose first send is
 * still in flight is shared: this send holds it too (`assignedFresh`), so the
 * pin outlives whichever holder defers first and goes only with the last.
 */
function resolvePinned(
  to: string,
  byId: Map<string, EmailIdentity>,
): { identity: EmailIdentity; reservationId: null; assignedFresh: boolean } | null {
  const ledger = getLedger();
  const joined = ledger.joinSenderAssignment?.(to);
  const pin =
    joined !== undefined
      ? joined
      : ((id) => (id ? { identityId: id, held: false } : null))(ledger.getSenderAssignment(to));
  if (!pin) return null;
  try {
    return { ...resolveAssigned(to, pin.identityId, byId), assignedFresh: pin.held };
  } catch (err) {
    if (pin.held) {
      try {
        ledger.clearSenderAssignment(to, pin.identityId);
      } catch {
        // preserve the routing deferral/error if cleanup fails
      }
    }
    throw err;
  }
}

/**
 * Which identity sends to this address. Resolution order:
 *  1. Existing pin → that identity (error if removed from the pool;
 *     SendDeferredError if missing direct credentials. Never silently re-route
 *     a live thread).
 *  2. Emailed pre-rotation → lazy-pin to the legacy identity.
 *  3. Fresh prospect → capped groups by most remaining, tie → fewer own sends;
 *     uncapped groups are the overflow absorber ONLY (else ∞ always wins and
 *     warming accounts never get traffic). Pinned immediately for determinism.
 *  4. Nothing has capacity → SendDeferredError (callers leave work queued).
 */
export function resolveSenderIdentity(to: string, now = new Date()): EmailIdentity {
  return resolveSenderSlot(to, now).identity;
}

/**
 * `resolveSenderIdentity` plus the capacity reservation the pick took. The
 * pick reads used-today (confirmed receipts + live reservations) and records
 * its own reservation under one BEGIN IMMEDIATE, so concurrent pickers, in
 * this process or another, can't all see the same remaining cap (#794).
 * `reservationId` is null when nothing was reserved (pinned sender, uncapped
 * group). `assignedFresh` means the caller holds a pin no email has gone out
 * on: it calls `clearSenderAssignment` when its send defers before an attempt
 * and `settleSenderAssignment` on any other outcome. The caller consumes it by passing it to the receipt write and frees
 * it with `releaseSendReservation` on a failed or deferred send.
 */
export function resolveSenderSlot(
  to: string,
  now = new Date(),
): { identity: EmailIdentity; reservationId: number | null; assignedFresh: boolean } {
  const cfg = loadConfig();
  const identities = resolveIdentities(cfg);
  const ledger = getLedger();
  const byId = new Map(identities.map((i) => [i.id, i]));

  // Pinned senders (sender_assignments: the follow-up / same-thread path)
  // bypass the capacity picker BY DESIGN: a live thread must keep its From
  // address, so no cap check or reservation happens here. Missing direct
  // credentials still defer without altering thread affinity.
  const pinned = resolvePinned(to, byId);
  if (pinned) return pinned;

  if (ledger.hasPriorEmailSend(to)) {
    const legacyId = cfg.emailProvider === "gmail" ? LEGACY_GMAIL_ID : LEGACY_ONESHOT_ID;
    const legacy =
      byId.get(legacyId) ??
      identities.find((i) => i.provider === (cfg.emailProvider === "gmail" ? "gmail" : "oneshot"));
    if (legacy) {
      if (isMailboxCredentialsMissingFor(legacy)) return resolveAssigned(to, legacy.id, byId);
      const winner = ledger.assignSender(to, legacy.id);
      return resolveAssigned(to, winner, byId);
    }
    // No identity of the legacy provider left in the pool: fall through to
    // the capacity picker rather than stranding the prospect forever. This
    // DOES switch the thread's From address (the founder removed the
    // original sender), so surface it loudly.
    logEvent("send.legacy_identity_missing", { email_domain: to.split("@")[1] ?? "" }, "warn");
  }

  return ledger.withSendCapacityLock(() => {
    const raced = resolvePinned(to, byId);
    if (raced) return raced;
    const eligible = routableIdentities(identities);
    const pool = computeCapacities(identities, now);
    let best: { identity: EmailIdentity; remaining: number; sent: number } | null = null;
    let overflow: EmailIdentity | null = null;
    for (const identity of eligible) {
      const { remaining, sent } = capacityFor(pool, identity);
      if (remaining <= 0) continue;
      if (remaining === Infinity) {
        overflow ??= identity;
        continue;
      }
      if (
        !best ||
        remaining > best.remaining ||
        (remaining === best.remaining && sent < best.sent)
      ) {
        best = { identity, remaining, sent };
      }
    }
    const picked = best?.identity ?? overflow;
    if (!picked) {
      const allMissingCreds =
        eligible.length === 0 && identities.some((i) => isMailboxCredentialsMissingFor(i));
      throw new SendDeferredError(
        allMissingCreds
          ? "no sender identities with available mailbox credentials — send deferred until credentials are connected"
          : "all sender identities have reached their daily cap — send deferred until tomorrow",
        { reason: allMissingCreds ? "credentials_missing" : "daily_cap" },
      );
    }
    const winner = ledger.assignSender(to, picked.id, { firstSendHold: true });
    if (winner !== picked.id) return resolveAssigned(to, winner, byId);
    // Uncapped groups have no budget to hold; a lost first-touch race means
    // the winner's own pick already holds its slot.
    const reservationId = best ? ledger.reserveSendSlot(capGroupKey(picked), picked.id, now) : null;
    return { identity: picked, reservationId, assignedFresh: true };
  });
}

/** Free a send reservation (no-op for null / already consumed). */
export function releaseSendReservation(reservationId: number | null | undefined): void {
  if (reservationId != null) getLedger().releaseSendReservation(reservationId);
}
