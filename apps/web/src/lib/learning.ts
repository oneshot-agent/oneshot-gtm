import type { LearningKind, LearningProposalView } from "@oneshot-gtm/shared-types";
import { offerChangedLines, offerLines, offerName } from "./learningOffer.ts";

/** Pure helpers for the learning review card, kept out of the component so they can be unit-tested. */

export const LEARNING_KINDS: ReadonlyArray<{ kind: LearningKind; label: string }> = [
  { kind: "preference", label: "Writing" },
  { kind: "prospect_angle", label: "Prospect angle" },
  { kind: "campaign_angle", label: "Campaign angles" },
  { kind: "icp", label: "ICP" },
  { kind: "offer", label: "Offer" },
];

export function learningKindLabel(kind: LearningKind): string {
  return LEARNING_KINDS.find((k) => k.kind === kind)?.label ?? kind;
}

export function isLearningKind(v: unknown): v is LearningKind {
  return typeof v === "string" && LEARNING_KINDS.some((k) => k.kind === v);
}

/** A proposal's headline, by kind. */
export function proposalTitle(p: LearningProposalView): string {
  switch (p.kind) {
    case "icp":
      return "Proposed ICP rewrite";
    case "preference":
      return `Proposed writing preference${scopeSuffix(p)}`;
    case "prospect_angle":
      return `Proposed angle revision${p.scope.prospectId != null ? ` · prospect #${p.scope.prospectId}` : ""}`;
    case "campaign_angle":
      return `Proposed angle changes${p.scope.playName ? ` · ${p.scope.playName}` : ""}`;
    case "offer":
      return `Proposed offer revision${offerName(p) ? ` · ${offerName(p)}` : ""}`;
  }
}

function scopeSuffix(p: LearningProposalView): string {
  const parts = [
    p.scope.channel === "email" ? "email" : p.scope.channel === "linkedin" ? "LinkedIn" : null,
    p.scope.stage === "first_touch"
      ? "first touches"
      : p.scope.stage === "follow_up"
        ? "follow-ups"
        : p.scope.stage === "reply"
          ? "replies"
          : null,
  ].filter((x): x is string => !!x);
  return parts.length ? ` · ${parts.join(" ")}` : " · all channels";
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The one text field the founder may edit before approving, and its current content. */
export function editableText(p: LearningProposalView): { label: string; value: string } {
  switch (p.kind) {
    case "icp":
      return { label: "ICP one-liner", value: text(p.proposed) };
    case "preference":
      return { label: "Instruction", value: text(asRecord(p.proposed)?.["instruction"]) };
    case "prospect_angle":
      return { label: "Hook", value: text(asRecord(p.proposed)?.["hook"]) };
    case "campaign_angle":
      return { label: "Angles (`//`-separated)", value: text(asRecord(p.proposed)?.["edge"]) };
    case "offer":
      // Approved as proposed or dismissed: an offer is reworded in the config's `offers`.
      return { label: "", value: "" };
  }
}

/** The approve body carrying an edit, shaped per kind. */
export function editedValue(p: LearningProposalView, edited: string): unknown {
  switch (p.kind) {
    case "icp":
      return edited;
    case "preference":
      return { instruction: edited };
    case "prospect_angle":
      return { hook: edited };
    case "campaign_angle":
      return { edge: edited };
    case "offer":
      return undefined;
  }
}

/** Lines summarising a current or proposed value, by kind. */
export function valueLines(kind: LearningKind, value: unknown): string[] {
  if (value == null) return [];
  const r = asRecord(value);
  switch (kind) {
    case "icp":
      return text(value) ? [text(value)] : [];
    case "preference":
      return text(r?.["instruction"]) ? [text(r?.["instruction"])] : [];
    case "prospect_angle": {
      const json = text(r?.["angleJson"]);
      const angle = json ? asRecord(safeParse(json)) : r;
      const out: string[] = [];
      if (text(angle?.["hook"])) out.push(`Hook: ${text(angle?.["hook"])}`);
      if (text(angle?.["nextStep"])) out.push(`Next step: ${text(angle?.["nextStep"])}`);
      const doNotSay = angle?.["doNotSay"];
      if (Array.isArray(doNotSay) && doNotSay.length)
        out.push(`Do not say: ${doNotSay.filter((x) => typeof x === "string").join("; ")}`);
      return out;
    }
    case "campaign_angle":
      return splitEdge(text(r?.["edge"]));
    case "offer":
      return offerLines(value);
  }
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function splitEdge(edge: string): string[] {
  return edge
    .split("//")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The row's tag: a short kind word and the scope as the founder knows it. */
export function kindTag(p: LearningProposalView): { kind: string; scope: string | null } {
  switch (p.kind) {
    case "icp":
      return { kind: "ICP", scope: null };
    case "preference":
      return { kind: "Writing", scope: scopeSuffix(p).replace(/^ · /, "") || null };
    case "prospect_angle":
      return {
        kind: "Angle",
        scope: p.scopeLabel ?? (p.scope.prospectId != null ? `#${p.scope.prospectId}` : null),
      };
    case "campaign_angle":
      return { kind: "Campaign", scope: p.scopeLabel ?? p.scope.playName ?? null };
    case "offer":
      return { kind: "Offer", scope: offerName(p) };
  }
}

/** Angles added, retired and kept between two `//`-separated edges. */
export function angleDiff(
  currentEdge: string,
  proposedEdge: string,
): { added: string[]; removed: string[]; kept: string[] } {
  const before = splitEdge(currentEdge);
  const after = splitEdge(proposedEdge);
  return {
    added: after.filter((a) => !before.includes(a)),
    removed: before.filter((b) => !after.includes(b)),
    kept: after.filter((a) => before.includes(a)),
  };
}

/**
 * The headline: only what changes. A prospect angle shows the fields that
 * differ from the active angle; a campaign angle shows additions and
 * retirements; the ICP one-liner and a writing preference are the value.
 */
export function changedLines(p: LearningProposalView): string[] {
  const value = p.decided ?? p.proposed;
  switch (p.kind) {
    case "icp":
    case "preference":
      return valueLines(p.kind, value);
    case "prospect_angle": {
      const before = new Set(valueLines(p.kind, p.current));
      const after = valueLines(p.kind, value);
      const changed = after.filter((line) => !before.has(line));
      return changed.length ? changed : after;
    }
    case "campaign_angle": {
      const diff = angleDiff(text(asRecord(p.current)?.["edge"]), text(asRecord(value)?.["edge"]));
      const lines = [...diff.added.map((a) => `+ ${a}`), ...diff.removed.map((r) => `− ${r}`)];
      // A reorder keeps the set: show it whole rather than an empty headline.
      return lines.length ? lines : valueLines(p.kind, value);
    }
    case "offer":
      return offerChangedLines(p.current, value);
  }
}

/** What the proposal was learned from, in one line. */
export function whyLine(p: LearningProposalView): string {
  const notes = [p.evidenceSummary.trim()];
  if (p.legacy) notes.push("learned before review existed");
  if (p.kind === "campaign_angle") notes.push("hypothesis");
  // The rule is shared; a LinkedIn message behind it is shown only on its own account (#1040).
  const withheld = p.evidence.withheld ?? 0;
  if (withheld > 0)
    notes.push(
      `${withheld} LinkedIn ${withheld === 1 ? "example is" : "examples are"} shown only to the member who connected the account`,
    );
  return notes.filter(Boolean).join(" · ");
}
