import { NAMED_OFFER_BODY_FIELDS, type LearningProposalView } from "@oneshot-gtm/shared-types";

/** How a revised named offer (learning kind `offer`) reads on the review card. */

const LABELS: Record<(typeof NAMED_OFFER_BODY_FIELDS)[number], string> = {
  problem: "Problem",
  question: "Question",
  work: "Work",
  verify: "Verify",
  audience: "Audience",
};

const field = (value: unknown, key: string): string => {
  const v = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : null;
  return typeof v === "string" ? v.trim() : "";
};

/** The offer's name as it was when the revision was proposed, else its id. */
export function offerName(p: LearningProposalView): string | null {
  return field(p.current, "name") || p.scope.offerId || null;
}

export function offerLines(value: unknown): string[] {
  return NAMED_OFFER_BODY_FIELDS.filter((f) => field(value, f)).map(
    (f) => `${LABELS[f]}: ${field(value, f)}`,
  );
}

/** Each field the revision changes, old → new. A field it leaves alone is not listed. */
export function offerChangedLines(current: unknown, proposed: unknown): string[] {
  return NAMED_OFFER_BODY_FIELDS.filter((f) => field(current, f) !== field(proposed, f)).map(
    (f) => `${LABELS[f]}: ${field(current, f) || "(none)"} → ${field(proposed, f) || "(none)"}`,
  );
}
