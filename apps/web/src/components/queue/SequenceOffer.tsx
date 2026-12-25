import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CadenceView, QueueRowView } from "@oneshot-gtm/shared-types";
import { toast } from "sonner";
import { api } from "../../api/client.ts";
import { offerSkipLine } from "../../lib/offerSkip.ts";
import { clearRowActivity, setRowActivity } from "../../lib/rowActivity.ts";
import {
  redraftsAfterOfferChange,
  sentRowSequenceOfferNote,
  sequenceOfferEditable,
  sequenceOfferNote,
  sequenceOfferViews,
} from "../../lib/sequenceOffer.ts";
import {
  hasCompanyPagesInPayload,
  OfferBlock,
  offerChangeLabel,
  type OfferChange,
} from "./ProspectOffer.tsx";

type SequenceOfferChange = OfferChange | { approveWeak: true };

/**
 * The row-activity key for a cadence's offer work, so the letter names it
 * and the offer block locks while it runs: the cadence's own (prospect and
 * play), a string no queue row id can equal.
 */
export function sequenceOfferActivityId(c: Pick<CadenceView, "prospectId" | "playName">): string {
  return `cadence:${c.prospectId}|${c.playName}`;
}

/**
 * One change to the sequence's offer, then the next step redrafted around
 * it (the server dropped the old preview), each step named on the shared
 * row activity, as the queue's offer block does.
 */
function useSequenceOfferChange(c: CadenceView) {
  const qc = useQueryClient();
  const activityId = sequenceOfferActivityId(c);
  const redraft = redraftsAfterOfferChange(c);
  return useMutation({
    mutationFn: async (body: SequenceOfferChange) => {
      const token = setRowActivity(
        activityId,
        "approveWeak" in body ? "Approving the offer…" : offerChangeLabel(body),
      );
      try {
        await api.setCadenceOffer(c.prospectId, c.playName, body);
        if (!redraft) return { redrafted: null };
        setRowActivity(activityId, "Rewriting the draft around the offer…", token);
        try {
          await api.previewCadenceNext(c.prospectId, c.playName);
          return { redrafted: true as const };
        } catch (err) {
          return { redrafted: false as const, message: (err as Error).message };
        }
      } finally {
        clearRowActivity(activityId, token);
      }
    },
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["cadence-drafts", c.prospectId, c.playName] });
      // A LinkedIn close shown ahead restates the offer.
      void qc.invalidateQueries({ queryKey: ["cadence-sequence", c.prospectId, c.playName] });
      // A call brief restates the offer too (the server writes a new one on its next read).
      void qc.invalidateQueries({ queryKey: ["call-brief"] });
      // The dial panel's offer picker sends an index into this list: it is read again.
      void qc.resetQueries({ queryKey: ["call-offer"] });
      if (result.redrafted === null) toast.success("offer saved · the next email restates it");
      else if (result.redrafted) toast.success("offer saved · next step redrafted, not sent");
      else
        toast.error(
          `offer saved, but the next step was not redrafted · ${result.message}. Generate the draft.`,
        );
    },
    onError: (err) => {
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      toast.error(`couldn't update the offer · ${err.message}`);
    },
  });
}

/**
 * The offer a cadence's follow-ups restate, in the card's case column: the
 * queue's offer block, writing to the sequence. Read-only when the first
 * email carried it.
 */
export function SequenceOffer({
  cadence,
  locked = false,
}: {
  cadence: CadenceView;
  /** The page is redrafting the step: an offer change now would race it. */
  locked?: boolean;
}) {
  const change = useSequenceOfferChange(cadence);
  const view = cadence.offer;
  if (!view) return null;
  const { offer, candidates } = sequenceOfferViews(view);
  const pending = change.isPending ? change.variables : undefined;
  return (
    <OfferBlock
      activityId={sequenceOfferActivityId(cadence)}
      offer={offer}
      candidates={candidates}
      editable={sequenceOfferEditable(cadence)}
      change={{
        run: (body, done) => change.mutate(body, { onSuccess: done }),
        pending: pending && !("approveWeak" in pending) ? pending : undefined,
      }}
      companyPages={hasCompanyPagesInPayload(cadence.queuePayload)}
      emptyNote={
        view.skip
          ? offerSkipLine(view.skip)
          : "No offer yet. One is written from the sequence's research, the thread so far and your product brief."
      }
      note={sequenceOfferNote(view)}
      locked={locked}
      approve={
        view.weak
          ? {
              run: () => change.mutate({ approveWeak: true }),
              pending: !!pending && "approveWeak" in pending,
              title:
                "Send the follow-ups with this offer as it stands, although it was rated a weak fit",
            }
          : null
      }
    />
  );
}

/**
 * A sent queue row's offer block when the row started a sequence: the
 * sequence's offer, read-only. It is what the follow-ups restate, which may
 * no longer be the offer the row went out with; it changes on the cadence.
 */
export function SentRowSequenceOffer({
  rowId,
  payload,
  sequence,
}: {
  rowId: number;
  payload: unknown;
  sequence: NonNullable<QueueRowView["sequenceOffer"]>;
}) {
  const { offer, candidates } = sequenceOfferViews(sequence.offer);
  return (
    <OfferBlock
      activityId={rowId}
      offer={offer}
      candidates={candidates}
      editable={false}
      change={{ run: () => {}, pending: undefined }}
      companyPages={hasCompanyPagesInPayload(payload)}
      emptyNote={
        sequence.offer.skip
          ? offerSkipLine(sequence.offer.skip)
          : "No offer for this sequence yet. One is written when its next follow-up is drafted."
      }
      note={sentRowSequenceOfferNote(sequence.status)}
    />
  );
}
