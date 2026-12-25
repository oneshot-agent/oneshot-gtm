import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CallListRow } from "@oneshot-gtm/shared-types";
import { toast } from "sonner";
import { api } from "../../api/client.ts";
import { readOnly } from "../../lib/readOnly.ts";
import { Button } from "../primitives/Button.tsx";

type Row = Pick<CallListRow, "prospectId" | "playName">;

export const callOfferKey = (row: Row) => ["call-offer", row.prospectId, row.playName];
/** An offer switch in flight for this prospect: the panel holds Regenerate and the technique for it. */
export const offerSwitchKey = (prospectId: number) => ["call-offer-switch", prospectId];

/**
 * The offer this call is made with, and the others written for the person,
 * before dialling. Picking one changes it where it is kept (the queue row
 * before any cadence exists, else the cadence) through that owner's offer
 * route; the brief is then written again for the new offer.
 */
export function CallOffer({ row, disabled = false }: { row: Row; disabled?: boolean }) {
  const qc = useQueryClient();
  const offer = useQuery({
    queryKey: callOfferKey(row),
    queryFn: () => api.callOffer(row.prospectId, row.playName).then((r) => r.offer),
    // Read again on every open: the queue and cadence pages change offers too, and a pick sends an index.
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const view = offer.data;
  const pick = useMutation({
    mutationKey: offerSwitchKey(row.prospectId),
    mutationFn: async (index: number) => {
      if (!view) return;
      if (view.at === "queue" && view.queueId != null) {
        await api.setQueueOffer(view.queueId, { select: index });
      } else {
        await api.setCadenceOffer(row.prospectId, view.playName, { select: index });
      }
    },
    onSuccess: async () => {
      // The brief restates the offer: the one on screen is dropped at once,
      // so a dial right after the switch never names the offer it replaced.
      void qc.resetQueries({ queryKey: ["call-brief", row.prospectId] });
      await qc.invalidateQueries({ queryKey: callOfferKey(row) });
      void qc.invalidateQueries({ queryKey: ["queue"] });
      void qc.invalidateQueries({ queryKey: ["cadences"] });
      void qc.invalidateQueries({ queryKey: ["call-followup"] });
      toast.success("offer switched · writing the brief for it");
    },
    onError: (err) => {
      void qc.invalidateQueries({ queryKey: callOfferKey(row) });
      toast.error(`couldn't switch the offer · ${err.message}`);
    },
  });
  if (!view || (!view.offer && view.candidates.length === 0)) return null;
  const others = view.candidates.map((c, index) => ({ ...c, index })).filter((c) => !c.active);
  return (
    <div
      className="rounded-[var(--radius-md)] border border-ink-rule px-3 py-2 text-[12px]"
      aria-label="Offer for this call"
    >
      <div className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-ink-faint">
        Offer · {view.at === "queue" ? "on their queue row" : "on their cadence"}
      </div>
      <div className="mt-1 text-ink-cream">{view.offer?.offer ?? "No offer picked yet."}</div>
      {view.offer?.return && <div className="mt-0.5 text-ink-muted">{view.offer.return}</div>}
      {view.fixed ? (
        <div className="mt-1 text-ink-faint">
          {view.closed
            ? "This is the offer of their first call. Their queue row is closed, so it can't be switched here."
            : "This offer was already sent, so it stays."}
        </div>
      ) : (
        others.length > 0 && (
          <ul className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
            {others.map((c) => (
              <li key={c.index} className="flex items-start justify-between gap-3">
                <span className="min-w-0 text-ink-muted">{c.offer}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  // A pick sends an index into the list: never from one being read again, or one a failed read left.
                  disabled={disabled || pick.isPending || offer.isFetching || offer.isError}
                  onClick={() => pick.mutate(c.index)}
                  title="Call with this offer instead; the brief is written again for it"
                  {...readOnly}
                >
                  {pick.isPending && pick.variables === c.index ? "Switching…" : "Use this"}
                </Button>
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}
