import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { replyIntentMeta, type AudienceMeasureRow } from "@oneshot-gtm/shared-types";
import { api } from "../api/client.ts";
import { IS_DEMO } from "../api/demo.ts";
import { formatCount } from "../lib/cn.ts";

/** "2 Interested · 1 Not now", most frequent first. */
export function labelSummary(labels: AudienceMeasureRow["labels"]): string {
  return labels
    .map(({ label, count }) => `${count} ${replyIntentMeta(label)?.title ?? "not labelled"}`)
    .join(" · ");
}

/** What came of the people first contacted in the window, by audience. Hidden without audiences. */
export function AudienceResultsSection({ sinceDays }: { sinceDays: number | undefined }) {
  const q = useQuery({
    queryKey: ["measure", "audiences", sinceDays],
    queryFn: () => api.measureAudiences(sinceDays),
    enabled: !IS_DEMO,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const rows = q.data?.audiences ?? [];
  if (IS_DEMO || (rows.length === 0 && !q.error)) return null;
  const num = "py-2 pr-4 text-right align-top font-mono";

  return (
    <section className="border-b border-ink-rule" aria-label="Audiences">
      <div className="px-6 pb-2 pt-5">
        <div className="ln-eyebrow">Audiences</div>
      </div>
      {q.error ? (
        <div className="px-6 pb-6 font-mono text-[12px] text-[color:var(--ink-blocked-2)]">
          couldn&apos;t load audience results · {(q.error as Error).message}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-[0.14em] text-ink-faint">
                <th className="px-6 py-2 text-left font-medium">audience</th>
                <th className="py-2 pr-4 text-right font-medium">companies</th>
                <th className="py-2 pr-4 text-right font-medium">people</th>
                <th className="py-2 pr-4 text-right font-medium">emails</th>
                <th className="py-2 pr-4 text-right font-medium">replied</th>
                <th className="py-2 pr-4 text-left font-medium">what they said</th>
                <th className="py-2 pr-4 text-right font-medium">calls</th>
                <th className="px-6 py-2 text-right font-medium">conversations</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.audience ?? ""} className="border-t border-ink-rule/60">
                  <td className="px-6 py-2 align-top text-ink-cream">
                    {r.name ?? r.audience ?? "No audience"}
                  </td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.firms)}</td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.people)}</td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.emails)}</td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.replied)}</td>
                  <td className="py-2 pr-4 align-top text-ink-muted">
                    {labelSummary(r.labels) || "—"}
                  </td>
                  <td className={`${num} text-ink-cream`}>{formatCount(r.calls)}</td>
                  <td className="px-6 py-2 text-right align-top font-mono text-ink-cream">
                    {formatCount(r.conversations)}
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
