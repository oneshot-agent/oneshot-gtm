import type { EmailIdentity } from "./types.ts";
import { loadConfig } from "./config.ts";
import { gmailAccountFor, resolveIdentities } from "./identities.ts";
import { listGmailSentTo, type SentCopy } from "./gmail.ts";
import { isMailboxCredentialsMissing, mailboxConnection } from "./mailbox-config.ts";
import { mailboxClient } from "./mailbox.ts";
import type { SearchObject } from "imapflow";
import { logEvent } from "./events.ts";
import type {
  DeliveryCandidate,
  DeliveryRecord,
  DeliveryStatus,
  SendDeliveryStore,
} from "./ledger-delivery.ts";
import {
  legacyOneShotReplyMissingTarget,
  LEGACY_REPLY_UNRESOLVED,
  type OutboundSend,
  type OutboundSendStore,
  type OutboundStatus,
} from "./ledger-outbound.ts";

/**
 * Delivery check: for email sends on transports with no idempotency key
 * (Smartlead mailboxes, Gmail), count the copies the sending mailbox's Sent
 * folder actually holds. One recorded send can still reach the recipient
 * several times when the provider retries underneath us (a Smartlead
 * mailbox delivered one hand-off three times, 24-40 s apart), and nothing
 * else in the pipeline can see that. Read-only: it searches Sent, never sends.
 * OneShot sends are not checked; the platform dedupes them by idempotency key.
 */

/** A send younger than this is not checked yet: the provider queues before delivering. */
export const DELIVERY_MIN_AGE_MS = 4 * 60_000;
/** The sweep stops looking at sends older than this; the CLI can go further back. */
export const DELIVERY_MAX_AGE_MS = 48 * 60 * 60_000;
/** Copies are counted from this long before the recorded send... */
export const DELIVERY_WINDOW_BEFORE_MS = 2 * 60_000;
/** ...to this long after it. */
export const DELIVERY_WINDOW_AFTER_MS = 30 * 60_000;
/** Until the window has closed (plus a margin), only a duplicate is final. */
export const DELIVERY_FINAL_AFTER_MS = DELIVERY_WINDOW_AFTER_MS + 2 * 60_000;
/** Checks per sweep. */
export const DELIVERY_SWEEP_LIMIT = 25;

/** A mailbox read that may succeed later (network, auth hiccup): retried next sweep, not recorded. */
export class TransientDeliveryError extends Error {}
/** Missing direct credentials fail before IMAP connect, so they should not consume the read budget. */
class CredentialsMissingDeliveryError extends TransientDeliveryError {}
/** The mailbox can never be read for this send (identity removed, no credentials): recorded as skipped. */
export class PermanentDeliveryError extends Error {}
/** Provider-mode missing credentials settle as skipped without opening IMAP, so they do not consume the read budget. */
class ProviderCredentialsMissingDeliveryError extends PermanentDeliveryError {}

/** Reads the Sent copies to one recipient in a time window, for one identity. */
export type SentFolderReader = (input: {
  identity: EmailIdentity;
  recipient: string;
  afterIso: string;
  beforeIso: string;
}) => Promise<SentCopy[]>;

export interface DeliveryReaders {
  smartlead: SentFolderReader;
  gmail: SentFolderReader;
}

