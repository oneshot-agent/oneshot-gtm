/**
 * Select one `//`-separated `yourEdge` angle before drafting so the writing
 * model does not repeatedly choose the easiest angle. Cache the classifier's
 * choice per (prospect, edge) across regenerations. A single angle passes
 * through unchanged without a classifier call.
 *
 * Classifier errors, invalid answers, and missing cache methods fall back to
 * a stable per-prospect hash. Selection never blocks a draft.
 */
import { createHash } from "node:crypto";
import {
  angleTextKey,
  demoDayOf,
  describeDemoDay,
  getLedger,
  configForTarget,
  loadConfig,
  logEvent,
  overlayOfferAngles,
  productBriefText,
  resolveTriggerOverlay,
} from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import { slopFlags } from "./_lib.ts";

/** Re-exported so play/server code keys angles the way the ledger does (ledger-drafts.ts). */
export { angleTextKey };

export const ANGLE_SEPARATOR = "//";
/** Cache namespace inside `product_research_cache`. A keyed JSON cache with a TTL read, which is exactly what a verdict needs. */
const CACHE_PREFIX = "angle-choice:";
/** A verdict outlives any cadence; the edge text changing is the real invalidation (it's in the key). */
const CACHE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const CLASSIFIER_MAX_TOKENS = 120;

/** The two field names an edge travels under. `hiring-signal` says `yourClaim`. */
export const EDGE_FIELDS = ["yourEdge", "yourClaim"] as const;
export type EdgeField = (typeof EDGE_FIELDS)[number];

/** Split an edge into its angles: trimmed, empties dropped. A plain edge is one angle. */
export function splitEdgeAngles(edge: string | null | undefined): string[] {
  if (!edge) return [];
  return edge
    .split(ANGLE_SEPARATOR)
    .map((a) => a.trim())
    .filter((a) => a.length > 0);
}

/** Which edge field this target carries, if any. */
export function edgeFieldOf(target: object): EdgeField | null {
  for (const key of EDGE_FIELDS) {
    const v = (target as Record<string, unknown>)[key];
    if (typeof v === "string" && v.trim().length > 0) return key;
  }
  return null;
}

/**
 * Stable 32-bit string hash: same construction as `admissionSlot`. Callers
 * that bucket prospects with it salt the input so buckets stay independent.
 */
