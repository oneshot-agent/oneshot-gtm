import type { CallBrief } from "@oneshot-gtm/shared-types";
import { useState } from "react";
import { humanizeFlag } from "../../lib/flagLabels.ts";
import { Button } from "../primitives/Button.tsx";

export function CallContext({ brief }: { brief: CallBrief }) {
  return (
    <dl className="space-y-2 font-prose text-[14px] [overflow-wrap:anywhere]">
      {brief.context?.map(({ label, text }) => (
        <div key={label + text} className="grid gap-x-4 sm:grid-cols-[8rem_1fr]">
          <dt className="text-[12px] text-ink-muted">{label}</dt>
          <dd className="whitespace-pre-line text-ink-cream-2">{text}</dd>
        </div>
      ))}
      {brief.proof && (
        <div>
          <dt className="text-[12px] text-ink-muted">From the product brief</dt>
          <dd>{brief.proof}</dd>
        </div>
      )}
      {brief.hypothesis && (
        <div className="border-t border-ink-rule pt-3">
          <dt className="text-[12px] text-ink-spend-2">Hypothesis to check</dt>
          <dd>{brief.hypothesis}</dd>
        </div>
      )}
    </dl>
  );
}

export function CallScript({
  brief,
  live,
  lastNote,
}: {
  brief: CallBrief;
  live: boolean;
  lastNote?: string | null | undefined;
}) {
  const [picked, setPicked] = useState<number | null>(null);
  const options = [
    ...brief.objections.map((o) => ({ label: o.objection, lines: [o.answer, o.followUp] })),
    ...(brief.gatekeeper ? [{ label: "Gatekeeper", lines: [brief.gatekeeper] }] : []),
    { label: "Voicemail", lines: [brief.voicemail] },
    ...(brief.questions.length > 1 ? [{ label: "Qualify", lines: brief.questions.slice(1) }] : []),
    ...(brief.close || brief.confirmation
      ? [{ label: "Close", lines: [brief.close, brief.confirmation] }]
      : []),
  ];
  const branch = picked == null ? null : options[picked];
  const cue = "mt-1 mb-3 text-[13px] italic text-ink-receipt-2";
  const spoken = "space-y-2 font-prose text-[17px] leading-[1.5] text-ink-cream sm:text-[18px]";
  const choices = (
    <div className="flex flex-wrap gap-1.5" aria-label="Conversation paths" role="group">
      {options.map((o, i) => (
        <Button
          key={o.label}
          size="sm"
          className="h-auto min-h-8 py-1 text-left focus-visible:ring-2"
          variant={i === picked ? "primary" : i < brief.objections.length ? "secondary" : "ghost"}
          aria-pressed={i === picked}
          onClick={() => setPicked(i === picked ? null : i)}
        >
          {o.label}
        </Button>
      ))}
    </div>
  );
  const highlight =
    brief.context?.find((c) => c.label.includes("reply")) ??
    (lastNote
      ? { label: "Last call", text: lastNote }
      : brief.context?.find((c) =>
          ["Last email sent", "Company", "Fit assessment", "Research angle"].includes(c.label),
        ));
  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      {!live && (highlight || brief.objective) && (
        <div className="space-y-1 border-l-2 border-ink-rule-2 pl-3 font-prose text-[14px] text-ink-cream-2">
          {highlight && (
            <p className="line-clamp-2">
              <span className="mr-2 text-[12px] text-ink-muted">{highlight.label}</span>
              {highlight.text}
            </p>
          )}
          {brief.objective && (
            <p>
              <span className="mr-2 text-[12px] text-ink-muted">Goal</span>
              {brief.objective}
            </p>
          )}
        </div>
      )}
      {!live && !!brief.flags?.length && (
        <div className="text-[12px] text-ink-spend-2">
          Check the wording: {brief.flags.map(humanizeFlag).join(", ")}
        </div>
      )}
      {live && choices}
      {branch ? (
        <div aria-live="polite">
          <div className="mb-2 flex items-center justify-between gap-2 text-[13px] text-ink-muted">
            {branch.label}
            <Button size="sm" variant="ghost" onClick={() => setPicked(null)}>
              Back to opening
            </Button>
          </div>
          {branch.lines.map(
            (line, i) =>
              line && (
                <div key={line}>
                  <p className={spoken}>{line}</p>
                  {branch.lines[i + 1] && <p className={cue}>Pause and listen</p>}
                </div>
              ),
          )}
        </div>
      ) : (
        <div>
          <p className={spoken}>{brief.opener}</p>
          <p className={cue}>Pause for permission</p>
          <div className={spoken}>
            {[brief.relevance, brief.problem, brief.offer, brief.questions[0]].map(
              (line) => line && <p key={line}>{line}</p>,
            )}
          </div>
          <p className={cue}>Listen for what they do today</p>
        </div>
      )}
      {!live && choices}
    </div>
  );
}
