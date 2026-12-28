/**
 * The offer a cadence carries: every follow-up restates it, so a sequence
 * without one has nothing to say but the founder's general terms.
 *
 * The sequence owns it: `cadence_state.offer_json` (`{ offer, candidates,
 * origin }`), stamped at enrollment from the offer the first message made
 * (`enrollInCadence`) and changed afterwards only on the cadence
 * (`writeSequenceOffer` → `setCadenceOffer`), never on a queue row. Origin
 * `intro`: the first email carried it, and what was sent is fixed. Origin
 * `derived`: written or chosen for the sequence later. The cadence also
 * links the queue row it started from (`queue_id`), which is research
 * input for a written offer, never where the offer is kept.
 *
 * A sequence with no offer (one that started before prospect offers
 * existed, or a LinkedIn touch whose row had none) gets one written when its
 * next follow-up is drafted (`deriveSequenceOffer`), from the same research
 * and the same writer and judge an intro's offer comes from, plus the thread
 * already sent. When the writer declines, its reason is kept on the cadence
 * (`offer_json.skip`, `writeSequenceOfferSkip`) with the hash of the
 * research it read: later drafts show it and do not ask again until that
 * research changes. New offers (`force`) asks again; any offer written or
 * chosen drops it.
 */
import {
  getLedger,
  isPersonResearchDossier,
  loadConfig,
  logEvent,
  readPersonHalf,
  resolveTriggerOverlay,
  type CadenceWithProspect,
  type ProspectRecord,
} from "@oneshot-gtm/core";
import { tryParseJsonObject } from "@oneshot-gtm/intel";
import { nearDuplicateOffer } from "@oneshot-gtm/shared-types";
import {
  deriveOffers,
  ensureOfferSet,
  isOfferSkip,
  isOfferSkipped,
  isProspectOffer,
  offerCandidatesOf,
  offerConfigIsCurrent,
  commitmentHash,
  offerExclusionsCurrent,
  offerHoldsSend,
  offerProductHash,
  playMakesSequenceOffer,
  researchForOffer,
  type OfferResearch,
  type OfferSkip,
  type OfferThreadEmail,
  type ProspectOffer,
} from "./_prospect-offer.ts";

type AppConfig = ReturnType<typeof loadConfig>;
type JsonRecord = Record<string, unknown>;

/**
 * An offer as a sequence holds it: the whole stored offer, or only its text
 * and steps when the intro's send record was all there was.
 */
export type SequenceOfferValue = Pick<ProspectOffer, "offer" | "steps"> & Partial<ProspectOffer>;

export interface SequenceOfferRecord {
  prospectId: number;
  playName: string;
  /** The queue row the sequence started from (`cadence_state.queue_id`); null when none is known. */
  queueRowId: number | null;
  /** The active offer, or null when the sequence has none. */
  offer: SequenceOfferValue | null;
  /** The ranked offers it came from (empty when only the intro's text is known). */
  offerCandidates: ProspectOffer[];
  /** True when the first email carried the offer (origin `intro`). */
  introCarriedOffer: boolean;
  /** The writer's refusal while the sequence has no offer; null otherwise. */
  skip: OfferSkip | null;
  /** The offer the LinkedIn close makes after an emailed sequence (`ensureCloseOffer`); null when none is stored. */
  closeOffer?: ProspectOffer | null;
  /** The writer found no close offer under this product config (`offer_json.closeSkip`). */
  closeSkip?: CloseOfferSkip | null;
}

/** The writer found no offer for the close the emails did not already make. */
export interface CloseOfferSkip {
  why: string;
  /** `offerProductHash` it was asked under: a new brief asks again. */
  productHash: string;
  at: string;
}

function isCloseOfferSkip(value: unknown): value is CloseOfferSkip {
  const v = value as Partial<CloseOfferSkip> | null;
  return (
    !!v && typeof v === "object" && typeof v.why === "string" && typeof v.productHash === "string"
  );
}

interface SequenceRow {
  step_index: number;
  status?: string;
  metadata_json: string | null;
}

function sequenceRows(prospectId: number, playName: string): SequenceRow[] {
  try {
    return getLedger().listSequenceEventsForProspectPlay(prospectId, playName) as SequenceRow[];
  } catch {
    return [];
  }
}