export function hash32(s: string): number {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** Short stable key for an edge's text, so a rewritten edge is a different cache entry. */
export function edgeKey(edge: string): string {
  return hash32(edge.trim()).toString(36);
}

/**
 * Fingerprint of the positioning a draft's angle was chosen under: product,
 * brief, ICP and the edge text. A stored `DraftAngle` whose fingerprint no
 * longer matches is stale: rotate re-seeds its pool and regenerate re-selects.
 * Lives here (not in the server's rotate module) so the drain can stamp the
 * same value on the drafts it persists.
 */
export function positioningFingerprint(edge: string, target?: unknown): string {
  const cfg = configForTarget(loadConfig(), target);
  const positioning = {
    product: cfg.productOneLiner,
    brief: productBriefText(cfg),
    icp: cfg.icpOneLiner,
    edge,
  };
  return createHash("sha256").update(JSON.stringify(positioning)).digest("hex");
}

/** Deterministic fallback pick: the prospect's hash spread across the angles not excluded. */
export function hashPick(prospectKey: string, count: number, excludeIndex: number | null): number {
  const candidates = Array.from({ length: count }, (_, i) => i).filter((i) => i !== excludeIndex);
  if (candidates.length === 0) return 0;
  return candidates[hash32(prospectKey.trim().toLowerCase()) % candidates.length]!;
}

/**
 * How a trigger's multi-angle edge is resolved per prospect. `fit` (the
 * default) asks the classifier which angle suits the person: good for
 * sending, but it sends each angle to a different kind of reader, so the
 * angles' outcomes can't be compared. `arm` gives every prospect one angle
 * by an even, stable hash of their email, so each angle reaches a like-for-
 * like share of the same finder's traffic: a controlled comparison.
 */
export type AngleAssignment = "fit" | "arm";

/** The assignment a (trigger-overlaid) target opts into; anything but `arm` is `fit`. */
export function angleAssignmentOf(target: object): AngleAssignment {
  return (target as { angleAssignment?: unknown }).angleAssignment === "arm" ? "arm" : "fit";
}

/** Salt so the angle arm is independent of every other per-prospect hash (format arm, admission slot, fit fallback). */
const ANGLE_ARM_SALT = "angle-arm:";

/**
 * murmur3's 32-bit finalizer. `hash32` is a polynomial hash, so a salt prefix
 * only shifts it by a length-dependent constant and two salted splits of the
 * same email stay correlated; this mix makes the salted buckets independent.
 */
export function mix32(h: number): number {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

/**
 * The prospect's arm: an index into an edge of `count` angles, the same for
 * the same email every time. Salted and mixed, so it is independent of the
 * first-touch format arm and the fit fallback hash, and the two tests can
 * run on one trigger without confounding.
 */
export function angleArmIndex(prospectKey: string, count: number): number {
  if (count <= 1) return 0;
  const bucket = mix32(hash32(ANGLE_ARM_SALT + prospectKey.trim().toLowerCase())) / 2 ** 32;
  return Math.min(count - 1, Math.floor(bucket * count));
}

export interface AngleSelection {
  /** 0-based index into `splitEdgeAngles(edge)`. */
  index: number;
  angle: string;
  count: number;
  /** `reused`: a follow-up whose sequence had used every angle took the least recently used one. */
  method: "single" | "cached" | "classifier" | "hash" | "arm" | "reused";
  /**
   * Follow-ups only: the pick is the intro's own angle. The arm split, or a
   * rotation that ran out of other angles. Callers must not present it as new.
   */
  sameAsIntro?: boolean;
  /**
   * Follow-ups only: an earlier step of the sequence already made this angle,
   * the 0-based index of the last one that did. Callers must not present it
   * as new.
   */
  usedAtStep?: number;
  /** Follow-ups only: `offer` when the pool was the sequence offer's own angles. */
  origin?: "configured" | "offer";
}

export interface SelectAngleInput {
  edge: string;
  /** Stable identity for the prospect. The email, lowercased by the callee. */
  prospectKey: string;
  /** What the classifier judges fit from: the person, not just the trigger's signal. */
  description: string;
  /** The intro's index, when choosing for a follow-up. */
  excludeIndex?: number | null;
  playName?: string;
  /**
   * A time-dependent fact the pick depends on (see `angleCacheContext`), so a
   * pick made before a demo day passed is not replayed after it. Absent → the
   * cache key is unchanged.
   */
  cacheContext?: string;
  /** `arm` → the even per-prospect split, no classifier call. Absent / `fit` → unchanged. */
  assignment?: AngleAssignment;
}

function cacheKeyFor(input: SelectAngleInput, excludeIndex: number | null): string {
  const who = input.prospectKey.trim().toLowerCase();
  const context = input.cacheContext ? `:${input.cacheContext}` : "";
  return `${CACHE_PREFIX}${who}:${edgeKey(input.edge)}:${excludeIndex ?? "-"}${context}`;
}

/** The part of the classifier's input that changes with the calendar, as a cache-key suffix. */
export function angleCacheContext(target: object, now: Date = new Date()): string | undefined {
  const demoDay = demoDayOf(target, now);
  return demoDay ? `demo-day-${demoDay.status.replace(" ", "-")}` : undefined;
}

/** Ledger reads/writes are best-effort: test doubles and older ledgers may lack them. */
function readCached(key: string): number | null {
  try {
    const raw = getLedger().getProductResearchCache(key, CACHE_MAX_AGE_MS);
    if (!raw) return null;
    const parsed = tryParseJsonObject<{ index?: unknown }>(raw, {});
    return typeof parsed.index === "number" ? parsed.index : null;
  } catch {
    return null;
  }
}
function writeCached(key: string, index: number, method: string): void {
  try {
    getLedger().setProductResearchCache(key, JSON.stringify({ index, method }));
  } catch {
    /* fail open */
  }
}

/**
 * Pick the angle for this prospect. Never throws; never returns an index the
 * caller can't use.
 */
export async function selectAngle(input: SelectAngleInput): Promise<AngleSelection> {
  const angles = splitEdgeAngles(input.edge);
  if (angles.length === 0) return { index: 0, angle: "", count: 0, method: "single" };
  if (angles.length === 1) return { index: 0, angle: angles[0]!, count: 1, method: "single" };

  const exclude =
    input.excludeIndex != null && input.excludeIndex >= 0 && input.excludeIndex < angles.length
      ? input.excludeIndex
      : null;
  // Arm split: deterministic, so nothing is cached and no model is asked.
  // An excluded arm (a caller rotating away from it) is not an arm pick any
  // more; that case falls through to the fit path below.
  if (input.assignment === "arm") {
    const arm = angleArmIndex(input.prospectKey, angles.length);
    if (arm !== exclude) {
      return { index: arm, angle: angles[arm]!, count: angles.length, method: "arm" };
    }
  }
  const key = cacheKeyFor(input, exclude);
  const cached = readCached(key);
  if (cached != null && cached >= 0 && cached < angles.length && cached !== exclude) {
    return { index: cached, angle: angles[cached]!, count: angles.length, method: "cached" };
  }

  let index: number | null = null;
  try {
    index = await classify(angles, input.description, exclude);
  } catch (err) {
    logEvent(
      "angle.select_failed",
      { play: input.playName ?? null, message_120: ((err as Error).message ?? "").slice(0, 120) },
      "warn",
    );
  }
  const method: AngleSelection["method"] = index == null ? "hash" : "classifier";
  if (index == null) index = hashPick(input.prospectKey, angles.length, exclude);
  writeCached(key, index, method);
  return { index, angle: angles[index]!, count: angles.length, method };
}

/** One tiny call: the angles, the prospect, an index back. Anything unusable → null. */
async function classify(
  angles: string[],
  description: string,
  exclude: number | null,
): Promise<number | null> {
  const system = loadPrompt("angle-select");
  const user = [
    "ANGLES:",
    ...angles.map((a, i) => `${i + 1}. ${a}`),
    "",
    "PROSPECT:",
    description.trim() || "(nothing known beyond name and email)",
    ...(exclude != null ? ["", `EXCLUDE: ${exclude + 1} (already used in the first email)`] : []),
  ].join("\n");
  const res = await complete({
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0,
    maxTokens: CLASSIFIER_MAX_TOKENS,
  });
  const parsed = tryParseJsonObject<{ index?: unknown }>(res.content, {});
  const n = typeof parsed.index === "number" ? parsed.index : Number(parsed.index);
  if (!Number.isInteger(n)) return null;
  const idx = n - 1;
  if (idx < 0 || idx >= angles.length || idx === exclude) return null;
  return idx;
}

/** Keys that are identifiers, URLs, or the edge itself, not evidence of who the prospect is. */
const NOT_EVIDENCE = new Set<string>([
  // The finder's originals once research corrected the row: a stale title is
  // never evidence again.
  "titleAtFinder",
  "companyAtFinder",
  "companyDomainAtFinder",
  ...EDGE_FIELDS,
  "email",
  "phone",
  "name",
  "linkedinUrl",
  "launchUrl",
  "eventUrl",
  "evidenceUrl",
  "url",
  "sourceProfileUrl",
  "dedupeKey",
  "icpVerdictReason",
  // Our own summaries of the row. Never evidence for a classifier (#592).
  "fitReason",
  // The prospect offers written for the row: our output, not who they are.
  "offer",
  "offerCandidates",
  "offerSkip",
  "fitReasonSource",
  // Provenance of a row moved in from another workspace (queue-portable.ts).
  "movedFrom",
  // Postal data: identifying, never a fit signal.
  "address",
  "postalCode",
  "businessAddress",
  "founderEmail",
  "emailOverride",
  // Stamped month; the computed demoDay line says whether it has passed.
  "demoDayMonth",
  // list-page: people the source page names (context for a human, not fit).
  "listContact",
  // Where the row's name came from (a website team page): provenance, not fit.
  "nameSource",
  "nameSourceNote",
]);

/**
 * The PROSPECT block the classifier judges from: built generically from the
 * target's short string fields (company, product one-liner, title, bio, event,
 * repo, stack, cohort…) so every play gets the person, not only its trigger
 * signal, without each play def naming its fields. Optionally the head of the
 * dossier `prepare` assembled.
 */
export function describeTargetForAngle(target: object, dossier?: string | null): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(target as Record<string, unknown>)) {
    if (NOT_EVIDENCE.has(k) || /url$/i.test(k)) continue;
    if (typeof v !== "string") continue;
    const val = v.replace(/\s+/g, " ").trim();
    if (!val || val.length > 240) continue;
    lines.push(`${k}: ${val}`);
  }
  // Computed at the moment of the pick, never read from a stored string: a
  // routing clause like "demo day on the calendar" can only key on it if it
  // is current.
  const demoDay = demoDayOf(target);
  if (demoDay) lines.push(`demoDay: ${describeDemoDay(demoDay)}`);
  const head = dossier?.replace(/\s+/g, " ").trim();
  if (head) lines.push(`research: ${head.slice(0, 600)}`);
  return lines.join("\n");
}

