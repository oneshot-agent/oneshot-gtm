/**
 * Audiences: the kinds of buyer one workspace sells to. `configForAudience`
 * is how every reader gets one: the workspace's config with that audience's
 * `who` as the ICP and its named offer as the only one, so nothing that
 * judges or writes to a person needs to know audiences exist.
 */
import {
  AUDIENCE_LIMITS,
  NAMED_OFFER_ID,
  type Audience,
  type AudienceFirmRule,
} from "@oneshot-gtm/shared-types";
import { namedOffersOf } from "./config.ts";

type AudienceConfig = { audiences?: unknown; offers?: unknown };

const flat = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** A list of titles, trimmed, repeats dropped. Null when it is not one, or breaks a limit. */
function titlesOf(raw: unknown, max: number): string[] | null {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const entry of raw) {
    const title = flat(entry);
    if (!title || title.length > AUDIENCE_LIMITS.title) return null;
    if (!out.some((t) => t.toLowerCase() === title.toLowerCase())) out.push(title);
  }
  return out.length <= max ? out : null;
}

function firmRuleOf(raw: unknown): AudienceFirmRule | undefined | string {
  if (raw == null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return "firm must be {with} or {without}";
  const rule = raw as Record<string, unknown>;
  const having = titlesOf(rule["with"], AUDIENCE_LIMITS.firmTitles);
  const lacking = titlesOf(rule["without"], AUDIENCE_LIMITS.firmTitles);
  if (!having || !lacking) {
    return `firm lists at most ${AUDIENCE_LIMITS.firmTitles} job titles`;
  }
  if (having.length > 0 && lacking.length > 0) return "firm takes `with` or `without`, not both";
  if (having.length > 0) return { with: having };
  if (lacking.length > 0) return { without: lacking };
  // Read as no rule, it would take every company.
  return "firm needs titles in `with` or `without`";
}

function parseAudience(
  raw: unknown,
  taken: ReadonlySet<string>,
  offerIds: ReadonlySet<string>,
): Audience | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "each entry is an audience";
  const a = raw as Record<string, unknown>;
  const id = flat(a["id"]);
  if (id.length > AUDIENCE_LIMITS.id || !NAMED_OFFER_ID.test(id)) {
    return `an id is lowercase letters, digits and hyphens, at most ${AUDIENCE_LIMITS.id} characters`;
  }
  if (taken.has(id)) return `the id ${id} is used twice`;
  const name = flat(a["name"]) || id;
  if (name.length > AUDIENCE_LIMITS.name) {
    return `${id}: name is at most ${AUDIENCE_LIMITS.name} characters`;
  }
  const who = typeof a["who"] === "string" ? a["who"].trim() : "";
  if (!who) return `${id} needs who`;
  if (who.length > AUDIENCE_LIMITS.who) {
    return `${id}: who is at most ${AUDIENCE_LIMITS.who} characters`;
  }
  const jobTitles = titlesOf(a["jobTitles"], AUDIENCE_LIMITS.jobTitles);
  if (!jobTitles) return `${id}: jobTitles lists at most ${AUDIENCE_LIMITS.jobTitles} job titles`;
  const firm = firmRuleOf(a["firm"]);
  if (typeof firm === "string") return `${id}: ${firm}`;
  if (a["angles"] != null && typeof a["angles"] !== "string") return `${id}: angles must be text`;
  const angles = typeof a["angles"] === "string" ? a["angles"].trim() : "";
  if (angles.length > AUDIENCE_LIMITS.angles) {
    return `${id}: angles is at most ${AUDIENCE_LIMITS.angles} characters`;
  }
  if (a["offerId"] != null && typeof a["offerId"] !== "string")
    return `${id}: offerId must be text`;
  const offerId = flat(a["offerId"]);
  if (offerId && !offerIds.has(offerId)) return `${id}: there is no named offer ${offerId}`;
  const share = a["share"];
  if (
    share != null &&
    !(typeof share === "number" && share > 0 && share <= AUDIENCE_LIMITS.share)
  ) {
    return `${id}: share is a number above 0, at most ${AUDIENCE_LIMITS.share}`;
  }
  return {
    id,
    name,
    who,
    ...(jobTitles.length > 0 ? { jobTitles } : {}),
    ...(firm ? { firm } : {}),
    ...(angles ? { angles } : {}),
    ...(offerId ? { offerId } : {}),
    ...(typeof share === "number" ? { share } : {}),
  };
}

/** The usable `audiences`, and what is wrong with each entry left out. */
export function parseAudiences(cfg: AudienceConfig): { audiences: Audience[]; errors: string[] } {
  if (cfg.audiences == null) return { audiences: [], errors: [] };
  if (!Array.isArray(cfg.audiences)) return { audiences: [], errors: ["must be a list"] };
  const offerIds = new Set(namedOffersOf(cfg).map((o) => o.id));
  const audiences: Audience[] = [];
  const errors: string[] = [];
  for (const raw of cfg.audiences) {
    const parsed = parseAudience(raw, new Set(audiences.map((a) => a.id)), offerIds);
    if (typeof parsed === "string") errors.push(parsed);
    else if (audiences.length === AUDIENCE_LIMITS.audiences) {
      errors.push(`at most ${AUDIENCE_LIMITS.audiences} audiences`);
      break;
    } else audiences.push(parsed);
  }
  return { audiences, errors };
}

/** The workspace's `audiences`, in order. A malformed entry is left out whole, as a named offer is. */
export function audiencesOf(cfg: AudienceConfig): Audience[] {
  return parseAudiences(cfg).audiences;
}

/** The audience a queue payload or draft target was put in; null for none. */
export function audienceIdOf(target: unknown): string | null {
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  const id = (target as Record<string, unknown>)["audience"];
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

/**
 * The config as it applies to one audience: its `who` for the ICP, and its
 * named offer alone when it has one. The same config, untouched, for no
 * audience or one that is gone. Applying it twice changes nothing more.
 */
export function configForAudience<T extends AudienceConfig>(cfg: T, audienceId: unknown): T {
  if (typeof audienceId !== "string" || !audienceId || cfg.audiences == null) return cfg;
  const audience = audiencesOf(cfg).find((a) => a.id === audienceId);
  if (!audience) return cfg;
  return {
    ...cfg,
    icpOneLiner: audience.who,
    ...(audience.offerId
      ? { offers: namedOffersOf(cfg).filter((o) => o.id === audience.offerId) }
      : {}),
  };
}

/** `configForAudience` for the audience this payload or draft target carries. */
export function configForTarget<T extends AudienceConfig>(cfg: T, target: unknown): T {
  return configForAudience(cfg, audienceIdOf(target));
}
