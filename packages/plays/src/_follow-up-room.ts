/**
 * How many of today's sends intros leave for follow-ups, per sender identity.
 *
 * A follow-up goes out only from the mailbox that sent the first email; an
 * intro can use any mailbox, or wait a day. So an intro leaves each mailbox
 * one send per follow-up that could go now (`SendEmailInput.followUpRoom`),
 * and a long drain can't use up the cap ahead of them.
 */
import {
  currentDoNotContact,
  doNotContactMatch,
  type FollowUpRoom,
  getLedger,
  isSenderPaused,
  logEvent,
  outboundSendKey,
  pinnedSenderFinder,
  recentTouchElsewhere,
  unrecordedLinkedInReplies,
} from "@oneshot-gtm/core";
import { cadenceDraftIsStale, draftConfigKeyer } from "./_draft-config.ts";

/**
 * Follow-ups that could go right now, counted per identity: due, drafted
 * clean under today's setup, and with nothing the send itself would refuse.
 * One that can't go (undrafted, flagged, stale, away, on a paused
 * mailbox, held by another workspace, failed on its last try) keeps no slot, or intros would wait on
 * it for as long as it stays that way. A best-effort preference, not a cap:
 * a read that fails keeps no room.
 */
export function dueFollowUpRoom(now = new Date()): FollowUpRoom {
  const room = new Map<string, number>();
  try {
    const ledger = getLedger();
    const rows = ledger.listDueDraftedEmailSteps(now.toISOString());
    if (rows.length === 0) return room;
    const keyOf = draftConfigKeyer();
    const senderOf = pinnedSenderFinder();
    const dnc = currentDoNotContact();
    const listed = dnc.domains.length > 0 || dnc.companies.length > 0;
    for (const row of rows) {
      const email = row.prospect_email;
      const step = row.current_step + 1;
      if (cadenceDraftIsStale(JSON.parse(row.next_step_draft_json), row.play_name, keyOf)) continue;
      const sender = senderOf(email);
      if (!sender || isSenderPaused(sender)) continue;
      if (ledger.hasSentSequenceEvent(row.prospect_id, row.play_name, step)) continue;
      // In flight, it has its own reservation; accepted or unknown, it is
      // already counted as sent today or waits for the Sent check.
      const prior = ledger.outboundSends.get(
        outboundSendKey({ play: row.play_name, who: `prospect:${row.prospect_id}`, step }),
      );
      if (prior && prior.status !== "failed") continue;
      if (ledger.suppressionFor(email) || ledger.contactSuppressionFor(email)) continue;
      if (ledger.latestMeetingOutcomeFor(row.prospect_id)?.outcome === "held") continue;
      if (
        listed &&
        doNotContactMatch(ledger.contactIdentityFor({ prospectId: row.prospect_id, email }), dnc)
      )
        continue;
      if (recentTouchElsewhere(email)) continue;
      if (unrecordedLinkedInReplies(ledger, row.prospect_id).length > 0) continue;
      room.set(sender.id, (room.get(sender.id) ?? 0) + 1);
    }
  } catch (err) {
    logEvent(
      "send.follow_up_room.failed",
      { message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
    return new Map();
  }
  return room;
}
