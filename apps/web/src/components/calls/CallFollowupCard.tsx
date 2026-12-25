import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  offersCallFollowup,
  type CallFollowupResponse,
  type CallFollowupView,
  type CallRecordView,
  type CurrentMember,
} from "@oneshot-gtm/shared-types";
import { Loader2 } from "lucide-react";
import { useState } from "react";
import { api } from "../../api/client.ts";
import { IS_DEMO } from "../../api/demo.ts";
import { isOwnCall } from "../../lib/bridgeCall.ts";
import { timeAgo } from "../../lib/cn.ts";
import { readOnly } from "../../lib/readOnly.ts";
import { Button } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Field.tsx";

export const callFollowupKey = (callId: number) => ["call-followup", callId];

/** As the server decides it: the member who placed the call, or an owner. */
export function canWriteFollowup(
  call: Pick<CallRecordView, "member" | "outcome">,
  me: CurrentMember | null | undefined,
): boolean {
  if (!offersCallFollowup(call.outcome)) return false;
  return me?.role === "owner" || (call.member != null && isOwnCall(call.member, me));
}

type FollowupCall = Pick<CallRecordView, "id" | "prospectId" | "member" | "outcome">;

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
    retry: false,
  });
  const [refusal, setRefusal] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: (run: () => Promise<CallFollowupResponse>) => run(),
    onMutate: () => setRefusal(null),
    onSuccess: (res) => {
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
  return (
    <div className="ml-4 mt-1.5 space-y-2 rounded-[var(--radius-sm)] border border-ink-rule p-2">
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
          onSend={() => act.mutate(() => api.sendCallFollowup(call.id, followup.revision))}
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
  // Held by a started send: nothing changes it, and only Send may try that send again.
  const held = followup.sendStartedAt != null;
  const dirty = subject !== followup.subject || body !== followup.body;
  const locked = busy || held;
  return (
    <div className="space-y-2">
      <Input
        aria-label="Follow-up subject"
        value={subject}
        disabled={locked || followup.threaded}
        title={followup.threaded ? "Sent as a reply in your earlier email thread" : undefined}
        onChange={(e) => setSubject(e.target.value)}
      />
      <Textarea
        aria-label="Follow-up body"
        rows={6}
        value={body}
        disabled={locked}
        onChange={(e) => setBody(e.target.value)}
      />
      {followup.stale && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          {followup.stale.reason}
        </div>
      )}
      {followup.flags.length > 0 && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          Held by writing checks ({followup.flags.join(", ")}). Edit it or regenerate.
        </div>
      )}
      {held && (
        <div className="text-[11.5px] text-ink-spend-2" role="status">
          A send was started {timeAgo(followup.sendStartedAt!)} and is being confirmed. Check the
          Sent folder before writing to them another way. Send tries it again once it has had time
          to settle, and never sends an accepted email twice.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="secondary"
          disabled={locked || !dirty || !body.trim()}
          onClick={() => onSave(subject, body)}
          {...readOnly}
        >
          Save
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
          disabled={busy || dirty || !!followup.stale || followup.flags.length > 0}
          onClick={onSend}
          title={dirty ? "Save your edit first" : "Send this email to the prospect"}
          {...readOnly}
        >
          {busy && <Loader2 size={11} className="animate-spin" />} Send
        </Button>
      </div>
    </div>
  );
}