/** A shallow copy of the target with its edge field replaced by the single chosen angle. */
export function withSelectedAngle<T>(target: T, field: EdgeField, angle: string): T {
  return { ...(target as object), [field]: angle } as T;
}

/**
 * The angle a follow-up should be built on: a different one from every
 * earlier step's, chosen from the trigger's CURRENT edge. Null (and therefore
 * no block) when the play's sent row carries no multi-angle edge, or the
 * ledger can't answer (test doubles, older rows).
 */
export async function followUpEdgeAngle(
  prospect: { email: string | null; id?: number | null },
  playName: string,
): Promise<string | null> {
  const sel = await followUpEdgeSelection(prospect, playName);
  return sel?.angle ?? null;
}

/** One angle a sent step of the sequence was built on (issue #584 metadata). */
interface PriorAngle {
  step: number;
  text: string;
}

/**
 * The angles this sequence's sent steps were built on, oldest step first, and
 * how the intro's was picked (`arm` only when the arm split chose it). Steps
 * at or after `beforeStep` are left out: they are not "earlier" for the step
 * being drafted. Skipped steps never carried an angle.
 */
function priorAngles(
  prospectId: number | null | undefined,
  playName: string,
  beforeStep: number | null,
): { used: PriorAngle[]; introMethod: string | null } {
  const none = { used: [], introMethod: null };
  if (!prospectId) return none;
  try {
    const rows = getLedger().listSequenceEventsForProspectPlay(prospectId, playName) as Array<{
      step_index: number;
      status?: string;
      metadata_json: string | null;
    }>;
    const used: PriorAngle[] = [];
    let introMethod: string | null = null;
    let sawIntro = false;
    for (const row of rows) {
      if (row.status === "skipped") continue;
      if (beforeStep != null && row.step_index >= beforeStep) continue;
      const meta = tryParseJsonObject<{ angleText?: unknown; angleMethod?: unknown }>(
        row.metadata_json ?? "",
        {},
      );
      if (row.step_index === 0) {
        // The first step-0 row is the intro, as every other reader takes it.
        if (sawIntro) continue;
        sawIntro = true;
        introMethod = typeof meta.angleMethod === "string" ? meta.angleMethod : null;
      }
      if (typeof meta.angleText === "string" && meta.angleText.trim()) {
        used.push({ step: row.step_index, text: meta.angleText });
      }
    }
    return { used, introMethod };
  } catch {
    return none;
  }
}

