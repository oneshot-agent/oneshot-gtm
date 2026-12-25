/**
 * A call as the first touch: a queue row on the `call` channel. Approving it
 * links its prospect so the Calls page lists the person; nothing is drafted,
 * sent or enrolled. What a logged call does to the row is `recordCall`'s
 * (_calls.ts, docs/calls.md).
 */
import {
  callsOf,
  channelAddresses,
  channelOf,
  getLedger,
  loadConfig,
  logEvent,
  rowChannelFor,
  safeParseJsonRecord,
  type OneShotConfig,
} from "@oneshot-gtm/core";
import { queueFirstTouchFields } from "./_email-first-touch.ts";

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The address a row's intro email would go to: `email`, else `founderEmail`. */
export function queueRowEmail(payload: Record<string, unknown>): string | null {
  return text(payload["email"]) ?? text(payload["founderEmail"]);
}

/** Why a row cannot be put on the call channel, in plain words; null when it can. */
export function firstCallRefusal(
  payload: Record<string, unknown>,
  cfg: Pick<OneShotConfig, "calls"> = loadConfig(),
): string | null {
  if (!callsOf(cfg).enabled) return "calls are off for this workspace";
  if (!channelAddresses(payload).includes("call")) return "this person has no phone number";
  return null;
}

/** Why an approved row cannot be a first call: there is nobody to list on the Calls page. */
export const FIRST_CALL_NO_IDENTITY =
  "This row names no person to call: it needs a name, an email address or a profile URL before its first touch can be a call.";

/** Thrown when an approved `call` row cannot be given a prospect; the caller's write is undone with it. */
export class FirstCallLinkError extends Error {
  constructor(message: string = FIRST_CALL_NO_IDENTITY) {
    super(message);
    this.name = "FirstCallLinkError";
  }
}

/**
 * The prospect of an approved `call` row, created or linked from the row as
 * a reviewed send would record it (`queueFirstTouchFields`). Null when the
 * row is not an approved, unsent `call` row. Run it in the transaction that
 * approves the row or puts it on the channel: a row that names nobody throws
 * (`FirstCallLinkError`), and that write is rolled back with it, so no
 * approved call row is ever left without the prospect the Calls page lists.
 */
export function linkFirstCallProspect(queueId: number): number | null {
  const ledger = getLedger();
  const row = ledger.getQueueRow(queueId);
  if (!row || row.status !== "approved" || channelOf(row.channel) !== "call") return null;
  if (row.prospect_id != null) return row.prospect_id;
  const payload = safeParseJsonRecord(row.payload_json) ?? {};
  const email = queueRowEmail(payload);
  const fields = queueFirstTouchFields(row, payload, email ?? "", {});
  const meta = fields.prospectMeta;
  if (![meta.name, email, meta.linkedin_url, meta.source_profile_url].some((v) => text(v)))
    throw new FirstCallLinkError();
  return ledger.linkFirstCallProspect({
    id: queueId,
    prospect: { ...meta, email },
    ...(fields.icp ? { icp: fields.icp } : {}),
  });
}

/**
 * The workspace default (`calls.firstTouch: "call"`) on a row that just got
 * a phone: an unsent email row moves to the call channel, and an approved
 * one gets its prospect. Left alone: a row on another channel (a missed call
 * falls back to the email), a row its play puts on a channel
 * (`rowChannelFor`), and a person already contacted or called, so a row
 * whose first call was made is never put back. True when the row moved.
 */
export function applyFirstCallDefault(queueId: number): boolean {
  const cfg = loadConfig();
  const calls = callsOf(cfg);
  // Email first: nothing is read.
  if (!calls.enabled || calls.firstTouch !== "call") return false;
  const ledger = getLedger();
  const row = ledger.getQueueRow(queueId);
  if (!row || (row.status !== "pending" && row.status !== "approved") || row.sent_at) return false;
  if (channelOf(row.channel) !== "email") return false;
  const payload = safeParseJsonRecord(row.payload_json);
  if (!payload || rowChannelFor(row.play_name, payload)) return false;
  if (!ledger.startsOnCall(payload, row.prospect_id, cfg)) return false;
  try {
    // The move and the approved row's prospect land together, or the row stays on email.
    return ledger.inTransaction(() => {
      // Only a row still on email, checked by the write itself: a channel
      // chosen meanwhile, and its draft, stay.
      if (ledger.setQueueChannel(queueId, "call", { from: "email" }) !== "changed") return false;
      linkFirstCallProspect(queueId);
      return true;
    });
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "queue.first_call_default",
        queue_id: queueId,
        message_120: ((err as Error | undefined)?.message ?? "").slice(0, 120),
      },
      "warn",
    );
    return false;
  }
}
