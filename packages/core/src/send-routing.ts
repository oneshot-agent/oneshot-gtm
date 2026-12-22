import { MISSING_CREDENTIALS_PREFIX } from "@oneshot-gtm/shared-types";
import { isSettlementAmbiguous } from "./payment-holds.ts";
import { loadConfig } from "./config.ts";
import { logEvent } from "./events.ts";
import { LEGACY_GMAIL_ID, LEGACY_ONESHOT_ID, resolveIdentities } from "./identities.ts";
import { getLedger } from "./ledger.ts";
import { TRANSIENT_TOOL_CODES, VERDICT_CODES } from "./platform-health.ts";
import { sqliteToIso, toSqliteUtc } from "./time.ts";
import type { EmailIdentity } from "./types.ts";

/** Why capacity keeps a cold email waiting: its mailbox is paused, today's cap is used, or what is left is kept for due follow-ups. */
export type SenderHoldKind = "paused" | "cap" | "follow-ups";

export interface SenderHold {
  kind: SenderHoldKind;
  /** The pinned identity this recipient waits for; null when no sender in the pool can take them. */
  identityId: string | null;
  reason: string;
}

/**
 * Thrown by sendEmail (pre-flight, before any network or LLM spend) when
 * no sender has capacity, a pinned sender is paused or at its cap, or a
 * pinned sender needs credentials. Cadence steps stay due and queue rows
 * stay approved so they can be retried.
 */