function normSubject(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function normMessageId(s: string | null | undefined): string {
  const t = (s ?? "").trim().toLowerCase();
  return t.startsWith("<") && t.endsWith(">") ? t.slice(1, -1) : t;
}

export interface DeliveryVerdict {
  /** null = not final yet: leave unrecorded and look again later. */
  status: DeliveryStatus | null;
  observed: number;
  messageIds: string[];
  deliveredAt: string[];
}

/**
 * Count the copies of one send among Sent messages: same subject, inside
 * [sentAt − 2 min, sentAt + 30 min], one per Message-ID. More than one is a
 * duplicate at once; one or none is final only after the window has closed.
 */
export function evaluateDelivery(
  candidate: Pick<DeliveryCandidate, "subject" | "sentAt">,
  copies: ReadonlyArray<SentCopy>,
  nowMs: number,
): DeliveryVerdict {
  const sentMs = Date.parse(candidate.sentAt);
  const from = sentMs - DELIVERY_WINDOW_BEFORE_MS;
  const to = sentMs + DELIVERY_WINDOW_AFTER_MS;
  const subject = normSubject(candidate.subject);
  const seen = new Map<string, string>();
  for (const c of copies) {
    const at = Date.parse(c.date);
    if (!Number.isFinite(at) || at < from || at > to) continue;
    if (subject && normSubject(c.subject) !== subject) continue;
    const key = c.messageId.trim().toLowerCase() || `${c.date}|${c.subject}`;
    if (!seen.has(key)) seen.set(key, new Date(at).toISOString());
  }
  const entries = [...seen.entries()].toSorted((a, b) => a[1].localeCompare(b[1]));
  const observed = entries.length;
  const final = nowMs - sentMs >= DELIVERY_FINAL_AFTER_MS;
  const status: DeliveryStatus | null =
    observed > 1 ? "duplicate" : !final ? null : observed === 1 ? "ok" : "not_found";
  return {
    status,
    observed,
    messageIds: entries.map((e) => e[0]),
    deliveredAt: entries.map((e) => e[1]),
  };
}

/**
 * Open the identity's Sent folder read-only, run one IMAP search and return
 * the matching copies that `keep` accepts. Shared by the window count and the
 * Message-ID lookup.
 */
async function searchSentFolder(
  identity: EmailIdentity,
  query: SearchObject,
  keep: (iso: string) => boolean,
  opts: { skipProviderModeMissingCredentials?: boolean } = {},
): Promise<SentCopy[]> {
  let connection;
  try {
    connection = await mailboxConnection(identity.id);
  } catch (err) {
    const msg = (err as Error)?.message ?? "";
    if (isMailboxCredentialsMissing(err)) {
      // Receipt Sent-folder checks for provider-API Smartlead identities do not
      // require direct credentials to send, so settle them as skipped; keyed SMTP
      // confirmations stay retryable even if the identity later moved to provider mode.
      if (
        opts.skipProviderModeMissingCredentials &&
        identity.provider === "smartlead" &&
        identity.sendVia !== "smtp"
      ) {
        throw new ProviderCredentialsMissingDeliveryError(
          msg || "Direct mailbox credentials are unavailable.",
        );
      }
      throw new CredentialsMissingDeliveryError(msg || "mailbox credentials missing");
    }
    if (/no longer connected|missing from this workspace|unavailable/i.test(msg)) {
      throw new PermanentDeliveryError(msg);
    }
    throw new TransientDeliveryError(msg || "mailbox lookup failed");
  }
  const client = mailboxClient(connection);
  try {
    await client.connect();
    const boxes = await client.list();
    const sent =
      boxes.find((b) => b.specialUse === "\\Sent" && !b.flags.has("\\Noselect")) ??
      boxes.find((b) => /(^|\/)sent/i.test(b.path) && !b.flags.has("\\Noselect"));
    if (!sent) throw new PermanentDeliveryError("no Sent folder in this mailbox");
    await client.mailboxOpen(sent.path, { readOnly: true });
    const uids = await client.search(query, { uid: true });
    const copies: SentCopy[] = [];
    if (uids && uids.length > 0) {
      for await (const m of client.fetch(
        uids,
        { envelope: true, internalDate: true },
        { uid: true },
      )) {
        const date = m.internalDate instanceof Date ? m.internalDate : m.envelope?.date;
        if (!date) continue;
        const iso = new Date(date).toISOString();
        if (!keep(iso)) continue;
        copies.push({
          messageId: m.envelope?.messageId ?? String(m.uid),
          date: iso,
          subject: m.envelope?.subject ?? "",
        });
      }
    }
    return copies;
  } catch (err) {
    if (err instanceof PermanentDeliveryError) throw err;
    throw new TransientDeliveryError((err as Error).message || "IMAP read failed");
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

/** Smartlead mailbox: IMAP Sent folder, opened read-only. */
export const imapSentReader: SentFolderReader = ({ identity, recipient, afterIso, beforeIso }) =>
  searchSentFolder(
    identity,
    { to: recipient, since: new Date(Date.parse(afterIso) - 24 * 60 * 60_000) },
    (iso) => iso >= afterIso && iso <= beforeIso,
    { skipProviderModeMissingCredentials: true },
  );

/** Gmail identity: the API's Sent search, metadata only. */
export const gmailSentReader: SentFolderReader = async ({
  identity,
  recipient,
  afterIso,
  beforeIso,
}) => {
  const account = gmailAccountFor(identity);
  if (!account) throw new PermanentDeliveryError("no Gmail authorization for this identity");
  try {
    return await listGmailSentTo({ to: recipient, afterIso, beforeIso }, account);
  } catch (err) {
    throw classifyGmailReadError(err);
  }
};

/** Gmail errors that mean the stored authorization is gone (see gmail.ts), not a passing outage. */
const GMAIL_AUTH_LOST_RE =
  /Gmail credentials missing|Gmail auth expired or revoked|Gmail auth rejected \(401\)|PERMISSION_DENIED/i;

/**
 * Lost authorization will not heal by itself before the send ages out of the
 * sweep, so it is permanent (recorded as skipped). Quota and network errors
 * are transient (retried next sweep).
 */
export function classifyGmailReadError(
  err: unknown,
): PermanentDeliveryError | TransientDeliveryError {
  const msg = (err as Error)?.message || "Gmail read failed";
  return GMAIL_AUTH_LOST_RE.test(msg)
    ? new PermanentDeliveryError(msg)
    : new TransientDeliveryError(msg);
}

export const DEFAULT_DELIVERY_READERS: DeliveryReaders = {
  smartlead: imapSentReader,
  gmail: gmailSentReader,
};

export interface DeliveryCheckResult {
  candidate: DeliveryCandidate;
  /** `pending` = not final yet; `transient` = mailbox unreadable this time. Neither is recorded. */
  outcome: DeliveryStatus | "pending" | "transient";
  observed: number | null;
  deliveredAt: string[];
  error: string | null;
}

export interface DeliveryRunSummary {
  checked: number;
  ok: number;
  duplicate: number;
  notFound: number;
  skipped: number;
  pending: number;
  transient: number;
  results: DeliveryCheckResult[];
}

/**
 * Check a batch of sends. Each mailbox read is independent: one failure never
 * stops the rest. Final verdicts are recorded (unless `dryRun`); pending and
 * transient ones are left for the next run. A mismatch logs
 * `send.delivery_mismatch` with ids only, never message content.
 */
export async function runDeliveryChecks(opts: {
  store: Pick<SendDeliveryStore, "listCandidates" | "record">;
  nowMs?: number;
  sinceIso?: string;
  untilIso?: string;
  limit?: number;
  includeChecked?: boolean;
  dryRun?: boolean;
  deadlineAt?: number;
  readers?: DeliveryReaders;
  identities?: EmailIdentity[];
}): Promise<DeliveryRunSummary> {
  const nowMs = opts.nowMs ?? Date.now();
  const readers = opts.readers ?? DEFAULT_DELIVERY_READERS;
  const identities = opts.identities ?? resolveIdentities(loadConfig());
  const readLimit = opts.limit ?? DELIVERY_SWEEP_LIMIT;
  const pageSize = Math.max(readLimit * 4, 1);
  const sinceIso = opts.sinceIso ?? new Date(nowMs - DELIVERY_MAX_AGE_MS).toISOString();
  const untilIso = opts.untilIso ?? new Date(nowMs - DELIVERY_MIN_AGE_MS).toISOString();
  /** Identities whose mailbox failed transiently in this run: one failed read each, not one per send. */
  const unreadable = new Map<string, string>();
  const seenReceiptIds = new Set<number>();
  let afterReceiptId: number | undefined;
  let reads = 0;
  let deadlineHit = false;
  const summary: DeliveryRunSummary = {
    checked: 0,
    ok: 0,
    duplicate: 0,
    notFound: 0,
    skipped: 0,
    pending: 0,
    transient: 0,
    results: [],
  };
  // Refill past unreadable mailboxes in SQL so a backlog on a blocked sender
  // cannot fill the window and starve healthy mailboxes.
  while (reads < readLimit && !deadlineHit) {
    if (opts.deadlineAt != null && Date.now() > opts.deadlineAt) break;
    const excludeIdentities = unreadable.size > 0 ? [...unreadable.keys()] : undefined;
    const candidates = opts.store.listCandidates({
      sinceIso,
      untilIso,
      limit: pageSize,
      ...(opts.includeChecked ? { includeChecked: true } : {}),
      ...(excludeIdentities ? { excludeIdentities } : {}),
      ...(afterReceiptId != null ? { afterReceiptId } : {}),
    });
    if (candidates.length === 0) break;
    let progressed = false;
    for (const candidate of candidates) {
      if (opts.deadlineAt != null && Date.now() > opts.deadlineAt) {
        deadlineHit = true;
        break;
      }
      if (seenReceiptIds.has(candidate.receiptId)) continue;
      seenReceiptIds.add(candidate.receiptId);
      progressed = true;
      afterReceiptId = candidate.receiptId;
      const knownFailure = unreadable.get(candidate.identity);
      if (knownFailure != null) {
        // Same mailbox already failed this run: leave the send for next time.
        summary.checked++;
        summary.transient++;
        summary.results.push({
          candidate,
          outcome: "transient",
          observed: null,
          deliveredAt: [],
          error: knownFailure,
        });
        continue;
      }
      if (reads >= readLimit) break;
      reads++;
      summary.checked++;
      const sentMs = Date.parse(candidate.sentAt);
      const afterIso = new Date(sentMs - DELIVERY_WINDOW_BEFORE_MS).toISOString();
      const beforeIso = new Date(sentMs + DELIVERY_WINDOW_AFTER_MS).toISOString();
      const identity = identities.find((i) => i.id === candidate.identity);
      let record: DeliveryRecord | null = null;
      let result: DeliveryCheckResult;
      try {
        if (!identity) throw new PermanentDeliveryError("sender identity no longer configured");
        const copies = await readers[candidate.transport]({
          identity,
          recipient: candidate.recipient,
          afterIso,
          beforeIso,
        });
        const v = evaluateDelivery(candidate, copies, nowMs);
        result = {
          candidate,
          outcome: v.status ?? "pending",
          observed: v.observed,
          deliveredAt: v.deliveredAt,
          error: null,
        };
        if (v.status) {
          record = {
            candidate,
            status: v.status,
            expected: 1,
            observed: v.observed,
            messageIds: v.messageIds,
            deliveredAt: v.deliveredAt,
            checkedAt: new Date(nowMs).toISOString(),
            error: null,
          };
        }
      } catch (err) {
        const message = ((err as Error).message ?? "").slice(0, 200);
        if (err instanceof PermanentDeliveryError) {
          if (err instanceof ProviderCredentialsMissingDeliveryError) reads--;
          result = {
            candidate,
            outcome: "skipped",
            observed: null,
            deliveredAt: [],
            error: message,
          };
          record = {
            candidate,
            status: "skipped",
            expected: 1,
            observed: null,
            messageIds: [],
            deliveredAt: [],
            checkedAt: new Date(nowMs).toISOString(),
            error: message,
          };
        } else {
          if (err instanceof CredentialsMissingDeliveryError) reads--;
          unreadable.set(candidate.identity, message);
          result = {
            candidate,
            outcome: "transient",
            observed: null,
            deliveredAt: [],
            error: message,
          };
        }
      }
      summary.results.push(result);
      if (result.outcome === "ok") summary.ok++;
      else if (result.outcome === "duplicate") summary.duplicate++;
      else if (result.outcome === "not_found") summary.notFound++;
      else if (result.outcome === "skipped") summary.skipped++;
      else if (result.outcome === "pending") summary.pending++;
      else summary.transient++;
      if (record && !opts.dryRun) {
        opts.store.record(record);
        if (record.status === "duplicate" || record.status === "not_found") {
          logEvent(
            "send.delivery_mismatch",
            {
              receipt_id: candidate.receiptId,
              queue_id: candidate.queueId,
              sequence_event_id: candidate.sequenceEventId,
              prospect_id: candidate.prospectId,
              transport: candidate.transport,
              identity: candidate.identity,
              status: record.status,
              expected: 1,
              observed: record.observed,
            },
            "warn",
          );
        }
      }
    }
    if (!progressed || candidates.length < pageSize) break;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Keyed sends (`outbound_sends`): confirm and reconcile against Sent.
// ---------------------------------------------------------------------------

/** A keyed send younger than this is not looked up yet. */
export const CONFIRM_MIN_AGE_MS = 3 * 60_000;
/** An uncertain send still missing from Sent after this is settled as failed (safe to retry). */
export const UNCERTAIN_SETTLE_MS = 10 * 60_000;
/** A submitted send still missing from Sent after this is flagged not_found (never resent). */
export const SUBMITTED_NOT_FOUND_MS = 30 * 60_000;
/**
 * Unknown-outcome retries a OneShot send gets (each resends the first
 * attempt's content, which the platform dedupes) before it is left for the
 * founder as not_found.
 */
export const ONESHOT_UNCERTAIN_RETRIES = 3;

/** Reads the Sent copies carrying one exact Message-ID, for one identity. */
export type MessageIdReader = (input: {
  identity: EmailIdentity;
  messageId: string;
  afterIso: string;
}) => Promise<SentCopy[]>;

export interface ConfirmReaders {
  /** Mailbox SMTP sends: exact lookup by our Message-ID. */
  smtp: MessageIdReader;
  /** Gmail API sends: the API rewrites Message-IDs, so recipient + subject + window. */
  gmail: SentFolderReader;
}

/** Smartlead mailbox: IMAP Sent folder searched by Message-ID header, read-only. */
export const imapMessageIdReader: MessageIdReader = ({ identity, messageId, afterIso }) =>
  searchSentFolder(
    identity,
    {
      header: { "message-id": messageId },
      since: new Date(Date.parse(afterIso) - 24 * 60 * 60_000),
    },
    () => true,
  );

export const DEFAULT_CONFIRM_READERS: ConfirmReaders = {
  smtp: imapMessageIdReader,
  gmail: gmailSentReader,
};

export interface ConfirmResult {
  key: string;
  transport: string;
  identity: string;
  before: OutboundStatus;
  after: OutboundStatus | "unchanged";
  observed: number | null;
  error: string | null;
}

/**
 * The confirm sweep for keyed sends. For each submitted or uncertain send at
 * least CONFIRM_MIN_AGE_MS old, look for it in the sending mailbox's Sent
 * folder (by Message-ID for SMTP sends, by recipient + subject + window for
 * Gmail API sends):
 * - found once → confirmed; found more than once → confirmed, flagged duplicate;
 * - uncertain and still missing after UNCERTAIN_SETTLE_MS → failed (the next
 *   attempt may retry: SMTP reuses the Message-ID, Gmail assigns a new one);
 * - submitted and still missing after SUBMITTED_NOT_FOUND_MS → not_found
 *   (never resent: the server accepted it).
 * Settled sends with a receipt also get a `send_delivery_checks` row, so the
 * dashboard warnings read keyed and legacy sends the same way. Read-only.
 */
/**
 * OneShot sends have no Sent folder to read. An uncertain one is settled as
 * failed once the settle window has passed, so the next attempt resends its
 * first content (the SDK's content key makes the platform replay it), up to
 * ONESHOT_UNCERTAIN_RETRIES; after that it is left as not_found.
 */
function settleOneShot(
  row: OutboundSend,
  nowMs: number,
): { status: OutboundStatus; error: string } | null {
  if (row.status !== "uncertain") return null;
  if (legacyOneShotReplyMissingTarget(row))
    return { status: "unresolved", error: LEGACY_REPLY_UNRESOLVED };
  if (nowMs - Date.parse(row.lastAttemptAt) < UNCERTAIN_SETTLE_MS) return null;
  return row.attempts < ONESHOT_UNCERTAIN_RETRIES
    ? {
        status: "failed",
        error:
          "OneShot outcome unknown; the next attempt resends the same content, which the platform dedupes",
      }
    : {
        status: "not_found",
        error: `OneShot outcome still unknown after ${row.attempts} attempts; not resent`,
      };
}

export async function runOutboundConfirmations(opts: {
  outbound: Pick<OutboundSendStore, "listUnconfirmed" | "listToRecipient" | "mark">;
  delivery: Pick<SendDeliveryStore, "candidateFor" | "record">;
  nowMs?: number;
  limit?: number;
  deadlineAt?: number;
  readers?: ConfirmReaders;
  identities?: EmailIdentity[];
  dryRun?: boolean;
}): Promise<ConfirmResult[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const readers = opts.readers ?? DEFAULT_CONFIRM_READERS;
  const identities = opts.identities ?? resolveIdentities(loadConfig());
  const limit = opts.limit ?? DELIVERY_SWEEP_LIMIT;
  const pageSize = Math.max(limit * 4, 1);
  const unreadable = new Set<string>();
  const seenKeys = new Set<string>();
  let cursor: { lastAttemptAt: string; key: string } | undefined;
  const results: ConfirmResult[] = [];
  let reads = 0;
  let deadlineHit = false;
  // Refill past unreadable mailboxes in SQL so retained missing-credential
  // rows cannot fill the oldest-first window and starve healthy mailboxes.
  while (reads < limit && !deadlineHit) {
    if (opts.deadlineAt != null && Date.now() > opts.deadlineAt) break;
    const excludeIdentities = unreadable.size > 0 ? [...unreadable] : undefined;
    const rows = opts.outbound.listUnconfirmed({
      minAgeMs: CONFIRM_MIN_AGE_MS,
      limit: pageSize,
      now,
      ...(excludeIdentities ? { excludeIdentities } : {}),
      ...(cursor ? { after: cursor } : {}),
    });
    if (rows.length === 0) break;
    let progressed = false;
    for (const row of rows) {
      if (opts.deadlineAt != null && Date.now() > opts.deadlineAt) {
        deadlineHit = true;
        break;
      }
      if (seenKeys.has(row.key)) continue;
      seenKeys.add(row.key);
      progressed = true;
      cursor = { lastAttemptAt: row.lastAttemptAt, key: row.key };
      if (row.transport === "oneshot") {
        const settled = settleOneShot(row, nowMs);
        if (!settled) continue;
        results.push({
          key: row.key,
          transport: row.transport,
          identity: row.identityId,
          before: row.status,
          after: settled.status,
          observed: null,
          error: settled.error,
        });
        if (!opts.dryRun)
          opts.outbound.mark(row.key, settled.status, { now, error: settled.error });
        continue;
      }
      if (row.transport !== "smtp" && row.transport !== "gmail") continue;
      if (unreadable.has(row.identityId)) continue;
      if (reads >= limit) break;
      reads++;
      const base = {
        key: row.key,
        transport: row.transport,
        identity: row.identityId,
        before: row.status,
      };
      const identity = identities.find((i) => i.id === row.identityId);
      const attemptMs = Date.parse(row.lastAttemptAt);
      const afterIso = new Date(
        Date.parse(row.firstAttemptAt) - DELIVERY_WINDOW_BEFORE_MS,
      ).toISOString();
      let copies: SentCopy[];
      // A reply's copies with no In-Reply-To: they cannot confirm it, and they
      // cannot prove it unsent either.
      let headerless = 0;
      // Other sends this Gmail lookup cannot tell apart from this one. A send
      // still in flight counts too: its copy may already be the one in Sent, and
      // flagging errs safe, where confirming on its copy could lose this send.
      let twins = 0;
      try {
        if (!identity) throw new PermanentDeliveryError("sender identity no longer configured");
        if (row.transport === "smtp") {
          if (!row.messageId)
            throw new PermanentDeliveryError("no Message-ID recorded for this send");
          copies = await readers.smtp({ identity, messageId: row.messageId, afterIso });
        } else {
          const beforeIso = new Date(attemptMs + DELIVERY_WINDOW_AFTER_MS).toISOString();
          const subject = normSubject(row.subject);
          const replyTarget = normMessageId(row.inReplyTo);
          // A reply counts only a copy answering the same message: two replies
          // to one person can share a subject.
          const sameSubject = (
            await readers.gmail({ identity, recipient: row.recipient, afterIso, beforeIso })
          ).filter((c) => !subject || normSubject(c.subject) === subject);
          copies = sameSubject.filter(
            (c) => !replyTarget || normMessageId(c.inReplyTo) === replyTarget,
          );
          if (replyTarget) headerless = sameSubject.filter((c) => !c.inReplyTo).length;
          twins = opts.outbound
            .listToRecipient(row.identityId, row.recipient, afterIso, beforeIso)
            .filter(
              (o) =>
                o.key !== row.key &&
                o.transport === "gmail" &&
                normSubject(o.subject) === subject &&
                normMessageId(o.inReplyTo) === replyTarget,
            ).length;
        }
      } catch (err) {
        const message = ((err as Error).message ?? "").slice(0, 200);
        if (!(err instanceof PermanentDeliveryError)) {
          if (err instanceof CredentialsMissingDeliveryError) reads--;
          // Retried next sweep; one failed read per mailbox per run.
          unreadable.add(row.identityId);
          results.push({ ...base, after: "unchanged", observed: null, error: message });
          continue;
        }
        // The mailbox can never be read for this send: settle it as not_found,
        // which never resends, and show it as skipped like the legacy sweep.
        results.push({ ...base, after: "not_found", observed: null, error: message });
        if (opts.dryRun) continue;
        opts.outbound.mark(row.key, "not_found", { now, error: message, observed: null });
        const candidate = row.receiptId != null ? opts.delivery.candidateFor(row.receiptId) : null;
        if (candidate) {
          opts.delivery.record({
            candidate,
            status: "skipped",
            expected: 1,
            observed: null,
            messageIds: [],
            deliveredAt: [],
            checkedAt: now.toISOString(),
            error: message,
          });
        }
        continue;
      }
      const found = new Set(copies.map((c) => c.messageId.trim().toLowerCase())).size;
      // A Gmail copy is matched by recipient, subject and reply target, so
      // twins share copies: this send is in Sent only if there are more copies
      // than twins. Fewer means which one went out is unknown, so flag it
      // rather than confirm it or let it settle into a resend.
      const shared = twins > 0 && found > 0 && found <= twins;
      const observed = shared ? 0 : Math.max(0, found - twins);
      const ageMs = nowMs - attemptMs;
      let after: OutboundStatus | "unchanged" = "unchanged";
      let error: string | null = null;
      if (observed >= 1) after = "confirmed";
      else if (shared) {
        after = "not_found";
        error =
          "its copy in Sent also matches another send, so it was not resent; check the recipient's thread before sending again";
      } else if (row.status === "uncertain" && ageMs >= UNCERTAIN_SETTLE_MS) {
        // Missing from Sent proves "not sent" only where the server files its
        // own copy. Elsewhere nothing could have reached Sent, so never resend.
        if (headerless > 0) {
          after = "not_found";
          error =
            "a copy in Sent has this subject but no reply header, so it was not resent; check the recipient's thread before sending again";
        } else if (row.sentEvidence) {
          after = "failed";
          error =
            row.transport === "gmail"
              ? "not found in Sent after the send was interrupted; a retry sends a new message with a new Message-ID on Gmail"
              : "not found in Sent after the send was interrupted; a retry reuses the same Message-ID";
        } else {
          after = "not_found";
          error =
            "send interrupted and this mailbox's server keeps no Sent copy, so it was not resent; check the recipient's thread before sending again";
        }
      } else if (row.status === "submitted" && ageMs >= SUBMITTED_NOT_FOUND_MS) {
        after = "not_found";
        error = "accepted by the mail server but not found in Sent";
      }
      results.push({ ...base, after, observed, error });
      if (after === "unchanged" || opts.dryRun) continue;
      opts.outbound.mark(row.key, after, { observed, now, error });
      if (after !== "failed" && row.receiptId != null) {
        const candidate = opts.delivery.candidateFor(row.receiptId);
        if (candidate) {
          const status: DeliveryStatus =
            after === "not_found" ? "not_found" : observed > 1 ? "duplicate" : "ok";
          const ordered = copies.toSorted((a, b) => a.date.localeCompare(b.date));
          opts.delivery.record({
            candidate,
            status,
            expected: 1,
            observed,
            messageIds: ordered.map((c) => c.messageId),
            deliveredAt: ordered.map((c) => c.date),
            checkedAt: now.toISOString(),
            error: null,
          });
          if (status !== "ok") {
            logEvent(
              "send.delivery_mismatch",
              {
                receipt_id: row.receiptId,
                transport: row.transport,
                identity: row.identityId,
                status,
                expected: 1,
                observed,
                keyed: true,
              },
              "warn",
            );
          }
        }
      }
    }
    if (!progressed || rows.length < pageSize) break;
  }
  return results;
}
