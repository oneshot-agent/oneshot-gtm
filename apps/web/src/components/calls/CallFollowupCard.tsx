import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  callHasConfirmed,
  offersCallFollowup,
  type CallFollowupResponse,
  type CallFollowupView,
  type CallOutcome,
  type CallRecordView,
  type CurrentMember,
} from "@oneshot-gtm/shared-types";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.ts";
import { IS_DEMO } from "../../api/demo.ts";
import { isOwnCall } from "../../lib/bridgeCall.ts";
import { timeAgo } from "../../lib/cn.ts";
import { humanizeFlag } from "../../lib/flagLabels.ts";
import { readOnly } from "../../lib/readOnly.ts";
import { Button } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Field.tsx";

export const callFollowupKey = (callId: number) => ["call-followup", callId];

/** A call a follow-up can be drafted for: an outcome that gets one, and something saved to write it from. */
type Draftable = { outcome: CallOutcome | null } & Parameters<typeof callHasConfirmed>[0];
const canDraft = (call: Draftable): boolean =>
  offersCallFollowup(call.outcome) && callHasConfirmed(call);

/** What the save toast adds for a call a follow-up can be drafted for: where to draft it. */
export const followupHint = (saved: Draftable): string =>
  canDraft(saved) ? " · you can draft a follow-up email under History for this person" : "";

/**
 * How often a card locked on an unconfirmed send reads again, so it unlocks
 * without a reload; false once it is not locked.
 */
export const lockedPollMs = (followup: CallFollowupView | null | undefined): number | false =>
  followup?.sendStartedAt && !followup.sentAt ? 60_000 : false;

const BODY_ROWS = { min: 6, max: 24, chars: 72 };

/** Rows that show the whole body: its lines as they wrap, within a sensible box. */
export function bodyRows(body: string): number {
  const lines = body
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil(line.length / BODY_ROWS.chars)), 0);
  return Math.min(BODY_ROWS.max, Math.max(BODY_ROWS.min, lines + 1));
}

/** Why Send is off for this draft, in the founder's words; null when it may go. */
export function sendBlocked(followup: CallFollowupView, dirty: boolean): string | null {
  if (followup.sentAt) return "This follow-up was already sent";
  if (followup.sendStartedAt) return "A send was already started and is not confirmed yet";
  if (dirty) return "Save your edit first";
  if (followup.stale) return followup.stale.reason;
  if (followup.flags.length > 0)
    return `Held by writing checks: ${followup.flags.map(humanizeFlag).join(", ")}`;
  return null;
}

/** As the server decides it: the member who placed the call, or an owner. */
export function canWriteFollowup(
  call: Pick<CallRecordView, "member" | "outcome">,
  me: CurrentMember | null | undefined,
): boolean {
  if (!offersCallFollowup(call.outcome)) return false;
  return me?.role === "owner" || (call.member != null && isOwnCall(call.member, me));
}

type FollowupCall = Pick<
  CallRecordView,
  | "id"
  | "prospectId"
  | "member"
  | "outcome"
  | "note"
  | "objection"
  | "currentProcess"
  | "nextStep"
  | "commitments"
>;

/**
 * The follow-up email of one logged conversation: draft it from the saved
 * notes, edit it, send it. Shown to whoever may write it; nothing is sent
 * until Send.
 */
export function CallFollowupCard({
  call,
  me,
}: {
  call: FollowupCall;
  me: CurrentMember | null | undefined;
}) {
  return !IS_DEMO && canWriteFollowup(call, me) ? <FollowupCard call={call} /> : null;
}