/**
 * `followUpEdgeAngle` with the whole selection (index and count, into the
 * current edge), so the follow-up draft can carry which angle it was built on
 * the way an intro draft does. The draft-version record keys on it.
 *
 * The pool is the sequence offer's own angles when it has them (`offer`, as
 * the cadence stores it), else the trigger's current edge
 * (`resolveTriggerOverlay` over the queue row the sequence started from,
 * `cadenceQueueRow`), so an edit reaches prospects already in cadence; the
 * frozen payload edge is only a fallback when the trigger is gone or its
 * config is invalid. A sequence with no queue row has only its offer's
 * angles.
 *
 * Every angle an earlier step was built on is excluded by its recorded TEXT
 * (so a reordered edge still excludes it and a rewritten one excludes
 * nothing), and so is `rotateFrom`, the angle a "Rotate angle" moves away
 * from. When every angle has been used, the least recently used one is taken
 * and the selection says when (`usedAtStep`). `stepIndex` is the step being
 * drafted: it bounds "earlier" and keys the classifier's cached pick, so each
 * step gets its own.
 */
export async function followUpEdgeSelection(
  prospect: { email: string | null; id?: number | null },
  playName: string,
  opts: {
    rotateFrom?: string | null;
    stepIndex?: number | null;
    /** The sequence's offer, as the caller resolved it; absent: read from the cadence. */
    offer?: { angles?: unknown } | null;
  } = {},
): Promise<AngleSelection | null> {
  const email = prospect.email?.trim();
  if (!email) return null;
  const prospectId = prospect.id;
  let row: { payload: Record<string, unknown>; source: string } | null = null;
  let offer = opts.offer;
  if (prospectId != null) {
    try {
      row = getLedger().cadenceQueueRow(prospectId, playName);
    } catch {
      row = null;
    }
    if (offer === undefined) {
      try {
        const stored = tryParseJsonObject<{ offer?: unknown }>(
          getLedger().getCadence(prospectId, playName)?.offer_json ?? "",
          {},
        ).offer;
        offer = stored && typeof stored === "object" ? (stored as { angles?: unknown }) : null;
      } catch {
        offer = null;
      }
    }
  }
  if (row) {
    // The row's own offer is the intro's copy; the cadence's stands for it.
    const payload = { ...row.payload };
    delete payload["offer"];
    delete payload["offerCandidates"];
    row = { ...row, payload };
  }
  if (!row && !offer) return null;
  const payload = row?.payload ?? { email };
  const frozenField = edgeFieldOf(payload);
  const frozenEdge = frozenField ? (payload[frozenField] as string) : "";
  let target = payload;
  if (row) {
    try {
      target = resolveTriggerOverlay(row.payload, row.source, (name) =>
        getLedger().getTrigger(name),
      );
    } catch (err) {
      logEvent(
        "angle.followup_frozen_edge",
        { play: playName, message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
    }
  }
  // The sequence's offer, when it carries angles, supplies the follow-ups' pool.
  if (offer) target = { ...target, offer };
  const overlaid = overlayOfferAngles(target);
  const origin: "configured" | "offer" = overlaid !== target ? "offer" : "configured";
  target = overlaid;
  const field = edgeFieldOf(target);
  if (!field) return null;
  const edge = target[field] as string;
  const angles = splitEdgeAngles(edge);
  if (angles.length < 2) return null;

  // What to exclude, by text. With no recorded intro text (rows from before
  // the angle was stamped on the send), fall back to the intro's cached pick
  // on the edge it was chosen from.
  const prior = priorAngles(prospect.id, playName, opts.stepIndex ?? null);
  const used = [...prior.used];
  let introText = used.find((u) => u.step === 0)?.text ?? null;
  if (!introText && frozenEdge) {
    const idx = readCached(
      cacheKeyFor({ edge: frozenEdge, prospectKey: email, description: "" }, null),
    );
    const frozen = splitEdgeAngles(frozenEdge);
    if (idx != null && idx >= 0 && idx < frozen.length) {
      introText = frozen[idx]!;
      used.unshift({ step: 0, text: introText });
    }
  }
  /** The last step that used this angle, or null when none did. */
  const lastUsedAt = (text: string): number | null => {
    let at: number | null = null;
    for (const u of used) if (angleTextKey(u.text) === angleTextKey(text)) at = u.step;
    return at;
  };
  const isIntro = (text: string): boolean =>
    !!introText && angleTextKey(text) === angleTextKey(introText);
  // Arm split: the whole cadence stays on the prospect's arm, so every step
  // of the comparison measures one angle. The intro's angle when it is still
  // in the edge (an edit that reorders angles must not move anyone), else the
  // arm on the current edge. Only a prospect whose INTRO was arm-assigned is
  // in the comparison: turning `arm` on mid-cadence must not count a
  // fit-picked intro's follow-ups as arm drafts. Turning it off ends the
  // comparison for everyone. A founder's rotate leaves it through the fit
  // path below.
  if (
    angleAssignmentOf(target) === "arm" &&
    prior.introMethod === "arm" &&
    !opts.rotateFrom?.trim()
  ) {
    const introIndex = introText
      ? angles.findIndex((a) => angleTextKey(a) === angleTextKey(introText!))
      : -1;
    const index = introIndex >= 0 ? introIndex : angleArmIndex(email, angles.length);
    const usedAt = lastUsedAt(angles[index]!);
    return {
      index,
      angle: angles[index]!,
      count: angles.length,
      method: "arm",
      origin,
      // Only when the intro's angle is still on the edge: an arm re-picked
      // after an edit removed it is a new angle to the reader.
      sameAsIntro: introIndex >= 0,
      ...(usedAt != null ? { usedAtStep: usedAt } : {}),
    };
  }
  const rotateKey = opts.rotateFrom?.trim() ? angleTextKey(opts.rotateFrom) : null;
  const excluded = new Set([
    ...used.map((u) => angleTextKey(u.text)),
    ...(rotateKey ? [rotateKey] : []),
  ]);
  const candidates = angles.filter((a) => !excluded.has(angleTextKey(a)));
  if (candidates.length === 0) {
    // Every angle has been made (or is being rotated away from): take the
    // one made longest ago, never the rotated-away one while another is left.
    const pool = angles.filter((a) => angleTextKey(a) !== rotateKey);
    const pick = (pool.length > 0 ? pool : angles).reduce((best, a) =>
      (lastUsedAt(a) ?? -1) < (lastUsedAt(best) ?? -1) ? a : best,
    );
    const usedAt = lastUsedAt(pick);
    return {
      index: angles.indexOf(pick),
      angle: pick,
      count: angles.length,
      method: "reused",
      origin,
      sameAsIntro: isIntro(pick),
      ...(usedAt != null ? { usedAtStep: usedAt } : {}),
    };
  }

  const context = [
    opts.stepIndex != null ? `step-${opts.stepIndex}` : null,
    angleCacheContext(target) ?? null,
  ].filter((c): c is string => !!c);
  const pick = await selectAngle({
    edge: candidates.join(" // "),
    prospectKey: email,
    description: describeTargetForAngle(target),
    playName,
    ...(context.length > 0 ? { cacheContext: context.join(":") } : {}),
  });
  const index = angles.findIndex((a) => angleTextKey(a) === angleTextKey(pick.angle));
  return {
    ...pick,
    index: index < 0 ? 0 : index,
    count: angles.length,
    origin,
    sameAsIntro: isIntro(pick.angle),
  };
}

/**
 * YOUR EDGE block for a follow-up (issue #584): an angle no earlier email
 * made, so the follow-up has new material instead of being a bump. It claims
 * the angle is new only when it is: the arm split's intro angle, or one taken
 * again once every angle was used, is framed as a new detail on a made
 * argument. Null when the sequence has no multi-angle edge: byte-identical
 * output to before.
 */
export function followUpEdgeBlock(
  angle: string | null,
  opts: { sameAsIntro?: boolean; usedAtStep?: number | null } = {},
): string | null {
  if (!angle?.trim()) return null;
  if (opts.sameAsIntro) {
    // The arm split keeps one angle across the cadence, so the follow-up
    // gets new material on the SAME argument, not a new argument.
    return [
      "YOUR EDGE (the same angle as the first email — build this follow-up on a new detail, example or consequence of it; never repeat the first email's wording, never mention that other angles exist):",
      angle.trim(),
    ].join("\n");
  }
  if (opts.usedAtStep != null) {
    return [
      "YOUR EDGE (an angle an earlier email in PRIOR EMAILS already made — build this follow-up on a new detail, example or consequence of it; never repeat that email's wording, never mention that other angles exist):",
      angle.trim(),
    ].join("\n");
  }
  return [
    "YOUR EDGE (a different angle from the first email and every email since — the new information this follow-up is built on; never re-use an earlier email's angle, never mention that other angles exist):",
    angle.trim(),
    "",
    'This angle was NOT raised in PRIOR EMAILS, and it overrides any instruction to re-ask the first email\'s question: make this angle\'s point in a sentence, then ask one short question about it. Do not open as if it had been raised before — no "still curious", "did that turn out", "any luck with", "what did you end up doing", or any wording that treats it as a question already asked.',
  ].join("\n");
}

export interface AnglePositioning {
  product?: string | null | undefined;
  brief?: string | null | undefined;
  icp?: string | null | undefined;
  edge: string;
}

/**
 * Write `count` new angles for one prospect from the workspace's positioning,
 * none matching `excluded`. Shared by draft rotation (when there is no other
 * angle to rotate to) and by a row moved in from another workspace that has no
 * edge here (queue-rederive.ts). Throws with a founder-readable message when
 * the model returns the wrong number of angles, a duplicate, an over-long or
 * `//`-joined one, or one using a banned negation contrast: a generated angle
 * is copied into the draft almost verbatim, so the humanizer's bans apply.
 */
export async function generateAlternativeAngles(input: {
  playName: string;
  positioning: AnglePositioning;
  prospect: string;
  count: number;
  excluded: readonly string[];
  previousDraftToAvoid?: string;
}): Promise<string[]> {
  const response = await complete({
    messages: [
      { role: "system", content: loadPrompt("angle-alternative") },
      {
        role: "user",
        content: JSON.stringify({
          play: input.playName,
          positioning: input.positioning,
          prospect: input.prospect,
          count: input.count,
          excludedAngles: input.excluded,
          previousDraftToAvoid: input.previousDraftToAvoid ?? "",
        }),
      },
    ],
    temperature: 0.7,
    // Leave room for reasoning as well as the new argument.
    maxTokens: 4000,
  });
  const parsed = tryParseJsonObject<{ angles?: unknown }>(response.content, {});
  const additions = Array.isArray(parsed.angles) ? parsed.angles : [];
  if (additions.length !== input.count) {
    throw new Error(
      "Could not create a distinct alternative angle. Your draft is unchanged; try again.",
    );
  }
  const seen = input.excluded.map(angleTextKey);
  const out: string[] = [];
  for (const value of additions) {
    const text = typeof value === "string" ? value.trim() : "";
    if (
      !text ||
      text.length > 2000 ||
      text.includes(ANGLE_SEPARATOR) ||
      seen.includes(angleTextKey(text))
    ) {
      throw new Error(
        "Could not create a distinct alternative angle. Your draft is unchanged; try again.",
      );
    }
    // "the hard part isn't the engineering, it's finding the first ten
    // teams" reached a ready draft this way with no flags.
    if (slopFlags(text).includes("negative-parallelism")) {
      throw new Error(
        "A generated angle used a negation contrast (\"isn't X, it's Y\"). Your draft is unchanged; try again.",
      );
    }
    seen.push(angleTextKey(text));
    out.push(text);
  }
  return out;
}
