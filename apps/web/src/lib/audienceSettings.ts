import { AUDIENCE_LIMITS, type Audience, type SetupRequest } from "@oneshot-gtm/shared-types";

/** One audience as the form holds it: lists as comma-separated text, numbers as text. */
export interface AudienceDraft {
  /** Set once saved, and kept when the name changes: queue rows refer to it. */
  id: string;
  name: string;
  who: string;
  jobTitles: string;
  rule: "any" | "with" | "without";
  firmTitles: string;
  angles: string;
  offerId: string;
  share: string;
}

/** The section's draft, flattened to one primitive as `useConfigSection` keeps it. */
export type AudienceSectionValues = { audiences: string };

export const NEW_AUDIENCE: AudienceDraft = {
  id: "",
  name: "",
  who: "",
  jobTitles: "",
  rule: "any",
  firmTitles: "",
  angles: "",
  offerId: "",
  share: "1",
};

const titles = (text: string): string[] =>
  text
    .split(/[,\n]/)
    .map((t) => t.trim())
    .filter(Boolean);

export function audienceDrafts(values: AudienceSectionValues): AudienceDraft[] {
  return JSON.parse(values.audiences) as AudienceDraft[];
}

export function audienceValues(drafts: readonly AudienceDraft[]): AudienceSectionValues {
  return { audiences: JSON.stringify(drafts) };
}

export function audienceSectionValues(cfg: { audiences?: Audience[] }): AudienceSectionValues {
  return audienceValues(
    (cfg.audiences ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      who: a.who,
      jobTitles: (a.jobTitles ?? []).join(", "),
      rule: a.firm?.with ? "with" : a.firm?.without ? "without" : "any",
      firmTitles: (a.firm?.with ?? a.firm?.without ?? []).join(", "),
      angles: a.angles ?? "",
      offerId: a.offerId ?? "",
      share: String(a.share ?? 1),
    })),
  );
}

/** A slug of the name that no other audience has. */
function idFor(name: string, taken: ReadonlySet<string>): string {
  const words = name.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const base = words.join("-").slice(0, AUDIENCE_LIMITS.id - 3) || "audience";
  const slug = base.endsWith("-") ? base.slice(0, -1) : base;
  let id = slug;
  for (let n = 2; taken.has(id); n++) id = `${slug}-${n}`;
  return id;
}

export function audienceSectionRequest(values: AudienceSectionValues): SetupRequest {
  const drafts = audienceDrafts(values);
  const taken = new Set(drafts.map((d) => d.id).filter(Boolean));
  const audiences: Audience[] = [];
  for (const d of drafts) {
    const id = d.id || idFor(d.name, taken);
    taken.add(id);
    const audience: Audience = { id, name: d.name.trim(), who: d.who.trim() };
    const wanted = titles(d.jobTitles);
    if (wanted.length > 0) audience.jobTitles = wanted;
    if (d.rule !== "any") audience.firm = { [d.rule]: titles(d.firmTitles) };
    if (d.angles.trim()) audience.angles = d.angles.trim();
    if (d.offerId) audience.offerId = d.offerId;
    if (Number(d.share) !== 1) audience.share = Number(d.share);
    audiences.push(audience);
  }
  return { audiences };
}

/** What stops this audience from being saved; null when nothing does. */
export function audienceError(d: AudienceDraft): string | null {
  if (!d.name.trim()) return "Give it a name.";
  if (!d.who.trim()) return "Describe who it is.";
  if (titles(d.jobTitles).length > AUDIENCE_LIMITS.jobTitles)
    return `List at most ${AUDIENCE_LIMITS.jobTitles} titles to look for.`;
  if (d.rule !== "any") {
    const n = titles(d.firmTitles).length;
    if (n === 0) return "List the titles the company rule checks.";
    if (n > AUDIENCE_LIMITS.firmTitles)
      return `The company rule checks at most ${AUDIENCE_LIMITS.firmTitles} titles.`;
  }
  const share = Number(d.share);
  if (!d.share.trim() || !(share > 0) || share > AUDIENCE_LIMITS.share)
    return `Share is a number above 0, at most ${AUDIENCE_LIMITS.share}.`;
  return null;
}

export function audienceSectionErrors(
  values: AudienceSectionValues,
): Partial<Record<keyof AudienceSectionValues, string | null>> {
  for (const d of audienceDrafts(values)) {
    const error = audienceError(d);
    if (error) return { audiences: `${d.name.trim() || "New audience"}: ${error}` };
  }
  return {};
}

/** An audience no company can reach, because one before it takes every company; null when none. */
export function unreachable(drafts: readonly AudienceDraft[], index: number): string | null {
  const before = drafts.slice(0, index).find((d) => d.rule === "any");
  return before
    ? `Nobody lands here: ${before.name.trim() || "the audience above"} takes every company first.`
    : null;
}

/** "33%" for each audience, of the day's first messages when all have people waiting. */
export function sharePercent(drafts: readonly AudienceDraft[], index: number): string | null {
  const shares = drafts.map((d) => Number(d.share));
  if (shares.some((s) => !(s > 0))) return null;
  const total = shares.reduce((a, b) => a + b, 0);
  return `${Math.round((shares[index]! / total) * 100)}%`;
}
