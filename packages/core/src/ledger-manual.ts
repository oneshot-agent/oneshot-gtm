import type { Database } from "bun:sqlite";
import { isCallConversation } from "@oneshot-gtm/shared-types";
import type { Ledger } from "./ledger.ts";
import { channelOf, firstTouchSender } from "./channels.ts";
import type { ProspectRecord, QueueRow } from "./types.ts";

export interface ManualQueueSend {
  id: number;
  member?: string | null;
  profileUrl: string;
  name: string | null;
  /** Optimistic check: record precisely the draft the route reviewed. */
  draftJson: string;
  metadata: Record<string, unknown>;
}

/** One workspace transaction owns the confirmation, event, and draft closure.
 * The canonical public profile is enough; this does not resolve a real identity.
 */
export function recordManualQueueSend(
  db: Database,
  ledger: Ledger,
  input: ManualQueueSend,
): { prospectId: number } {
  return db
    .transaction(() => {
      const row = ledger.getQueueRow(input.id);
      if (!row) throw new Error("queue row not found");
      if (row.status === "sent" && row.prospect_id != null) return { prospectId: row.prospect_id };
      if (row.status !== "approved" || firstTouchSender(channelOf(row.channel)) !== "manual")
        throw new Error("approve a manual-channel row before recording it");
      if (channelOf(row.channel) === "call")
        throw new Error("a first call is logged from the Calls page");
      if (row.last_draft_json !== input.draftJson)
        throw new Error("draft changed; refresh before recording it");
      const existing = db
        .query("SELECT id FROM prospects WHERE source_profile_url = ? ORDER BY id LIMIT 1")
        .get(input.profileUrl) as { id: number } | null;
      const prospectId =
        row.prospect_id ??
        existing?.id ??
        ledger.upsertProspect({
          name: input.name,
          email: null,
          ...(row.channel === "x" ? { linkedin_url: input.profileUrl } : {}),
          source: row.play_name,
          source_profile_url: input.profileUrl,
        });
      ledger.recordSequenceEvent({
        prospectId,
        playName: row.play_name,
        stepIndex: 0,
        channel: channelOf(row.channel),
        status: "sent",
        metadata: { ...input.metadata, queueId: row.id, manual: true },
      });
      ledger.setQueueProspectId(row.id, prospectId);
      ledger.setQueueStatus({
        id: row.id,
        status: "sent",
        decidedBy: "human",
        member: input.member,
      });
      ledger.closeQueueDraftVersion(row.id, "sent");
      return { prospectId };
    })
    .immediate();
}

/** An approved row waiting for its first call: on `call`, not sent. */
function awaitsFirstCall(row: QueueRow | null): row is QueueRow {
  return (
    !!row && row.status === "approved" && row.sent_at == null && channelOf(row.channel) === "call"
  );
}

/**
 * The prospect of an approved `call` row, created or linked so the Calls
 * page can list the person. Nothing is sent, drafted or enrolled. Null when
 * the row is not waiting for its first call.
 */
export function linkFirstCallProspect(
  db: Database,
  ledger: Ledger,
  input: {
    id: number;
    prospect: Partial<ProspectRecord> & { email?: string | null };
    icp?: { verdict: "pass" | "reject" | "unclear"; reason?: string | null };
  },
): number | null {
  return db
    .transaction(() => {
      const row = ledger.getQueueRow(input.id);
      if (!awaitsFirstCall(row)) return null;
      if (row.prospect_id != null) return row.prospect_id;
      const prospectId = ledger.upsertProspect(input.prospect);
      if (input.icp)
        ledger.setProspectIcpVerdict(prospectId, input.icp.verdict, input.icp.reason ?? null);
      ledger.setQueueProspectId(row.id, prospectId);
      return prospectId;
    })
    .immediate();
}

/** The step-0 `call` events a call wrote for a row's play. */
function firstCallEvents(ledger: Ledger, row: QueueRow, callId: number) {
  if (row.prospect_id == null) return { own: [], all: [] };
  const all = ledger.listSequenceEventsForProspectPlay(row.prospect_id, row.play_name);
  const own = all.filter((e) => {
    if (e.step_index !== 0 || e.channel !== "call") return false;
    try {
      return (JSON.parse(e.metadata_json ?? "{}") as { callId?: unknown }).callId === callId;
    } catch {
      return false;
    }
  });
  return { own, all };
}

/**
 * A call that reached the person settles the row it was the first touch of:
 * the row is sent, on the call channel, with a step-0 `call` event, so no
 * intro email follows. No draft and no cadence. The row may have gone back
 * to email after an earlier, missed call; any unsent row is taken. False when
 * it is not unsent and linked, or a send or a drain holds it (it is being
 * emailed). The call must already be bound to the row with its outcome saved.
 */
export function recordFirstCallReached(
  db: Database,
  ledger: Ledger,
  input: {
    id: number;
    callId: number;
    member?: string | null;
    metadata: Record<string, unknown>;
  },
): boolean {
  return db
    .transaction(() => {
      const row = ledger.getQueueRow(input.id);
      const unsent =
        !!row && (row.status === "pending" || row.status === "approved") && row.sent_at == null;
      if (!row || !unsent || row.prospect_id == null) return false;
      const call = ledger.getCall(input.callId);
      const reached = isCallConversation(call?.outcome) && call?.outcome !== "do_not_contact";
      if (!reached || call?.firstTouchQueueId !== row.id) return false;
      if (ledger.setQueueChannel(row.id, "call") !== "changed") return false;
      if (!ledger.hasSentSequenceEvent(row.prospect_id, row.play_name, 0)) {
        ledger.recordSequenceEvent({
          prospectId: row.prospect_id,
          playName: row.play_name,
          stepIndex: 0,
          channel: "call",
          status: "sent",
          metadata: {
            label: "first call",
            ...input.metadata,
            callId: input.callId,
            queueId: row.id,
            manual: true,
          },
        });
      }
      // The mark the ledger asks for before a call row may become sent (migration 70).
      db.prepare("INSERT OR IGNORE INTO queue_call_reached(queue_id) VALUES (?)").run(row.id);
      ledger.setQueueStatus({
        id: row.id,
        status: "sent",
        decidedBy: "human",
        member: input.member,
      });
      return true;
    })
    .immediate();
}

/**
 * Undo `recordFirstCallReached` for a call corrected to one that reached
 * nobody: its step-0 event goes and the row is pending again, on email when
 * `email` (else still a call row). Only when nothing was built on the
 * conversation: no cadence for the play and no other step. False otherwise.
 */
export function reopenFirstCallRow(
  db: Database,
  ledger: Ledger,
  input: { id: number; callId: number; email: boolean },
): boolean {
  return db
    .transaction(() => {
      const row = ledger.getQueueRow(input.id);
      if (!row || row.status !== "sent" || row.channel !== "call" || row.prospect_id == null)
        return false;
      const { own, all } = firstCallEvents(ledger, row, input.callId);
      if (own.length === 0 || own.length !== all.length) return false;
      if (ledger.getCadence(row.prospect_id, row.play_name)) return false;
      if (!ledger.reopenCallSentRow(row.id, input.email ? "email" : "call")) return false;
      db.prepare("DELETE FROM queue_call_reached WHERE queue_id = ?").run(row.id);
      for (const e of own) db.prepare("DELETE FROM sequence_events WHERE id = ?").run(e.id);
      return true;
    })
    .immediate();
}
