import type { OfferMeasureRow, OfferNoteCount } from "@oneshot-gtm/shared-types";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api } from "../api/client.ts";
import { IS_DEMO } from "../api/demo.ts";
import { formatCount } from "../lib/cn.ts";
import { EmptyNote } from "./primitives/EmptyNote.tsx";
import { SkeletonRow } from "./primitives/Skeleton.tsx";

const rowKey = (r: OfferMeasureRow): string => (r.named ? `${r.named.id}/${r.named.version}` : "");

function Notes({ notes }: { notes: OfferNoteCount[] }) {
  if (notes.length === 0) return <span className="text-ink-faint">—</span>;
  return (
    <ul className="flex flex-col gap-0.5">
      {notes.map((n) => (
        <li key={n.text}>
          {n.text}
          {n.count > 1 && <span className="font-mono text-ink-faint"> ×{n.count}</span>}
        </li>
      ))}
    </ul>
  );
}

/** What came of the calls and deals made under each named offer version, on `/measure`. */
export function OfferResultsSection({ sinceDays }: { sinceDays: number | undefined }) {
  const q = useQuery({
    queryKey: ["measure", "offers", sinceDays],
    queryFn: () => api.measureOffers(sinceDays),
    enabled: !IS_DEMO,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  if (IS_DEMO) return null;

  const offers = q.data?.offers ?? [];
  const num = "py-2 pr-4 text-right align-top font-mono";

  return (
    <section className="border-b border-ink-rule" aria-label="Offers">
      <div className="px-6 pb-2 pt-5">
        <div className="ln-eyebrow">Offers</div>
      </div>

      {q.isLoading ? (
        Array.from({ length: 3 }, (_, i) => <SkeletonRow key={i} />)
      ) : q.error ? (
        <div className="px-6 pb-6 font-mono text-[12px] text-[color:var(--ink-blocked-2)]">
          couldn&apos;t load offer results · {(q.error as Error).message}
        </div>
      ) : offers.length === 0 ? (
        <div className="px-6 pb-6">
          <EmptyNote note="No logged calls or deals in this window. Log calls from /calls to see what each offer version led to." />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-[0.14em] text-ink-faint">
                <th className="px-6 py-2 text-left font-medium">offer</th>
                <th className="py-2 pr-4 text-right font-medium">attempts</th>
                <th className="py-2 pr-4 text-right font-medium">conversations</th>
                <th className="py-2 pr-4 text-left font-medium">objections</th>
                <th className="py-2 pr-4 text-left font-medium">next steps</th>
                <th className="py-2 pr-4 text-right font-medium">paid pilots</th>
                <th className="py-2 pr-4 text-right font-medium">open pilots</th>
                <th className="py-2 pr-4 text-right font-medium">contracts</th>
                <th className="py-2 pr-4 text-right font-medium">losses</th>
                <th className="px-6 py-2 text-right font-medium">median days to contract</th>
              </tr>
            </thead>
            <tbody>
              {offers.map((r) => (
                <tr key={rowKey(r)} className="border-t border-ink-rule/60">
                  <td className="px-6 py-2 align-top text-ink-cream">
                    {r.named ? (
                      <>
                        {r.name ?? r.named.id}{" "}
                        <span className="font-mono text-ink-muted">v{r.named.version}</span>
                      </>
                    ) : (
                      "No named offer"
                    )}
                  </td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.attempts)}</td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.conversations)}</td>
                  <td className="py-2 pr-4 align-top text-ink-muted">
                    <Notes notes={r.objections} />
                  </td>
                  <td className="py-2 pr-4 align-top text-ink-muted">
                    <Notes notes={r.nextSteps} />
                  </td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.paidPilots)}</td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.openPilots)}</td>
                  <td className={`${num} text-[color:var(--ink-receipt-2)]`}>
                    {formatCount(r.contracts)}
                  </td>
                  <td className={`${num} text-ink-muted`}>{formatCount(r.losses)}</td>
                  <td className="px-6 py-2 text-right align-top font-mono text-ink-muted">
                    {r.medianDaysToContract ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