function prospectOf(prospectId: number): ProspectRecord | null {
  try {
    return getLedger().getProspectById(prospectId);
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** The cadence's stored offer, read from its row: no ledger call. Never throws. */
export function sequenceOfferOf(
  cadence: Pick<CadenceWithProspect, "prospect_id" | "play_name" | "offer_json" | "queue_id">,
): SequenceOfferRecord {
  const stored = tryParseJsonObject<{
    offer?: unknown;
    candidates?: unknown;
    origin?: unknown;
    skip?: unknown;
    close?: unknown;
    closeSkip?: unknown;
  }>(cadence.offer_json ?? "", {});
  const offer = stored.offer as SequenceOfferValue | undefined;
  const has =
    !!offer && typeof offer === "object" && !!text(offer.offer) && typeof offer.steps === "string";
  return {
    prospectId: cadence.prospect_id,
    playName: cadence.play_name,
    queueRowId: typeof cadence.queue_id === "number" ? cadence.queue_id : null,
    offer: has ? offer : null,
    offerCandidates:
      has && Array.isArray(stored.candidates) ? stored.candidates.filter(isProspectOffer) : [],
    introCarriedOffer: has && stored.origin === "intro",
    skip: !has && isOfferSkip(stored.skip) ? stored.skip : null,
    closeOffer: has && isProspectOffer(stored.close) ? stored.close : null,
    closeSkip: has && isCloseOfferSkip(stored.closeSkip) ? stored.closeSkip : null,
  };
}

/**
 * The offer this cadence carries and the queue row it started from, read
 * from the cadence (`offer_json`, `queue_id`). Pass `cadence` when the
 * caller already holds the row (saves a read). Never throws: a ledger that
 * can't answer reads as a sequence with no offer.
 */
export function sequenceOfferRecord(input: {
  prospectId: number;
  playName: string;
  cadence?: Pick<CadenceWithProspect, "offer_json" | "queue_id"> | null;
}): SequenceOfferRecord {
  const { prospectId, playName } = input;
  let cadence = input.cadence ?? null;
  if (!cadence) {
    try {
      cadence = getLedger().getCadence(prospectId, playName);
    } catch {
      cadence = null;
    }
  }
  return sequenceOfferOf({
    prospect_id: prospectId,
    play_name: playName,
    offer_json: cadence?.offer_json ?? null,
    queue_id: cadence?.queue_id ?? null,
  });
}

/** Where a prospect's offer for a play is kept (`prospectOfferHome`). */
export type ProspectOfferHome =
  | { at: "cadence"; record: SequenceOfferRecord; active: boolean }
  | {
      at: "queue";
      queueId: number;
      offer: ProspectOffer | null;
      candidates: ProspectOffer[];
      /** The row is one a first call closed: read, never changed. */
      closed: boolean;
    };

/**
 * Where a prospect's offer for a play is kept: the cadence when one exists
 * (`sequenceOfferRecord`), else the newest unsent queue row linked to them
 * (`payload.offer`), which is all there is before a first call, else the row
 * a first call closed (never one sent by email). Null when they have none
 * of these. Never throws.
 */
export function prospectOfferHome(prospectId: number, playName: string): ProspectOfferHome | null {
  try {
    const ledger = getLedger();
    const cadence = ledger.getCadence(prospectId, playName);
    if (cadence) {
      return {
        at: "cadence",
        record: sequenceOfferRecord({ prospectId, playName, cadence }),
        active: cadence.status === "active",
      };
    }
    const unsent = ledger.unsentQueueRowFor(prospectId, playName);
    const row = unsent ?? ledger.callClosedRowFor(prospectId, playName);
    if (!row) return null;
    const payload = tryParseJsonObject<JsonRecord>(row.payload_json, {});
    return {
      at: "queue",
      queueId: row.id,
      offer: isProspectOffer(payload["offer"]) ? payload["offer"] : null,
      candidates: offerCandidatesOf(payload),
      closed: !unsent,
    };
  } catch {
    return null;
  }
}

/**
 * Make `offer` the sequence's active offer, on the cadence. Replaces the
 * stored offer whole, so an approval or judge label the old one carried does
 * not survive; with `merge`, patches the stored offer key by key instead (an
 * approval stamp). A write that changes what a draft restates (text, steps,
 * return) drops the stored preview written for the old offer. `expect` guards the write on fields of the offer as
 * stored (offer key → scalar, null: absent), e.g. an approval bound to the
 * offer the founder read. `offerCandidates` absent keeps the stored list.
 * Lands only while the cadence is active and holds no send, checked in the
 * same statement. False when nothing was written: a guard failed, the
 * cadence ended, or a send held it.
 */
export function writeSequenceOffer(input: {
  record: SequenceOfferRecord;
  offer: ProspectOffer | Record<string, unknown>;
  offerCandidates?: ProspectOffer[];
  merge?: boolean;
  expect?: Record<string, string | null>;
}): boolean {
  const { record } = input;
  try {
    return getLedger().setCadenceOffer({
      prospectId: record.prospectId,
      playName: record.playName,
      offer: input.offer as Record<string, unknown>,
      ...(input.offerCandidates ? { candidates: input.offerCandidates } : {}),
      ...(input.merge ? { merge: true } : { origin: "derived" as const }),
      ...(input.expect ? { expect: input.expect } : {}),
    });
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "sequence-offer-write",
        play: record.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return false;
  }
}

/**
 * Keep the writer's refusal on the cadence, while it has no offer, or, with
 * `replacing` (the stored offer's text), in place of the weak offer a
 * rewrite could not replace. Guarded as `writeSequenceOffer` is (active, no
 * send holding it). False when nothing was written.
 */
export function writeSequenceOfferSkip(
  record: SequenceOfferRecord,
  skip: OfferSkip,
  replacing?: string,
): boolean {
  try {
    return getLedger().setCadenceOfferSkip({
      prospectId: record.prospectId,
      playName: record.playName,
      skip: { ...skip },
      ...(replacing !== undefined ? { replacing } : {}),
    });
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "sequence-offer-skip-write",
        play: record.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return false;
  }
}

/**
 * True when a stored offer was written under another prompt version,
 * product config or `offerExclusions` than today's (`offerConfigIsCurrent`)
 * and nothing keeps it: not the founder's own text, nor one the founder
 * approved. Whether the first email carried it is the caller's question.
 */
export function offerOutdated(
  offer: SequenceOfferValue | null | undefined,
  cfg: AppConfig = loadConfig(),
): boolean {
  if (!offer) return false;
  if (typeof offer.editedBy === "string" && !!offer.editedBy?.trim()) return false;
  if (typeof offer.weakApprovedAt === "string" && offer.weakApprovedAt.trim()) return false;
  return !offerConfigIsCurrent(offer, cfg);
}

/**
 * True when the sequence's own offer (origin `derived`) is outdated
 * (`offerOutdated`): its next touch writes a new one (`deriveSequenceOffer`).
 * An offer the first email carried never is: what was sent is fixed.
 */
export function sequenceOfferIsStale(
  record: Pick<SequenceOfferRecord, "offer" | "introCarriedOffer">,
  cfg: AppConfig = loadConfig(),
): boolean {
  return !record.introCarriedOffer && offerOutdated(record.offer, cfg);
}

/** `sequenceOfferIsStale` that never throws: a config that cannot be read reads as current. */
function safeStale(record: SequenceOfferRecord, cfg: AppConfig | undefined): boolean {
  try {
    return sequenceOfferIsStale(record, cfg ?? loadConfig());
  } catch {
    return false;
  }
}

/** The company research a sequence's offer reads first. */
export type SequenceOfferResearch = OfferResearch;

/** The emails this sequence already sent, oldest first: the THREAD SO FAR an offer continues. */
export function sequenceThread(
  prospectId: number,
  playName: string,
  beforeStep?: number | null,
): OfferThreadEmail[] {
  const out: OfferThreadEmail[] = [];
  for (const row of sequenceRows(prospectId, playName)) {
    if (row.status === "skipped") continue;
    if (beforeStep != null && row.step_index >= beforeStep) continue;
    const meta = tryParseJsonObject<{ subject?: unknown; body?: unknown }>(
      row.metadata_json ?? "",
      {},
    );
    const body = text(meta.body);
    if (!body) continue;
    out.push({ subject: text(meta.subject) ?? "", body });
  }
  return out;
}

/**
 * The person half of the prospect's dossier: on the target as
 * `personResearch` when it is a research dossier the row lacks, else as the
 * writer's ENRICHMENT text.
 */
export function withPersonResearch(
  target: JsonRecord,
  prospect: ProspectRecord | null,
): { target: JsonRecord; dossier: string | null } {
  const half = readPersonHalf(prospect?.dossier_json);
  if (!half) return { target, dossier: null };
  if (isPersonResearchDossier(half)) {
    return isPersonResearchDossier(target["personResearch"])
      ? { target, dossier: null }
      : { target: { ...target, personResearch: half }, dossier: null };
  }
  const raw = typeof half === "string" ? half : JSON.stringify(half);
  return { target, dossier: raw.trim() ? raw.slice(0, 4_000) : null };
}

/**
 * What an offer for a sequence with no queue row is written from: the
 * prospect as the ledger knows them.
 */
function prospectTarget(prospect: ProspectRecord | null): JsonRecord {
  if (!prospect) return {};
  const out: JsonRecord = {};
  if (prospect.name) out["name"] = prospect.name;
  if (prospect.email) out["email"] = prospect.email;
  if (prospect.company) out["company"] = prospect.company;
  if (prospect.title) out["title"] = prospect.title;
  if (prospect.linkedin_url) out["linkedinUrl"] = prospect.linkedin_url;
  return out;
}

/**
 * What an offer for a sequence with no queue row is written from, the way
 * `deriveSequenceOffer` writes one: the prospect as the ledger knows them,
 * with their dossier's person half (on the target as `personResearch`, or as
 * the writer's ENRICHMENT text). No ledger read: pass the prospect row.
 */
export function prospectOfferInput(prospect: ProspectRecord | null): {
  target: JsonRecord;
  dossier: string | null;
} {
  return withPersonResearch(prospectTarget(prospect), prospect);
}

/**
 * What an offer for this sequence is written from: the queue row it started
 * from, its firm's research read first (`researchForOffer`) and the
 * trigger's current edge laid on, else the prospect; the prospect's dossier
 * tops either up (`withPersonResearch`). The row's stored offers and skip are
 * taken off: what is written is fresh.
 */
async function sequenceOfferInput(input: {
  prospectId: number;
  playName: string;
  researchWaitMs?: number;
  onCost?: (usd: number) => void;
}): Promise<{
  person: { target: JsonRecord; dossier: string | null };
  queued: { id: number; source: string } | null;
}> {
  const prospect = prospectOf(input.prospectId);
  const ledger = getLedger();
  const queued = ledger.cadenceQueueRow(input.prospectId, input.playName);
  let target: JsonRecord = queued ? { ...queued.payload } : prospectTarget(prospect);
  // Written fresh: never the stored offer re-used under a new name. The
  // row's skip is the intro's; the sequence's own stands for it, unless
  // the founder asked for new offers.
  delete target["offer"];
  delete target["offerCandidates"];
  delete target["offerSkip"];
  if (queued) {
    const researched = await researchForOffer({
      target,
      playName: input.playName,
      queueRowId: queued.id,
      source: queued.source,
      ...(input.researchWaitMs !== undefined ? { waitMs: input.researchWaitMs } : {}),
    });
    if (researched.costUsd > 0) input.onCost?.(researched.costUsd);
    target = researched.target;
    // The trigger's current edge, as an intro's offer is written with.
    try {
      target = resolveTriggerOverlay(target, queued.source, (name) => ledger.getTrigger(name));
    } catch {
      // The stored edge stands.
    }
  }
  return { person: withPersonResearch(target, prospect), queued };
}

export type DeriveSequenceOfferResult =
  | {
      /** `existing`: the sequence had one. `stored`: written now, on the cadence. */
      status: "existing" | "stored";
      record: SequenceOfferRecord;
      offer: SequenceOfferValue;
      /** Set when the stored offer was written under an older setup and replaced. */
      refreshed?: boolean;
    }
  | {
      /** The writer declined: its reason, kept on the cadence when it has no offer. */
      status: "none";
      record: SequenceOfferRecord;
      reason: "skipped";
      skip: OfferSkip;
      /** Set when the skip replaced an offer written under an older setup. */
      refreshed?: boolean;
    }
  | {
      status: "none";
      record: SequenceOfferRecord;
      reason: "no-play-offer" | "no-brief" | "nothing-derived" | "not-stored" | "error";
    };

/**
 * The sequence's offer, written now when it has none (or always, with
 * `force`, except over the intro's own). The research target is the queue
 * row the sequence started from, its firm's research read first when it is
 * missing or incomplete (the registered research, within find's per-row
 * cap), else the
 * prospect; the prospect's dossier tops either up. Writes and judges the
 * offers the way an intro's are (`ensureOfferSet`), told the thread already
 * sent, and stores them on the cadence (`writeSequenceOffer`), which a send
 * holding the cadence refuses (`not-stored`). An offer that could not be
 * stored is not returned: the next touch would not see it. A writer skip
 * (`skipped`, also when no offer passed the judge) is kept on a cadence with
 * no offer; while the research it read is unchanged, the stored one is
 * answered without a writer call, except with `force`. A weak offer written
 * for the sequence that nobody approved (from before sets kept only passing
 * offers) is never restated: it is written again, and a skip takes its
 * place when nothing passes. So is one written for the sequence under an
 * older prompt version, product config or `offerExclusions`
 * (`sequenceOfferIsStale`): never the founder's own, one the founder
 * approved, or the one the first email carried. Replacing it, with a new
 * offer or with the skip, drops the stored preview that restated it
 * (`refreshed`). Never throws.
 */
export async function deriveSequenceOffer(input: {
  prospectId: number;
  playName: string;
  /** Re-write it even when the sequence has one (never the intro's own). */
  force?: boolean;
  /** The step about to be drafted: the thread is every email before it. */
  stepIndex?: number | null;
  /** Offers to write around: the sequence's own, when the founder asked for new ones. */
  avoid?: ReadonlyArray<string>;
  /** Longest wait for the company research on a click; see `OfferResearch`. */
  researchWaitMs?: number;
  /** Told what each model call and research read cost, in USD. */
  onCost?: (usd: number) => void;
  cfg?: AppConfig;
}): Promise<DeriveSequenceOfferResult> {
  const record = sequenceOfferRecord(input);
  const weakHeld = !!record.offer && !record.introCarriedOffer && offerHoldsSend(record.offer);
  // Written for the sequence under an older setup: written again, like a weak one.
  const stale = !!record.offer && !weakHeld && safeStale(record, input.cfg);
  const replaces = weakHeld || stale;
  if (record.offer && !replaces && (!input.force || record.introCarriedOffer)) {
    return { status: "existing", record, offer: record.offer };
  }
  // The preview restated the outdated offer: it goes with it.
  const dropPreview = (): void => {
    if (!stale) return;
    try {
      getLedger().discardCadenceDraft({
        prospectId: input.prospectId,
        playName: input.playName,
        reason: "regenerate",
      });
    } catch {
      // A preview that could not be dropped is stale by its config key anyway.
    }
  };
  if (!playMakesSequenceOffer(input.playName, input.cfg)) {
    return { status: "none", record, reason: "no-play-offer" };
  }
  try {
    const cfg = input.cfg ?? loadConfig();
    if (!cfg.productBrief?.trim()) return { status: "none", record, reason: "no-brief" };
    const { person, queued } = await sequenceOfferInput(input);
    const thread = sequenceThread(input.prospectId, input.playName, input.stepIndex);
    const set = await ensureOfferSet({
      target:
        record.skip && !input.force ? { ...person.target, offerSkip: record.skip } : person.target,
      dossier: person.dossier,
      playName: input.playName,
      cfg,
      sequence: true,
      ...(thread.length > 0 ? { thread } : {}),
      ...(input.avoid && input.avoid.length > 0 ? { avoid: input.avoid } : {}),
      ...(input.onCost ? { onCost: input.onCost } : {}),
    });
    if (!set) {
      logEvent("sequence_offer.none", {
        play: input.playName,
        prospect_id: input.prospectId,
        reason: "nothing-derived",
      });
      return { status: "none", record, reason: "nothing-derived" };
    }
    if (isOfferSkipped(set)) {
      // A fresh skip is kept only while the sequence has no offer, or in
      // place of a weak one: New offers over one that stands leaves it standing.
      // A stale offer gives way to the skip even when the skip itself is cached.
      const stored =
        (set.changed || stale) &&
        (!record.offer
          ? writeSequenceOfferSkip(record, set.skipped)
          : replaces && writeSequenceOfferSkip(record, set.skipped, record.offer.offer));
      if (stored) dropPreview();
      logEvent("sequence_offer.none", {
        play: input.playName,
        prospect_id: input.prospectId,
        reason: "skipped",
        cached: !set.changed,
        stored,
        stale,
        why_200: set.skipped.why.slice(0, 200),
      });
      return {
        status: "none",
        record: stored
          ? { ...record, offer: null, offerCandidates: [], skip: set.skipped }
          : record,
        reason: "skipped",
        skip: set.skipped,
        ...(stored && stale ? { refreshed: true } : {}),
      };
    }
    const stored = writeSequenceOffer({
      record,
      offer: set.offer,
      offerCandidates: set.candidates,
    });
    logEvent("sequence_offer.derived", {
      play: input.playName,
      prospect_id: input.prospectId,
      queue_id: queued?.id ?? null,
      stored,
      stale,
      relevance: set.offer.relevance ?? null,
      offer_120: set.offer.offer.slice(0, 120),
    });
    if (!stored) return { status: "none", record, reason: "not-stored" };
    dropPreview();
    return {
      status: "stored",
      record: {
        ...record,
        offer: set.offer,
        offerCandidates: set.candidates,
        introCarriedOffer: false,
        skip: null,
      },
      offer: set.offer,
      ...(stale ? { refreshed: true } : {}),
    };
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "sequence-offer",
        play: input.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return { status: "none", record, reason: "error" };
  }
}

/**
 * Whether a stored offer may be the LinkedIn close's: the founder's own, or
 * one the judge passed (`relevant`) that holds no send, written under
 * today's `offerExclusions`. Written under an older prompt or brief is fine:
 * the founder reads the close before it goes.
 */
function closeOfferUsable(
  offer: ProspectOffer,
  cfg: { offerExclusions?: unknown; commitment?: unknown },
): boolean {
  if (typeof offer.editedBy === "string" && !!offer.editedBy?.trim()) return true;
  return (
    offer.relevance === "relevant" &&
    !offerHoldsSend(offer) &&
    offerExclusionsCurrent(offer, cfg) &&
    // Never sent, so nothing is lost by writing it again: one from before the
    // commitment was not chosen as a job the founder can answer for.
    (offer.commitmentHash ?? null) === commitmentHash(cfg)
  );
}

/** Lowercased, whitespace collapsed, trailing full stops dropped: no end-anchored regex (CodeQL). */
function folded(value: string): string {
  let out = value.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  while (out.endsWith(".")) out = out.slice(0, -1).trimEnd();
  return out;
}

/**
 * The offers the emails already made: the active one, and any stored one
 * whose text a sent email carries (an intro made before the active offer
 * was changed). Sent records keep the body, not the offer it made.
 */
function offersMade(
  record: Pick<SequenceOfferRecord, "offer" | "offerCandidates" | "closeOffer">,
  thread: ReadonlyArray<OfferThreadEmail>,
): string[] {
  const made = record.offer ? [record.offer.offer] : [];
  const bodies = thread.map((e) => folded(`${e.subject} ${e.body}`));
  for (const o of [record.closeOffer ?? null, ...record.offerCandidates]) {
    const text = o ? folded(o.offer) : "";
    if (text && bodies.some((b) => b.includes(text))) made.push(o!.offer);
  }
  return made;
}

/**
 * The offer the LinkedIn close makes after an emailed sequence: never one the
 * emails carried (`offersMade`, from the `thread` sent). The stored close
 * first, else the first of the ranked offers that is usable
 * (`closeOfferUsable`) and not a near repeat of one made
 * (`nearDuplicateOffer`). Reads only; null when the sequence has no offer
 * or none of its others will do.
 */
export function pickCloseOffer(
  record: Pick<SequenceOfferRecord, "offer" | "offerCandidates" | "closeOffer">,
  cfg: { offerExclusions?: unknown; commitment?: unknown },
  thread: ReadonlyArray<OfferThreadEmail> = [],
): ProspectOffer | null {
  if (!record.offer) return null;
  const made = offersMade(record, thread);
  for (const offer of [record.closeOffer ?? null, ...record.offerCandidates]) {
    if (!offer || !closeOfferUsable(offer, cfg)) continue;
    if (nearDuplicateOffer(offer.offer, made) !== null) continue;
    return offer;
  }
  return null;
}

/** Store the close (or that there is none), bound to the active offer it was chosen against. */
function writeClose(
  record: SequenceOfferRecord & { offer: SequenceOfferValue },
  value: { close: ProspectOffer } | { closeSkip: CloseOfferSkip },
): boolean {
  try {
    return getLedger().setCadenceCloseOffer({
      prospectId: record.prospectId,
      playName: record.playName,
      activeOffer: record.offer.offer,
      ...("close" in value
        ? { close: value.close as unknown as Record<string, unknown> }
        : { closeSkip: { ...value.closeSkip } }),
    });
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "sequence-close-offer-write",
        play: record.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return false;
  }
}

export type EnsureCloseOfferResult =
  | { status: "picked" | "written"; offer: ProspectOffer }
  | {
      status: "none";
      reason:
        | "no-offer"
        | "no-play-offer"
        | "no-brief"
        | "skipped"
        | "nothing-derived"
        | "not-stored"
        | "error";
    };

/**
 * The offer the LinkedIn close makes after an emailed sequence, kept on the
 * cadence (`offer_json.close`) so the /cadences view shows what goes. A
 * usable one already stored is picked (`pickCloseOffer`); else one is
 * written from the sequence's research (`sequenceOfferInput`), told the
 * thread sent and every offer already made, and judged as an intro's are
 * (`deriveOffers`). When none passes, that is kept (`closeSkip`) and not
 * asked again until the product config changes. Each write is bound to the
 * active offer read here: one changed meanwhile refuses it (`not-stored`).
 * The active offer and its ranked set are never changed. Never throws.
 */
export async function ensureCloseOffer(input: {
  prospectId: number;
  playName: string;
  cfg?: AppConfig;
  researchWaitMs?: number;
  onCost?: (usd: number) => void;
}): Promise<EnsureCloseOfferResult> {
  try {
    const cfg = input.cfg ?? loadConfig();
    const read = sequenceOfferRecord(input);
    if (!read.offer) return { status: "none", reason: "no-offer" };
    const record = { ...read, offer: read.offer };
    if (!playMakesSequenceOffer(input.playName, cfg)) {
      return { status: "none", reason: "no-play-offer" };
    }
    const thread = sequenceThread(input.prospectId, input.playName);
    const picked = pickCloseOffer(record, cfg, thread);
    if (picked) {
      if (picked !== record.closeOffer && !writeClose(record, { close: picked })) {
        return { status: "none", reason: "not-stored" };
      }
      return { status: "picked", offer: picked };
    }
    if (!cfg.productBrief?.trim()) return { status: "none", reason: "no-brief" };
    const productHash = offerProductHash(cfg);
    if (record.closeSkip?.productHash === productHash) return { status: "none", reason: "skipped" };
    const { person, queued } = await sequenceOfferInput(input);
    const made = [
      record.offer.offer,
      ...record.offerCandidates.map((o) => o.offer),
      ...(record.closeOffer ? [record.closeOffer.offer] : []),
    ];
    const { offers, skip } = await deriveOffers({
      target: person.target,
      dossier: person.dossier,
      playName: input.playName,
      cfg,
      sequence: true,
      avoid: made,
      ...(thread.length > 0 ? { thread } : {}),
      ...(queued ? { research: { queueRowId: queued.id, source: queued.source } } : {}),
      ...(input.onCost ? { onCost: input.onCost } : {}),
    });
    const close = offers.find((o) => nearDuplicateOffer(o.offer, made) === null) ?? null;
    if (!close) {
      // Nothing back and no skip: a writer or judge failed, so it is asked again next time.
      const answered = skip !== null || offers.length > 0;
      const why = skip?.why ?? "every offer written repeats one already made";
      if (answered) {
        writeClose(record, { closeSkip: { why, productHash, at: new Date().toISOString() } });
      }
      logEvent("sequence_offer.close_none", {
        play: input.playName,
        prospect_id: input.prospectId,
        answered,
        why_200: why.slice(0, 200),
      });
      return { status: "none", reason: answered ? "skipped" : "nothing-derived" };
    }
    const stored = writeClose(record, { close });
    logEvent("sequence_offer.close_written", {
      play: input.playName,
      prospect_id: input.prospectId,
      stored,
      offer_120: close.offer.slice(0, 120),
    });
    return stored ? { status: "written", offer: close } : { status: "none", reason: "not-stored" };
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "sequence-close-offer",
        play: input.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return { status: "none", reason: "error" };
  }
}