export class SendDeferredError extends Error {
  /** Set when capacity is the reason (not credentials, not another channel's limit). */
  readonly senderHold?: SenderHold;
  constructor(message: string, senderHold?: SenderHold) {
    super(message);
    if (senderHold) this.senderHold = senderHold;
    // Explicit name so isSendDeferred works across module instances /
    // serialization boundaries where instanceof would lie.
    this.name = "SendDeferredError";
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

/** The capacity hold behind a deferral, or null. Name-based like `isSendDeferred`. */
export function senderHoldOf(err: unknown): SenderHold | null {
  if (!(err instanceof Error) || err.name !== "SendDeferredError") return null;
  return (err as SendDeferredError).senderHold ?? null;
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
 * `maxPerDay` 0 pauses a mailbox: no cold email leaves it, intro or follow-up,
 * until the cap is raised. Per identity, even when others on its domain can
 * send. Replies to people who wrote back (`replyEmail`) still go.
 */
export function isSenderPaused(identity: EmailIdentity): boolean {
  return identity.maxPerDay != null && identity.maxPerDay <= 0;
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

export function missingCredentialsMessage(address: string): string {
  return `${MISSING_CREDENTIALS_PREFIX}${address}. Connect this mailbox in Replies to resume sending.`;
}

function credentialIssue(identity: EmailIdentity): string | null {
  if (identity.provider !== "smartlead" || identity.sendVia !== "smtp") return null;
  const health = getLedger().mailboxes.health(identity);
  return health?.status === "credentials_missing" || health?.credentialsUnresolved
    ? missingCredentialsMessage(identity.address ?? identity.id)
    : null;
}

export function senderCredentialIssue(to: string | null, requiredThreadId?: string): string | null {
  const assigned = to ? getLedger().getSenderAssignment(to) : null;
  const senderId = assigned ?? requiredThreadId;
  if (!senderId) return null;
  const sender = resolveIdentities(loadConfig()).find((identity) => identity.id === senderId);
  return sender ? credentialIssue(sender) : null;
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
    const available = group.filter((identity) => !credentialIssue(identity));
    const uncapped = available.some((i) => i.maxPerDay == null && i.warmup == null);
    if (uncapped && !opts.countUncapped) {
      byGroup.set(key, { cap: Infinity, sent: 0, remaining: Infinity });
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
    const cap = uncapped
      ? Infinity
      : Math.max(0, ...available.map((i) => warmupCap(i, firstSendAt, now)));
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

export function remainingToday(identity: EmailIdentity, now = new Date()): number {
  const identities = resolveIdentities(loadConfig());
  const pool = computeCapacities(identities, now);
  if (pool.groupOf.has(identity.id)) return capacityFor(pool, identity).remaining;
  // Identity not in the active pool: evaluate it as its own group.
  return capacityFor(computeCapacities([identity], now), identity).remaining;
}

/**
 * Sends to leave free for due follow-ups, by the identity each is pinned to.
 * An intro passes it so it can't take the last slots a follow-up needs: a
 * follow-up can only use its own mailbox, an intro can use any or go tomorrow.
 */
export type FollowUpRoom = ReadonlyMap<string, number>;

/** `room` summed per cap-group, since the members share one budget. */
function roomByGroup(pool: PoolCapacity, room: FollowUpRoom | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const [identityId, n] of room ?? []) {
    const key = pool.groupOf.get(identityId);
    if (key) out.set(key, (out.get(key) ?? 0) + n);
  }
  return out;
}

/**
 * True when at least one cap-group can still send today: lets the cadence
 * engine skip LLM drafting on fully capped days. With `followUpRoom`, whether
 * a new intro can: what is kept for due follow-ups does not count.
 */
export function hasAnySendCapacity(now = new Date(), followUpRoom?: FollowUpRoom): boolean {
  const pool = computeCapacities(resolveIdentities(loadConfig()), now);
  const room = roomByGroup(pool, followUpRoom);
  for (const [key, g] of pool.byGroup) if (g.remaining - (room.get(key) ?? 0) > 0) return true;
  return false;
}

/** Why `identity` can't take a cold email to someone pinned to it now, or null when it can. */
function holdFor(
  identity: EmailIdentity,
  pool: PoolCapacity,
  room: Map<string, number>,
): SenderHold | null {
  const who = identity.address ?? identity.id;
  if (isSenderPaused(identity)) {
    return {
      kind: "paused",
      identityId: identity.id,
      reason: `${who} is paused (daily cap 0): sends from it wait until the cap is raised`,
    };
  }
  const { remaining } = capacityFor(pool, identity);
  if (remaining <= 0) {
    return {
      kind: "cap",
      identityId: identity.id,
      reason: `${who} has reached its daily cap: it sends again tomorrow`,
    };
  }
  if (remaining - (room.get(capGroupKey(identity)) ?? 0) <= 0) {
    return {
      kind: "follow-ups",
      identityId: identity.id,
      reason: `today's remaining sends from ${who} are kept for follow-ups that are due`,
    };
  }
  return null;
}

/** The identity of a thread started before rotation; null when no legacy-provider identity is left. */
function legacySender(
  cfg: ReturnType<typeof loadConfig>,
  identities: EmailIdentity[],
): EmailIdentity | null {
  const gmail = cfg.emailProvider === "gmail";
  const legacyId = gmail ? LEGACY_GMAIL_ID : LEGACY_ONESHOT_ID;
  return (
    identities.find((i) => i.id === legacyId) ??
    identities.find((i) => i.provider === (gmail ? "gmail" : "oneshot")) ??
    null
  );
}

/**
 * Finds the sender an address is tied to: its assignment, or the legacy
 * identity of a pre-rotation thread. Null for someone with no sender yet and
 * for a pin no longer configured. Reads the pool once; writes nothing.
 */
export function pinnedSenderFinder(): (to: string) => EmailIdentity | null {
  const cfg = loadConfig();
  const identities = resolveIdentities(cfg);
  const byId = new Map(identities.map((i) => [i.id, i]));
  const ledger = getLedger();
  return (to) => {
    const assigned = ledger.getSenderAssignment(to);
    if (assigned) return byId.get(assigned) ?? null;
    return ledger.hasPriorEmailSend(to) ? legacySender(cfg, identities) : null;
  };
}

/**
 * Reads the hold on each address's pinned sender (`pinnedSenderFinder`)
 * against one capacity snapshot, so a page of rows reads the pool once. Null
 * with no sender to hold it. Advisory: the send checks again under the
 * capacity lock.
 */
export function senderHoldChecker(
  now = new Date(),
  followUpRoom?: FollowUpRoom,
): (to: string | null | undefined) => SenderHold | null {
  const pool = computeCapacities(resolveIdentities(loadConfig()), now);
  const room = roomByGroup(pool, followUpRoom);
  const senderOf = pinnedSenderFinder();
  return (to) => {
    const sender = to ? senderOf(to) : null;
    // Missing credentials have their own message and their own fix.
    if (!sender || (!isSenderPaused(sender) && credentialIssue(sender))) return null;
    return holdFor(sender, pool, room);
  };
}

/** `senderHoldChecker` for one address: check it before paying for a draft. */
export function pinnedSenderHold(
  to: string | null | undefined,
  now = new Date(),
  followUpRoom?: FollowUpRoom,
): SenderHold | null {
  return to ? senderHoldChecker(now, followUpRoom)(to) : null;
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
    out.set(identity.id, {
      capToday: g.cap,
      domainSentToday: g.sent,
      identitySentToday: pool.identitySent.get(identity.id) ?? 0,
      remaining: g.remaining,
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
  const pool = computeCapacities(resolveIdentities(loadConfig()), now, { countUncapped: true });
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
 * Which identity sends to this address. Resolution order:
 *  1. Existing pin → that identity (error if removed from the pool. Never
 *     silently re-route a live thread). Paused or at its cap, the send waits
 *     for it: SendDeferredError, never another sender.
 *  2. Emailed pre-rotation → lazy-pin to the legacy identity, then as above.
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
 * A pinned sender (the follow-up path) takes its slot the same way.
 * `reservationId` is null when nothing was reserved (uncapped group, replay).
 * The caller consumes it by passing it to the receipt write and frees
 * it with `releaseSendReservation` on a failed or deferred send.
 */
export function resolveSenderSlot(
  to: string,
  now = new Date(),
  resolvedSmtp?: ReadonlySet<string>,
  opts: {
    /** An intro's: read under the lock, and left free for due follow-ups. */
    followUpRoom?: () => FollowUpRoom;
    /** The transport already took this email; recording it sends nothing, so it needs no slot. */
    replay?: boolean;
  } = {},
): { identity: EmailIdentity; reservationId: number | null } {
  const cfg = loadConfig();
  const identities = resolveIdentities(cfg);
  const ledger = getLedger();
  const byId = new Map(identities.map((i) => [i.id, i]));
  const pinned = (identity: EmailIdentity) => {
    const issue = credentialIssue(identity);
    if (issue) throw new SendDeferredError(issue);
    if (opts.replay) return { identity, reservationId: null };
    return ledger.withSendCapacityLock(() => {
      const pool = computeCapacities(identities, now);
      const hold = holdFor(identity, pool, roomByGroup(pool, opts.followUpRoom?.()));
      if (hold) throw new SendDeferredError(hold.reason, hold);
      const capped = capacityFor(pool, identity).remaining !== Infinity;
      return {
        identity,
        reservationId: capped
          ? ledger.reserveSendSlot(capGroupKey(identity), identity.id, now)
          : null,
      };
    });
  };

  // Pinned senders (sender_assignments: the follow-up / same-thread path)
  // skip the picker BY DESIGN: a live thread must keep its From address. They
  // don't skip the cap: `pinned` takes a slot from that mailbox's own budget,
  // and with none left (or the mailbox paused) the send waits for it.
  const assigned = ledger.getSenderAssignment(to);
  if (assigned) {
    const identity = byId.get(assigned);
    if (!identity) {
      throw new Error(
        `prospect ${to} is pinned to sender identity '${assigned}' which is no longer configured — restore it in emailIdentities or reassign explicitly`,
      );
    }
    return pinned(identity);
  }

  if (ledger.hasPriorEmailSend(to)) {
    const legacy = legacySender(cfg, identities);
    if (legacy) {
      const winner = ledger.assignSender(to, legacy.id);
      return pinned(byId.get(winner) ?? legacy);
    }
    // No identity of the legacy provider left in the pool: fall through to
    // the capacity picker rather than stranding the prospect forever. This
    // DOES switch the thread's From address (the founder removed the
    // original sender), so surface it loudly.
    logEvent("send.legacy_identity_missing", { email_domain: to.split("@")[1] ?? "" }, "warn");
  }

  return ledger.withSendCapacityLock(() => {
    const pool = computeCapacities(identities, now);
    const room = roomByGroup(pool, opts.followUpRoom?.());
    let keptForFollowUps = false;
    let best: { identity: EmailIdentity; remaining: number; sent: number } | null = null;
    let overflow: EmailIdentity | null = null;
    for (const identity of identities) {
      if (
        identity.provider === "smartlead" &&
        identity.sendVia === "smtp" &&
        !resolvedSmtp?.has(identity.id) &&
        ledger.mailboxes.health(identity)?.status === "syncing"
      )
        continue;
      if (isSenderPaused(identity)) continue;
      const { remaining: left, sent } = capacityFor(pool, identity);
      if (left <= 0) continue;
      if (left === Infinity) {
        overflow ??= identity;
        continue;
      }
      const remaining = left - (room.get(capGroupKey(identity)) ?? 0);
      if (remaining <= 0) {
        keptForFollowUps = true;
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
      const reason = keptForFollowUps
        ? "today's remaining sends are kept for follow-ups that are due"
        : "no sender has capacity — check daily caps and mailbox credentials";
      throw new SendDeferredError(reason, {
        kind: keptForFollowUps ? "follow-ups" : "cap",
        identityId: null,
        reason,
      });
    }
    const winner = ledger.assignSender(to, picked.id);
    if (winner !== picked.id) return pinned(byId.get(winner) ?? picked);
    // Uncapped groups have no budget to hold.
    const reservationId = best ? ledger.reserveSendSlot(capGroupKey(picked), picked.id, now) : null;
    return { identity: picked, reservationId };
  });
}

/** Free a send reservation (no-op for null / already consumed). */
export function releaseSendReservation(reservationId: number | null | undefined): void {
  if (reservationId != null) getLedger().releaseSendReservation(reservationId);
}
