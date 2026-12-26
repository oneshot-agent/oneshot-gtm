import { callTechniqueLabel, type CallBrief } from "@oneshot-gtm/shared-types";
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

/**
 * What to know before dialling: who decides, the one question to ask first,
 * and what the offer rests on, with the facts the research shows apart from
 * what is only assumed. Nothing when the brief has none of it.
 */
export function BeforeDial({
  brief,
  who,
}: {
  brief: CallBrief;
  who: { name: string | null; title: string | null; company: string | null };
}) {
  const offer = brief.offerSnapshot;
  const decisionMaker = [who.name, who.title, who.company]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" · ");
  const discovery = brief.discovery ?? brief.questions[0];
  // Only evidence checked against the research is listed as fact (`CallBrief.facts`).
  const facts = brief.facts ?? [];
  const hypotheses = [
    ...(offer?.hypotheses ?? []),
    ...(offer?.stall ? [`May have stalled: ${offer.stall}`] : []),
    ...(offer?.value ? [`Could recover: ${offer.value}`] : []),
  ];
  if (!decisionMaker && !discovery && facts.length === 0 && hypotheses.length === 0) return null;
  const label = "mr-2 text-[12px] text-ink-muted";
  const list = "list-disc space-y-0.5 pl-4";
  return (
    <section
      aria-label="Before you dial"
      className="space-y-1.5 border-l-2 border-ink-rule-2 pl-3 font-prose text-[14px] text-ink-cream-2 [overflow-wrap:anywhere]"
    >
      {decisionMaker && (
        <p>
          <span className={label}>Decision maker</span>
          {decisionMaker}
        </p>
      )}
      {discovery && (
        <p className="text-ink-cream">
          <span className={label}>Ask first</span>
          {discovery}
        </p>
      )}
      {facts.length > 0 && (
        <div>
          <p className="text-[12px] text-ink-muted">Facts</p>
          <ul className={list} aria-label="Facts">
            {facts.map((fact) => (
              <li key={fact}>{fact}</li>
            ))}
          </ul>
        </div>
      )}
      {hypotheses.length > 0 && (
        <div>
          <p className="text-[12px] text-ink-spend-2">Hypotheses to test</p>
          <ul className={list} aria-label="Hypotheses">
            {hypotheses.map((hypothesis) => (
              <li key={hypothesis}>{hypothesis}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

interface BranchLine {
  text: string;
  cueAfter?: string;
}

export function CallScript({
  brief,
  live,
  lastNote,
  prospectFirstName,
  hideTechnique = false,
}: {
  brief: CallBrief;
  live: boolean;
  lastNote?: string | null | undefined;
  prospectFirstName?: string | null | undefined;
  hideTechnique?: boolean;
}) {
  const [picked, setPicked] = useState<number | null>(null);
  const technique = brief.technique;
  const hasWarmReply = Boolean(brief.context?.some((c) => c.label.includes("reply")));
  const directCloseInMain =
    Boolean(brief.close) && technique != null && technique !== "pbo" && !hasWarmReply;
  const firstQuestionInMain = !directCloseInMain && Boolean(brief.questions[0]);
  const qualifyQuestions = firstQuestionInMain ? brief.questions.slice(1) : brief.questions;

  const closeLines: BranchLine[] = [];
  if (brief.close) {
    closeLines.push({
      text: brief.close,
      ...(brief.confirmation
        ? { cueAfter: "Check your calendar and offer 2–3 slots in their time zone" }
        : {}),
    });
  }
  if (brief.confirmation) {
    closeLines.push({
      text: brief.confirmation,
      ...(brief.postBookQuestion ? { cueAfter: "Once agreed, ask before hanging up" } : {}),
    });
  }
  if (brief.postBookQuestion) {
    closeLines.push({ text: brief.postBookQuestion });
  }

  const options: Array<{ label: string; lines: BranchLine[] }> = [
    ...brief.objections.map((o) => ({
      label: o.objection,
      lines: [
        { text: o.answer, ...(o.followUp ? { cueAfter: "Pause and listen" } : {}) },
        ...(o.followUp ? [{ text: o.followUp }] : []),
      ],
    })),
    ...(brief.gatekeeper ? [{ label: "Gatekeeper", lines: [{ text: brief.gatekeeper }] }] : []),
    { label: "Voicemail", lines: [{ text: brief.voicemail }] },
    ...(qualifyQuestions.length > 0
      ? [
          {
            label: "Qualify",
            lines: qualifyQuestions.map(
              (q, idx): BranchLine =>
                idx < qualifyQuestions.length - 1
                  ? { text: q, cueAfter: "Pause and listen" }
                  : { text: q },
            ),
          },
        ]
      : []),
    ...(closeLines.length > 0 ? [{ label: "Close", lines: closeLines }] : []),
    ...(brief.ifConfirmed ? [{ label: "They confirm", lines: [{ text: brief.ifConfirmed }] }] : []),
    ...(brief.exit ? [{ label: "Not a problem", lines: [{ text: brief.exit }] }] : []),
    ...(brief.pricing ? [{ label: "Price", lines: [{ text: brief.pricing }] }] : []),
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

  const openerCue =
    technique === "question"
      ? "Listen for their answer"
      : technique === "context" || technique === "value"
        ? "Pause briefly"
        : "Pause for permission";

  const pitchLines = [
    brief.background,
    brief.relevance,
    brief.problem,
    brief.offer,
    directCloseInMain ? brief.close : brief.questions[0],
  ].filter((line): line is string => Boolean(line));

  const closingCue = directCloseInMain
    ? "Pause for their reaction"
    : technique === "question"
      ? "Pause and follow their thread"
      : "Listen for what they do today";

  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      {!live && (highlight || brief.objective || (technique && !hideTechnique)) && (
        <div className="space-y-1 border-l-2 border-ink-rule-2 pl-3 font-prose text-[14px] text-ink-cream-2">
          {technique && !hideTechnique && (
            <p className="font-mono text-[11px] text-ink-muted">
              Technique · <span className="text-ink-cream">{callTechniqueLabel(technique)}</span>
            </p>
          )}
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
          {branch.lines.map((line) => (
            <div key={line.text}>
              <p className={spoken}>{line.text}</p>
              {line.cueAfter && <p className={cue}>{line.cueAfter}</p>}
            </div>
          ))}
        </div>
      ) : (
        <div>
          {!hasWarmReply &&
            prospectFirstName &&
            (technique === "dos" || technique === "callout") && (
              <p className={cue}>Confirm name first: &ldquo;Hey {prospectFirstName}?&rdquo;</p>
            )}
          <p className={spoken}>{brief.opener}</p>
          <p className={cue}>{openerCue}</p>
          {brief.interrupt && (
            <>
              <p className={spoken}>{brief.interrupt}</p>
              <p className={cue}>Pause for their answer</p>
            </>
          )}
          {brief.contract && (
            <>
              <p className={spoken}>{brief.contract}</p>
              <p className={cue}>Quick beat, then pitch</p>
            </>
          )}
          {brief.discovery && (
            <>
              <p className={spoken}>{brief.discovery}</p>
              <p className={cue}>Listen: do they have the problem, or not?</p>
            </>
          )}
          <div className={spoken}>
            {pitchLines.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
          <p className={cue}>{closingCue}</p>
        </div>
      )}
      {!live && choices}
    </div>
  );
}
