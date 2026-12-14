import type { CallRecordView } from "@oneshot-gtm/shared-types";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { speakerLabel, transcriptTurns } from "../../lib/bridgeCall.ts";
import { cn } from "../../lib/cn.ts";
import { formatDuration } from "../../lib/dialler.ts";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Field.tsx";

export function TranscriptView({
  transcript,
  className,
  caller,
  prospect,
  suggestion,
}: {
  transcript: NonNullable<CallRecordView["transcript"]>;
  className?: string;
  caller?: string | undefined;
  prospect?: string | undefined;
  suggestion?: CallRecordView["suggestion"];
}) {
  const turns = useMemo(() => transcriptTurns(transcript), [transcript]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const reader = useRef<HTMLDetailsElement>(null);
  if (!turns.length)
    return <div className="text-[12px] text-ink-muted">Nothing was said on the recording.</div>;
  const findings = suggestion?.findings?.filter((f) => transcript[f.line]?.text.trim()) ?? [];
  const needle = query.trim().toLowerCase();
  const shown = needle ? turns.filter((t) => t.text.toLowerCase().includes(needle)) : turns;
  function jump(line: number) {
    setQuery("");
    setSelected(line);
    if (reader.current) reader.current.open = true;
    requestAnimationFrame(() => {
      const target = reader.current?.querySelector<HTMLElement>(`[data-line="${line}"]`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "center" });
    });
  }
  async function copyNotes() {
    try {
      await navigator.clipboard.writeText(
        [
          prospect ? `Discovery notes · ${prospect}` : "Discovery notes",
          ...(suggestion?.partial ? ["Partial analysis. Check the recording transcript."] : []),
          ...findings.map(
            (f) => `${f.label} — ${f.text} (${formatDuration(transcript[f.line]!.startSec)})`,
          ),
        ].join("\n"),
      );
      toast.success("Discovery notes copied");
    } catch {
      toast.error("Clipboard unavailable. Select the notes to copy them.");
    }
  }
  return (
    <section className={cn("min-w-0 space-y-3 [overflow-wrap:anywhere]", className)}>
      {suggestion?.partial && (
        <p className="text-[13px] text-ink-spend-2">
          Analysis incomplete. Check the transcript before saving.
        </p>
      )}
      {findings.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[14px] font-medium text-ink-cream">Discovery notes</h3>
            <Button size="sm" variant="secondary" onClick={copyNotes}>
              Copy notes
            </Button>
          </div>
          <dl className="space-y-2 font-prose text-[14px]">
            {findings.map((f) => (
              <div key={f.label} className="grid items-baseline gap-x-3 sm:grid-cols-[7rem_1fr]">
                <dt className="text-[12px] text-ink-muted">{f.label}</dt>
                <dd className="text-ink-cream-2">
                  {f.text}{" "}
                  <button
                    type="button"
                    className="cursor-pointer font-mono text-[12px] text-ink-signal-2 underline underline-offset-2"
                    aria-label={`Show evidence for ${f.label} at ${formatDuration(transcript[f.line]!.startSec)}`}
                    onClick={() => jump(f.line)}
                  >
                    {formatDuration(transcript[f.line]!.startSec)}
                  </button>
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <details ref={reader} open={!findings.length} className="border-t border-ink-rule pt-2">
        <summary className="cursor-pointer text-[13px] text-ink-cream-2">Full transcript</summary>
        <div className="my-3 flex items-center gap-2">
          <Input
            type="search"
            placeholder="Search transcript"
            aria-label="Search transcript"
            value={query}
            onChange={(e) => {
              setSelected(null);
              setQuery(e.target.value);
            }}
          />
          {needle && (
            <span role="status" className="shrink-0 text-[12px] text-ink-muted">
              {shown.length ? `${shown.length} of ${turns.length} turns` : "No matches"}
            </span>
          )}
        </div>
        <dl className="max-h-80 space-y-3 overflow-y-auto font-prose text-[15px] leading-relaxed">
          {shown.map((t) => (
            <div key={t.indices[0]} className="grid grid-cols-[4.5rem_1fr] items-baseline gap-2">
              <dt className="text-[13px] font-medium text-ink-cream-2">
                {t.speaker === "founder"
                  ? caller || speakerLabel(t.speaker)
                  : prospect || speakerLabel(t.speaker)}
              </dt>
              <dd className="col-start-1 row-start-2 self-start font-mono text-[11px] text-ink-muted">
                {formatDuration(t.startSec)}
              </dd>
              <dd
                className={cn(
                  "col-start-2 row-span-2 row-start-1",
                  t.speaker === "founder" ? "text-ink-muted" : "text-ink-cream",
                )}
              >
                {t.indices.map((id, i) => (
                  <span
                    key={id}
                    tabIndex={-1}
                    data-line={id}
                    className={cn(id === selected && "bg-ink-spend-2/20 text-ink-spend-2")}
                  >
                    {i ? " " : ""}
                    {transcript[id]!.text.trim()}
                  </span>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}
