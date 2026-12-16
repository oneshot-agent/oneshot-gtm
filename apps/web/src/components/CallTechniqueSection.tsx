import type { CallTechniqueArmStats } from "@oneshot-gtm/shared-types";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client.ts";
import { IS_DEMO } from "../api/demo.ts";
import { cn, formatCount } from "../lib/cn.ts";
import { EmptyNote } from "./primitives/EmptyNote.tsx";
import { SkeletonRow } from "./primitives/Skeleton.tsx";

const pct = (r: number | null): string => (r === null ? "—" : `${(r * 100).toFixed(1)}%`);

function formatDuration(sec: number | null, known: number): string {
  if (sec === null || known === 0) return "—";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function ratioCell(count: number, of: number, rate: number | null): string {
  if (of === 0) return "—";
  return `${formatCount(count)}/${formatCount(of)} · ${pct(rate)}`;
}

/** Side-by-side comparison of call script techniques on `/measure`. */
export function CallTechniqueSection({ sinceDays }: { sinceDays: number | undefined }) {
  const [play, setPlay] = useState<string | undefined>(undefined);
  const q = useQuery({
    queryKey: ["measure", "calls", sinceDays, play],
    queryFn: () =>
      api.measureCalls({
        ...(sinceDays !== undefined ? { sinceDays } : {}),
        ...(play ? { play } : {}),
      }),
    enabled: !IS_DEMO,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  if (IS_DEMO) return null;

  const view = q.data;
  const rows: CallTechniqueArmStats[] = view
    ? view.arms.length > 1
      ? [view.total, ...view.arms]
      : view.arms
    : [];

  return (
    <section className="border-b border-ink-rule" aria-label="Call techniques">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-6 pb-2 pt-5">
        <div className="ln-eyebrow">Call techniques{view ? ` · ${view.workspace}` : ""}</div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-ink-muted">
          <label className="flex items-center gap-1.5">
            play
            <select
              className="rounded border border-ink-rule bg-ink-bg-deep px-1.5 py-0.5 text-ink-cream"
              value={play ?? ""}
              onChange={(e) => setPlay(e.target.value || undefined)}
            >
              <option value="">all plays</option>
              {play && !(view?.plays ?? []).includes(play) && <option value={play}>{play}</option>}
              {(view?.plays ?? []).map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {q.isLoading ? (
        Array.from({ length: 3 }, (_, i) => <SkeletonRow key={i} />)
      ) : q.error ? (
        <div className="px-6 pb-6 font-mono text-[12px] text-[color:var(--ink-blocked-2)]">
          couldn&apos;t load call technique metrics · {(q.error as Error).message}
        </div>
      ) : !view || view.total.dials === 0 ? (
        <div className="px-6 pb-6">
          <EmptyNote
            note="No logged calls in this window. Randomize script techniques in Setup → Calls and log outcomes from /calls to compare conversion rates and talk time."
            cli="oneshot-gtm measure calls"
          />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-[10px] uppercase tracking-[0.14em] text-ink-faint">
                <th className="px-6 py-2 text-left font-medium">technique</th>
                <th className="py-2 text-right font-medium">dials</th>
                <th className="py-2 text-right font-medium">pickups</th>
                <th className="py-2 text-right font-medium">icp convos</th>
                <th className="py-2 text-right font-medium">positive</th>
                <th className="py-2 text-right font-medium">booked (true conv.)</th>
                <th className="py-2 text-right font-medium">dials / book</th>
                <th className="py-2 text-right font-medium">rejected</th>
                <th className="px-6 py-2 text-right font-medium">median talk</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const isAll = view.arms.length > 1 && i === 0;
                return (
                  <tr
                    key={`${r.technique}-${r.label}`}
                    className={cn(
                      "border-t border-ink-rule/60",
                      isAll && "bg-ink-surface/30 font-medium",
                      !isAll && i % 2 === 1 && "bg-ink-surface/20",
                    )}
                  >
                    <td className="px-6 py-2 text-ink-cream">{r.label}</td>
                    <td className="py-2 text-right font-mono text-ink-cream">
                      {formatCount(r.dials)}
                    </td>
                    <td className="py-2 text-right font-mono text-ink-muted">
                      {ratioCell(r.pickups, r.dials, r.pickupRate)}
                    </td>
                    <td className="py-2 text-right font-mono text-ink-cream">
                      {formatCount(r.reached)}
                    </td>
                    <td className="py-2 text-right font-mono text-[color:var(--ink-receipt-2)]">
                      {ratioCell(r.positive, r.reached, r.positiveRate)}
                    </td>
                    <td className="py-2 text-right font-mono text-[color:var(--ink-receipt-2)]">
                      {ratioCell(r.meetings, r.reached, r.meetingRate)}
                    </td>
                    <td className="py-2 text-right font-mono text-ink-muted">
                      {r.dialsPerMeeting !== null ? r.dialsPerMeeting.toFixed(1) : "—"}
                    </td>
                    <td className="py-2 text-right font-mono text-ink-muted">
                      {ratioCell(r.rejected, r.reached, r.rejectRate)}
                    </td>
                    <td className="px-6 py-2 text-right font-mono text-ink-muted">
                      {formatDuration(r.medianReachedDurationSec, r.durationKnown)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