function FollowupCard({ call }: { call: FollowupCall }) {
  const qc = useQueryClient();
  const key = callFollowupKey(call.id);
  const read = useQuery({
    queryKey: key,
    queryFn: () => api.callFollowup(call.id),
    // Read again each time History opens: the offer and the call's notes change elsewhere.
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: (query) => lockedPollMs(query.state.data?.followup),
    retry: false,
  });
  const [refusal, setRefusal] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: (run: () => Promise<CallFollowupResponse>) => run(),
    onMutate: () => setRefusal(null),
    onSuccess: async (res) => {
      // A read still in flight must not write the older draft back over this answer.
      await qc.cancelQueries({ queryKey: key, exact: true });
      qc.setQueryData(key, res);
      if (res.followup?.sentAt)
        void qc.invalidateQueries({ queryKey: ["person", call.prospectId] });
    },
    onError: (err) => {
      setRefusal(err.message);
      // Changed elsewhere, or a send left it held: show it as it stands now.
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  if (read.isLoading) return null;
  const followup = read.data?.followup ?? null;
  // Nothing drafted and nothing saved to draft from: no card.
  if (!followup && !canDraft(call)) return null;
  return (
    <div className="ml-4 mt-1.5 space-y-2 rounded-[var(--radius-sm)] border border-ink-rule p-2">
      <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-ink-faint">
        Follow-up email
      </div>
      {followup ? (
        <FollowupDraft
          key={followup.revision}
          followup={followup}
          busy={act.isPending}
          onSave={(subject, body) =>
            act.mutate(() =>
              api.saveCallFollowup(call.id, { revision: followup.revision, subject, body }),
            )
          }
          onRegenerate={() => act.mutate(() => api.draftCallFollowup(call.id, followup.revision))}
          onSend={() =>
            act.mutate(() =>
              // Said only with the warning line on screen: the founder has seen it.
              api.sendCallFollowup(
                call.id,
                followup.revision,
                followup.unconfirmedSend === true && !followup.sendStartedAt,
              ),
            )
          }
        />
      ) : (
        <Button
          size="sm"
          variant="secondary"
          disabled={act.isPending}
          onClick={() => act.mutate(() => api.draftCallFollowup(call.id))}
          title="Write a follow-up email from the notes saved on this call (an LLM call)"
          {...readOnly}
        >
          {act.isPending && <Loader2 size={11} className="animate-spin" />} Draft follow-up
        </Button>
      )}
      {(refusal ?? read.error?.message) && (
        <div className="text-[11.5px] text-[color:var(--ink-blocked-2)]" role="alert">
          {refusal ?? read.error?.message}
        </div>
      )}
    </div>
  );
}

/** One revision of the draft: its text as edited here, and what may be done with it. */
export function FollowupDraft({
  followup,
  busy,
  onSave,
  onRegenerate,
  onSend,
}: {
  followup: CallFollowupView;
  busy: boolean;
  onSave: (subject: string, body: string) => void;
  onRegenerate: () => void;
  onSend: () => void;
}) {
  const [subject, setSubject] = useState(followup.subject);
  const [body, setBody] = useState(followup.body);
  if (followup.sentAt)
    return (
      <div className="space-y-1">
        <div className="font-mono text-[11px] text-ink-muted">
          Follow-up sent {timeAgo(followup.sentAt)} · {followup.subject}
        </div>
        <p className="whitespace-pre-wrap">{followup.body}</p>
      </div>
    );
  const held = followup.sendStartedAt != null;
  const dirty = subject !== followup.subject || body !== followup.body;
  const locked = busy || held;
  const blocked = sendBlocked(followup, dirty);
  const label = "block font-mono text-[11px] text-ink-muted";
  return (
    // Ctrl/Cmd+Enter here is not the call log's save: it stays in this editor.
    <div
      className="space-y-2"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.stopPropagation();
      }}
    >
      {followup.threaded ? (
        <div>
          <span className={label}>Subject</span>
          <div className="text-ink-cream-2">{followup.subject}</div>
          <div className="text-[11.5px] text-ink-faint">
            Reply in the same thread: the subject is that thread's.
          </div>
        </div>
      ) : (
        <label className="block">
          <span className={label}>Subject</span>
          <Input value={subject} disabled={locked} onChange={(e) => setSubject(e.target.value)} />
        </label>
      )}
      <label className="block">
        <span className={label}>Body</span>
        <Textarea
          rows={bodyRows(body)}
          value={body}
          disabled={locked}
          onChange={(e) => setBody(e.target.value)}
        />
      </label>
      {followup.stale && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          {followup.stale.reason}
        </div>
      )}
      {followup.flags.length > 0 && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          Held by writing checks ({followup.flags.map(humanizeFlag).join(", ")}). Edit it or
          regenerate.
        </div>
      )}
      {held && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          A send was started {timeAgo(followup.sendStartedAt!)} and its outcome is not confirmed
          yet: check whether it went out (the mailbox's Sent folder, where it has one). With no word
          of it, the draft unlocks 15 minutes after that send started.
        </div>
      )}
      {followup.unconfirmedSend && !held && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          An earlier send of this follow-up was not confirmed: check whether it went out (the
          mailbox's Sent folder, where it has one) before sending again.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="secondary"
          disabled={locked || !dirty || !body.trim()}
          onClick={() => onSave(subject, body)}
          title="Save your edit of this email"
          {...readOnly}
        >
          Save edit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={locked}
          onClick={onRegenerate}
          title="Write it again from the saved notes (an LLM call); your edits are replaced"
          {...readOnly}
        >
          Regenerate
        </Button>
        <Button
          size="sm"
          disabled={busy || blocked != null}
          onClick={onSend}
          title={blocked ?? "Send this email to the prospect"}
          {...readOnly}
        >
          {busy && <Loader2 size={11} className="animate-spin" />} Send
        </Button>
      </div>
    </div>
  );
}
