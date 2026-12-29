import { SKIPPED_COUNTRY_FLAG, type DraftAngle } from "@oneshot-gtm/shared-types";
import { commitmentRules } from "./_commitment.ts";
import { icpFromTarget } from "./_email-first-touch.ts";
import {
  countriesOf,
  demoDayLine,
  demoDayOf,
  extractBusinessAddress,
  isCountrySkipped,
  mergeCountry,
  parseCountryEntry,
  resolveCountryFromPayload,
} from "@oneshot-gtm/core";
import {
  channelOf,
  deepResearch,
  getLedger,
  hasDossierSignal,
  isPersonResearchDossier,
  mergePersonResearchDossier,
  mergeProductDossier,
  isRunCancelled,
  isSendDeferred,
  configForTarget,
  loadConfig,
  logEvent,
  parallelMap,
  rateLimitRetryAfterS,
  throwIfCancelled,
  CONTACTED_ELSEWHERE_FLAG,
  LIVE_ELSEWHERE_FLAG,
  liveCadenceElsewhere,
  recentTouchElsewhere,
  angleBlockFromJson,
  overlayOfferAngles,
  titleCompanyHold,
  withSendFence,
} from "@oneshot-gtm/core";
import {
  draftEmailFromPrompt,
  type DraftedEmail,
  emailMismatchHold,
  FORMER_EMPLOYER_EMAIL_FLAG,
  errorDraft,
  firstNameFrom,
  hardBanFlags,
  lintEmail,
  logTargetError,
  safeEnrich,
  sendDraftedEmail,
  senderHeldFlag,
  admissionBlock,
  socialProofBlock,
  type SendDraftedOpts,
  learningBlock,
  stampLearningInput,
  voiceBlock,
} from "./_lib.ts";
import { enrollInCadence, getSequence, NO_OFFER_FLAG } from "./_cadence.ts";
import {
  isOfferSkipped,
  offerBlock,
  offerHoldsSend,
  offerMissingHoldsSend,
  offerSetForDraft,
  playMakesOffer,
  type ProspectOffer,
  withOpeningLine,
} from "./_prospect-offer.ts";
import {
  type AngleSelection,
  angleAssignmentOf,
  angleCacheContext,
  describeTargetForAngle,
  edgeFieldOf,
  selectAngle,
  splitEdgeAngles,
  withSelectedAngle,
  positioningFingerprint,
} from "./_angles.ts";
import {
  BRIEF_MAX_SENTENCES,
  BRIEF_MAX_WORDS,
  briefFormatBlock,
  firstTouchArm,
  type FirstTouchFormat,
} from "./_first-touch.ts";

type AppConfig = ReturnType<typeof loadConfig>;

/** True when the queue row a target was drawn from is approved (`DeriveOfferInput.approved`). */
function queueRowApproved(id: number | null | undefined): boolean {
  if (id == null) return false;
  try {
    return getLedger().getQueueRow(id)?.status === "approved";
  } catch {
    return false;
  }
}

/** Cap on the dossier persisted onto a prospect: matches the slice the
 *  finders already apply to a queued dossier (x-reposters, add-prospect). */
const DOSSIER_SLICE = 12_000;

/**
 * What a play's per-target `prepare` step hands back to the executor: the
 * receipts it billed, the dossier string it assembled (may be empty), and an
 * optional `extra` bag of play-specific fields that get merged onto the
 * drafted row verbatim (e.g. competitor-switch's `scrapedEvidence`,
 * hiring-signal's `jobPostHook`). `X` defaults to no extra fields.
 */
export interface Prepared<X = Record<string, never>> {
  receiptIds: number[];
  dossier: string;
  /**
   * The enrichment SDK call failed (live or negative-cached). The draft was
   * built from payload context only. Travels to the persisted draft envelope
   * so /queue can surface it; deliberately NOT a lint flag (flags block
   * sending, and a payload-only draft is still sendable).
   */
  enrichmentFailed?: boolean;
  extra?: X;
}

/** Drafted row every email play returns: the standard six fields plus `X`. */
export type PlayDraft<T, X = Record<string, never>> = {
  target: T;
  subject: string;
  body: string;
  receiptIds: number[];
  sent: boolean;
  flags: string[];
  /** See Prepared.enrichmentFailed. */
  enrichmentFailed?: boolean;
  /**
   * Which edge angle the draft was built on, when the runner chose it (a
   * one-angle edge counts. The founder's verdict on it is still a verdict).
   * Absent when the caller supplied `draftAngle` (regenerate/rotate keep the
   * full `DraftAngle` themselves) or the target has no edge field.
   */
  angle?: DraftAngle;
  /** Hash of the founder's voice card the draft was written with; absent when none was set. */
  voiceKey?: string | null;
  /** Fingerprint of the approved learned-guidance set in the prompt (#813); absent when none applied. */
  learningKey?: string | null;
  /** The first-touch format arm the draft was written in; absent when the trigger never set one. */
  formatKey?: FirstTouchFormat | null;
  /** The prospect offer the draft opens with; absent for plays that make no offer, or when none could be written. */
  offer?: ProspectOffer;
  /**
   * Present only when this draft wrote its offer (the target carried no
   * current one): the ranked set it came from, for a caller holding the
   * target's queue row to store there, so the queue and the sequence agree.
   */
  offerCandidates?: ProspectOffer[];
} & X;

/**
 * Declarative definition of an email play. The shared executor (`runEmailPlay`)
 * walks the targets, runs `prepare` → draft → lint → send → optional cadence
 * enroll, and wraps each per-target body in the same try/catch error envelope.
 * Everything that varies between plays is a field or a closure here.
 */
export interface EmailPlayDef<T, X = Record<string, never>> {
  playName: string;
  promptName: string;
  /** Per-play word budget passed to `lintEmail`. */
  maxBodyWords: number;
  toEmail: (t: T) => string;
  /**
   * Enrichment / research / scrape phase. Owns all SDK calls that build
   * context for the draft. Use `standardEnrich` for the safeEnrich(+deepResearch)
   * shape; plays with browser/websearch context supply their own.
   *
   * `signal` is the run's cancellation signal. The executor already guards the
   * boundary before `prepare` is entered, so a def that ignores the arg is
   * still safe: forward it (or `throwIfCancelled` on it) when `prepare` makes
   * more than one paid call, so the second one doesn't fire after an abort.
   *
   * `index` (here and on `buildInputBlock`, `hardBanAllow` and `draftFlags`)
   * is the target's position in `opts.targets`, for a def that resolves
   * something per row (the `multiplier` play's member offer by the row's
   * `queueSources` entry). It is the one handle that survives the executor's
   * own target transformations: `buildInputBlock` reads a copy of the target
   * once angle selection has picked one `yourEdge` angle, so a lookup keyed
   * on the target object would miss there.
   */
  prepare: (t: T, dryRun: boolean, signal?: AbortSignal, index?: number) => Promise<Prepared<X>>;
  buildInputBlock: (t: T, prep: Prepared<X>, cfg: AppConfig, index?: number) => string;
  prospectMeta: (t: T) => SendDraftedOpts["prospectMeta"];
  metadata?: (t: T) => Record<string, unknown>;
  /**
   * Play-specific flags merged with the lint flags. Any non-empty flag set
   * holds the draft (sendDraftedEmail won't send when flags are present), so
   * this is how a play marks a target as draft-but-don't-auto-send for review
   * (e.g. luma-events flags `stale-event` for long-passed events). `prep` is
   * the object `buildInputBlock` was given for the same target.
   */
  extraFlags?: (t: T, prep: Prepared<X>) => string[];
  /**
   * When true, run `hardBanFlags()` (link / price / discount patterns)
   * against the drafted body and merge any hits into the lint flags before
   * sending. `lintEmail()` alone only checks for the literal string
   * "calendly" (no generic link, price or discount check) so a play whose
   * prompt declares those a hard, no-exceptions ban (discovery-interview:
   * no product link, no price, no discount) needs this to actually block an
   * offending completion rather than relying on prompt text alone. Opt-in
   * per play: several plays legitimately cite a URL or a dollar figure
   * (post-funding's amountUsd, competitor-switch's evidenceUrl) and must not
   * be held for saying so.
   */
  hardBans?: boolean;
  /**
   * With `hardBans`: spans the price and discount checks skip, read per
   * target (the `multiplier` play's member offer, quoted verbatim from
   * config). A price or discount the model writes outside them still flags;
   * links always flag.
   */
  hardBanAllow?: (t: T, cfg: AppConfig, index?: number) => readonly string[];
  /**
   * Play-specific checks that read the DRAFT, not only the target (compare
   * `extraFlags`): run with the writing lints on the first draft and on every
   * repair retry (a retry that trips one is not adopted), and again on the
   * final draft, where any flag holds the send. The `multiplier` play holds a
   * draft that does not quote the member offer verbatim.
   */
  draftFlags?: (draft: DraftedEmail, t: T, cfg: AppConfig, index?: number) => string[];
  /**
   * Required non-empty, trimmed string fields, mirroring the web form schema.
   * Validate before any paid call because API and queue inputs can bypass
   * browser validation. Invalid targets become errorDrafts.
   */
  requiredFields?: ReadonlyArray<keyof T & string>;
  /**
   * The play's own input block carries every founder fact its draft may
   * state: the shared SOCIAL PROOF and ADMISSION blocks are left out.
   */
  ownFounderFacts?: boolean;
  /**
   * The play's prompt fixes how its email opens: a first-touch format the
   * row carries from its trigger is not applied, and no arm is recorded.
   */
  fixedOpening?: boolean;
  /** Enroll the prospect in this play's cadence after a real send. */
  enrollCadence?: boolean;
  /** Extra fields merged onto the row when a target throws (e.g. jobPostHook). */
  errorExtra?: X;
}

/**
 * Run an email play over its targets. Behavior-preserving extraction of the
 * per-target loop that every email play used to hand-roll: enrich/research →
 * draft → lint → send → (optional) cadence enroll, with a per-target try/catch
 * so one bad target can't kill the batch.
 */
export async function runEmailPlay<T, X = Record<string, never>>(
  def: EmailPlayDef<T, X>,
  opts: {
    dryRun: boolean;
    targets: T[];
    /**
     * Optional per-target progress callback. Fires once per target after the
     * full prepare → draft → lint → send chain resolves (or throws + lands as
     * an errorDraft). The /api/run SSE handler uses this to emit `draft` +
     * `send` events live so the UI's progress counters tick as each target
     * finishes, instead of jumping from 0/N to N/N at the very end.
     *
     * Order: fires in completion order across the worker pool, not input
     * order. Consumers that need stable indexing read the `index` arg.
     */
    onProgress?: (index: number, draft: PlayDraft<T, X>) => void;
    /**
     * Cancellation signal for the whole run, owned by the /api/run SSE handler
     * (it aborts on client disconnect and on POST /api/run/:runId/cancel).
     * Checked at every paid-call boundary below, so an abort stops the spend
     * within one in-flight SDK call per worker instead of at the end of the
     * batch. Absent (CLI, drain) → the run is uncancellable, as before.
     */
    signal?: AbortSignal;
    /** Explicit draft argument chosen by the user; bypasses automatic angle selection. */
    draftAngle?: string;
    /** `source` of the queue row being sent, when there is one: picks the trigger whose settings apply. */
    queueSource?: string | null;
    /**
     * Per target, the `source` of the queue row it was drawn from (a /run
     * batch loaded from the queue carries its rows' dedupe keys), null for a
     * row from no queue row. Takes precedence over `queueSource` for that
     * target: its send enrols with its own row's trigger settings.
     */
    queueSources?: ReadonlyArray<string | null | undefined>;
    /** The id of the queue row being sent (the drain): the sequence it starts links it. */
    queueId?: number | null;
    /** Per target, the id of the queue row it was drawn from, aligned with `queueSources`. */
    queueIds?: ReadonlyArray<number | null | undefined>;
    /**
     * The sending marker a real /run batch claimed its `queueIds` rows with:
     * each of those targets is sent only while its row still carries it.
     */
    sendMarker?: string;
  },
): Promise<{ drafted: Array<PlayDraft<T, X>> }> {
  const workspaceCfg = loadConfig();
  if (!workspaceCfg.founderName || !workspaceCfg.productOneLiner) {
    throw new Error("founder profile incomplete. Run: oneshot-gtm config founder");
  }

  // Process targets in parallel (each is an LLM draft + send, ~5-90s). Drop to
  // serial when the batch has duplicate emails: sendDraftedEmail's per-(prospect,
  // play) step-0 dedupe is read-then-write, and only the serial order guarantees
  // a duplicate doesn't slip a second send through the window. Finder-drained
  // batches are already unique, so they get the full concurrency.
  //
  // Concurrency 6 (was 3): the per-target chain is mostly I/O bound on the
  // OneShot SDK + LLM provider, both of which handle parallel calls fine. With
  // the find→cache→/run cache-hit path warm, the residual draft+send time is
  // small enough that 6 workers comfortably halve wall-clock without tripping
  // SDK rate limits in observed runs.
  // toEmail may hand back a non-string (undefined/blank) for a malformed
  // target. That's Guard #0's job to catch, inside the per-target try/catch
  // below. Normalizing here must not throw ahead of that guard, so only
  // string emails get trimmed/lowercased; anything else passes through
  // as-is for the dupe check.
  const emails = opts.targets.map((t) => {
    const email = def.toEmail(t);
    return typeof email === "string" ? email.trim().toLowerCase() : email;
  });
  const hasDupeEmails = new Set(emails).size !== emails.length;
  const concurrency = hasDupeEmails ? 1 : 6;

  const drafted = await parallelMap(
    opts.targets,
    concurrency,
    async (target, index) => {
      const cfg = configForTarget(workspaceCfg, target);
      try {
        // Guard #0: required-field shape check, before Guard #1's paid
        // `prepare` call. Mirrors the web form's client-side
        // `missingRequiredFields()` so a target that skipped that check
        // (direct API call, hand-edited queue row) can't reach the LLM with
        // an undefined field baked into the prompt.
        if (def.requiredFields && def.requiredFields.length > 0) {
          const missing = def.requiredFields.filter((key) => {
            const value = (target as Record<string, unknown>)[key];
            return typeof value !== "string" || value.trim().length === 0;
          });
          if (missing.length > 0) {
            throw new Error(`missing required field(s): ${missing.join(", ")}`);
          }
        }
        // Guard #1. The whole target. Workers pull from a shared cursor, so
        // every target still queued behind the abort dies here having billed
        // nothing at all.
        throwIfCancelled(opts.signal, `${def.playName} prepare`);
        let prep = await def.prepare(target, opts.dryRun, opts.signal, index);
        // PERSON RESEARCH first, so the merged dossier opens with the current
        // role and company (readers that slice the first few hundred chars
        // see the facts, not an enrich sentinel). A complete record also
        // clears the "no enrichment" state: the research is the enrichment.
        const personResearch = (target as { personResearch?: unknown }).personResearch;
        if (isPersonResearchDossier(personResearch) && personResearch.status !== "unavailable") {
          const { enrichmentFailed, ...rest } = prep;
          prep = {
            ...rest,
            dossier: mergePersonResearchDossier(prep.dossier, personResearch),
            ...(enrichmentFailed && personResearch.status !== "complete"
              ? { enrichmentFailed: true }
              : {}),
          };
        }
        const productResearch = (target as { productResearch?: unknown }).productResearch;
        if (
          productResearch &&
          typeof productResearch === "object" &&
          (productResearch as { version?: unknown }).version === 1
        ) {
          prep = {
            ...prep,
            dossier: mergeProductDossier(
              prep.dossier,
              productResearch as Parameters<typeof mergeProductDossier>[1],
            ),
          };
        }

        // ANGLE SELECTION (issue #584): a multi-angle `yourEdge`/`yourClaim`
        // is resolved to ONE angle here, in code, before any prompt sees it.
        // Left to the writing prompt, the choice collapsed onto the most
        // writable angle on nearly every call (see _angles.ts). A one-angle
        // edge takes no call and reaches the prompt byte-identical to before.
        const rawTarget = target as Record<string, unknown>;
        const edgeField = edgeFieldOf(rawTarget);
        let draftTarget: T = target;
        let angleSelection: AngleSelection | null = null;
        if (opts.draftAngle) {
          if (edgeField) draftTarget = withSelectedAngle(target, edgeField, opts.draftAngle);
        } else if (edgeField) {
          const edge = rawTarget[edgeField] as string;
          const angles = splitEdgeAngles(edge);
          if (angles.length > 1) {
            angleSelection = await selectAngle({
              edge,
              prospectKey: def.toEmail(target),
              description: describeTargetForAngle(rawTarget, prep.dossier),
              playName: def.playName,
              cacheContext: angleCacheContext(rawTarget),
              assignment: angleAssignmentOf(rawTarget),
            });
            draftTarget = withSelectedAngle(target, edgeField, angleSelection.angle);
          } else if (angles.length === 1) {
            // No choice to make, but the draft still records which angle it
            // carries. The founder's send/regenerate verdict counts against
            // a lone angle exactly as it does against one of four.
            angleSelection = { index: 0, angle: angles[0]!, count: 1, method: "single" };
          }
        }

        // OFFER: the founder's offer made specific to this firm, written from
        // everything known about the person and the firm (_prospect-offer.ts).
        // The queue stores it on the row; anything else derives it here. A
        // writer skip (stored on the row, or this call's) is no offer: the
        // draft is held `no-offer` below.
        throwIfCancelled(opts.signal, `${def.playName} offer`);
        const offerLookup = await offerSetForDraft({
          target: target as object,
          dossier: prep.dossier,
          playName: def.playName,
          cfg,
          ...(queueRowApproved(opts.queueIds?.[index] ?? opts.queueId) ? { approved: true } : {}),
        });
        const offerSet = offerLookup && !isOfferSkipped(offerLookup) ? offerLookup : null;
        const offer = offerSet?.offer ?? null;
        const offerLines = withOpeningLine(offerBlock(offer, cfg, def.playName), offer, cfg, {
          email: def.toEmail(target),
          emailIndex: 0,
        });

        // Append SOCIAL PROOF block when any of the three optional fields is
        // set. Prompts treat it as conditional input: present only when set,
        // and the prompt picks ONE beat per email (never stacks).
        const proof = def.ownFounderFacts ? null : socialProofBlock();
        let inputBlock = def.buildInputBlock(draftTarget, prep, cfg, index);
        const roleNote = roleNoteLine(target);
        if (roleNote) inputBlock = `${inputBlock}\n${roleNote}`;
        if (offerLines) inputBlock = `${inputBlock}\n\n${offerLines}`;
        if (proof) inputBlock = `${inputBlock}\n\n${proof}`;
        // Same conditional shape for the damaging-admission beat: present only
        // when the founder wrote one AND this prospect drew the ~1-in-3 slot,
        // so the prompt has real material or none (and never a frequency to
        // keep, which it can't).
        const admission = def.ownFounderFacts ? null : admissionBlock(def.toEmail(target));
        if (admission) inputBlock = `${inputBlock}\n\n${admission}`;
        // VOICE: the founder's register card, when set. Same conditional
        // shape; the block's own budget line keeps it under the humanizer.
        const voice = voiceBlock("intro");
        if (voice) inputBlock = `${inputBlock}\n\n${voice.text}`;
        // LEARNED: founder-approved writing preferences for email first
        // touches (#813). Null until something is approved, so the prompt is
        // byte-identical to before on an install that has approved nothing.
        const learned = learningBlock({
          channel: "email",
          stage: "first_touch",
          cfg,
          email: def.toEmail(target),
          playName: def.playName,
          campaignAngle: opts.draftAngle,
          replaceProspectAngle: !!opts.draftAngle,
        });
        if (learned) inputBlock = `${inputBlock}\n\n${learned.text}`;
        // FORMAT: only when the trigger opted into a first-touch format. The
        // arm is a stable per-prospect hash (see _first-touch.ts), so an
        // untouched trigger's prompt is byte-identical to before.
        const formatKey = def.fixedOpening ? null : firstTouchArm(target, def.toEmail(target));
        const brief = formatKey === "brief";
        const titleForRegister =
          typeof (target as { title?: unknown }).title === "string"
            ? (target as { title: string }).title
            : null;
        if (brief) inputBlock = `${inputBlock}\n\n${briefFormatBlock(titleForRegister)}`;
        const bodyWordCap = brief ? Math.min(def.maxBodyWords, BRIEF_MAX_WORDS) : def.maxBodyWords;
        const bodySentenceCap = brief ? BRIEF_MAX_SENTENCES : undefined;
        // ANGLE (issue #356, lowest priority of the three draft paths: most
        // outbound is first-touch, so a stored angle_json is the exception,
        // not the rule): only present when a prior finder/synthesis run
        // already persisted one for this email, e.g. a re-contact. Missing →
        // no lookup cost beyond the read, no block, unchanged output.
        // Uses findProspectByEmail + getProspectById (not getProspectByEmail)
        // deliberately: both are already the lookup pair every play's
        // sendDraftedEmail call relies on, so every existing ledger test
        // double already implements them: no test churn to add this read.
        const existingProspectId = getLedger().findProspectByEmail(def.toEmail(target))?.id;
        const existingAngle =
          existingProspectId != null
            ? getLedger().getProspectById(existingProspectId)?.angle_json
            : null;
        const angleBlock = angleBlockFromJson(existingAngle ?? null);
        if (angleBlock && !opts.draftAngle) inputBlock = `${inputBlock}\n\n${angleBlock}`;
        // Surface a real first name when extractable so the prompt can
        // occasionally open with the greeting and the name. Absent → prompt rule
        // allows a bare greeting or a direct opener, never an invented name.
        const firstName = firstNameFrom(def.prospectMeta(target).name ?? null);
        if (firstName) {
          inputBlock = `${inputBlock}\n\nPROSPECT_FIRST_NAME: ${firstName}`;
        }
        // Include researched role and employer when available.
        const researchedLines = researchedRoleLines(target);
        if (researchedLines) inputBlock = `${inputBlock}\n\n${researchedLines}`;
        // Judge the known cohort demo-day schedule at draft time; omit when unknown.
        const demoDay = demoDayOf(rawTarget);
        const demoDayText = demoDayLine(demoDay);
        if (demoDayText) inputBlock = `${inputBlock}\n\n${demoDayText}`;
        if (opts.draftAngle)
          inputBlock += `\n\nSELECTED ANGLE: ${opts.draftAngle}\nBuild this draft around this argument. Preserve the play’s channel, tone, and factual constraints. Do not blend in other arguments.`;
        // Guard #2. The LLM draft, the paid call `prepare` was feeding.
        throwIfCancelled(opts.signal, `${def.playName} draft`);
        stampLearningInput(learned, inputBlock);
        const hardBanAllow = def.hardBans ? def.hardBanAllow?.(target, cfg, index) : undefined;
        const draftFlags = def.draftFlags
          ? (d: DraftedEmail) => def.draftFlags!(d, target, cfg, index)
          : undefined;
        const draft = await draftEmailFromPrompt({
          promptName: def.promptName,
          inputBlock,
          // The same cap lintEmail holds at, so an over-long first pass gets
          // one tighter redraft instead of becoming a lint-held send.
          maxBodyWords: bodyWordCap,
          hardBans: def.hardBans,
          ...(hardBanAllow ? { hardBanAllow } : {}),
          ...(draftFlags ? { extraLint: draftFlags } : {}),
          ...(bodySentenceCap !== undefined ? { maxBodySentences: bodySentenceCap } : {}),
          demoDay,
          offer: offer?.offer ?? null,
          ...(def.ownFounderFacts ? {} : { commitment: commitmentRules(cfg, def.playName) }),
        });

        const flags = [
          ...lintEmail(draft.subject, draft.body, bodyWordCap, bodySentenceCap, {
            demoDay,
            offer: offer?.offer ?? null,
            protect: hardBanAllow,
          }),
          ...(def.hardBans ? hardBanFlags(draft.body, hardBanAllow) : []),
          ...(draftFlags?.(draft) ?? []),
          ...(def.extraFlags?.(target, prep) ?? []),
          ...lintGrounding(target, prep),
          ...lintStaleEmail(target),
        ];
        // Cross-workspace hold, applied centrally so EVERY play gets it: a
        // soft flag (overridable on manual send) that keeps drain from auto-
        // sending to someone another workspace emailed this week.
        if (recentTouchElsewhere(def.toEmail(target))) flags.push(CONTACTED_ELSEWHERE_FLAG);
        // Not overridable: no first touch while another workspace's sequence
        // with them is live. The send checks again, so the draft goes once
        // that sequence has ended.
        if (
          liveCadenceElsewhere({
            email: def.toEmail(target),
            linkedinUrl: def.prospectMeta(target).linkedin_url ?? null,
          })
        )
          flags.push(LIVE_ELSEWHERE_FLAG);
        // Every message of an offer-making play opens with its offer: with a
        // brief to write one from and none written, the intro is held for the
        // founder to regenerate, as a follow-up is (`no-offer`).
        if (offerMissingHoldsSend(def.playName, offer, cfg)) flags.push(NO_OFFER_FLAG);
        let targetGeo = resolveCountryFromPayload(target);
        if (opts.queueId != null) {
          try {
            const savedRow = getLedger().getQueueRow?.(opts.queueId);
            const colCountry = parseCountryEntry(savedRow?.country);
            if (colCountry) {
              targetGeo = mergeCountry(targetGeo, {
                country: colCountry,
                source: savedRow?.country_source === "company" ? "company" : "profile",
              });
            }
          } catch {
            // test doubles without getQueueRow fall back to payload country
          }
        }
        if (isCountrySkipped(targetGeo.country, countriesOf(cfg))) flags.push(SKIPPED_COUNTRY_FLAG);

        // Check cancellation before the send, which bills and contacts the prospect.
        throwIfCancelled(opts.signal, `${def.playName} send`);
        const sendInput: Parameters<typeof sendDraftedEmail>[0] = {
          playName: def.playName,
          to: def.toEmail(target),
          draft,
          flags,
          prospectMeta: {
            ...def.prospectMeta(target),
            businessAddress: extractBusinessAddress(target),
            businessAddressSource: (target as { businessAddressSource?: string })
              .businessAddressSource,
            ...(targetGeo.country
              ? { country: targetGeo.country, country_source: targetGeo.source }
              : {}),
            // Read generically (mirrors the /queue route's prospectMeta): any
            // finder that stamps `title` on its target payload gets it
            // persisted without each play def naming the field.
            ...(typeof (target as { title?: unknown }).title === "string"
              ? { title: (target as { title: string }).title }
              : {}),
            // Persist useful research for reply drafting. hasDossierSignal excludes
            // serialized failures, which would otherwise suppress paid research by
            // registering as a cache hit.
            ...(hasDossierSignal(prep.dossier)
              ? { dossier_json: prep.dossier.slice(0, DOSSIER_SLICE) }
              : {}),
          },
          // Step-0 metadata: the play's own map, plus which angle this send
          // was built on (issue #584) so a human reading the row can tell.
          ...(() => {
            const metadata = {
              ...(def.metadata ? def.metadata(target) : {}),
              ...(angleSelection
                ? {
                    angleIndex: angleSelection.index,
                    angleCount: angleSelection.count,
                    angleMethod: angleSelection.method,
                    // The text too: an index goes stale the moment the edge
                    // is edited; the text is what the draft record keys on.
                    angleText: angleSelection.angle,
                  }
                : {}),
              ...(formatKey ? { firstTouchFormat: formatKey } : {}),
            };
            return Object.keys(metadata).length > 0 ? { metadata } : {};
          })(),
          // Same generic read as `title` above: any finder stamping the ICP
          // gate's verdict on its payload gets it enforced at step 0 and
          // persisted, without every play def naming the field.
          ...icpFromTarget(target),
          // A weak-fit offer nobody approved holds the send (offerHoldsSend).
          ...(offerHoldsSend(offer) ? { weakOffer: true } : {}),
          // An address that lands at none of their current companies.
          ...(emailMismatchHold(target) ? { emailMismatch: true } : {}),
          // A title that names another employer than their company.
          ...(titleCompanyHold(target) ? { titleConflict: true } : {}),
          dryRun: opts.dryRun,
        };
        // The provider is called only while the run still holds the row's claim.
        const marker = opts.sendMarker;
        const claimed = marker ? (opts.queueIds?.[index] ?? null) : null;
        const send =
          marker && claimed != null
            ? await withSendFence(
                { ledger: getLedger().ledgerFile(), queueId: claimed, marker },
                () => sendDraftedEmail(sendInput),
                () => getLedger().getQueueRow(claimed)?.send_started_at === marker,
              )
            : await sendDraftedEmail(sendInput);

        // The pool was the offer's own angles when the edge it was picked
        // from is them (the queue overlays them, `overlayOfferAngles`).
        const offerEdge = overlayOfferAngles({ offer: rawTarget["offer"] })["yourEdge"];
        const offerPool =
          !!edgeField && typeof offerEdge === "string" && rawTarget[edgeField] === offerEdge;
        const angle: DraftAngle | undefined =
          angleSelection && edgeField
            ? {
                text: angleSelection.angle,
                origin: offerPool ? "offer" : "configured",
                index: angleSelection.index,
                count: angleSelection.count,
                // Arm-assigned drafts are the controlled comparison; the
                // draft-version record keeps them apart from fit picks.
                ...(angleSelection.method === "arm" ? { assignment: "arm" as const } : {}),
                // The same fingerprint the rotate module stamps, so a
                // later regenerate/rotate treats this as a current pick.
                fingerprint: positioningFingerprint(rawTarget[edgeField] as string, rawTarget),
                history: [],
              }
            : undefined;
        // Before the enrolment: the sequence links the row it records.
        let introRowId: number | null = null;
        if (
          send.sent &&
          !opts.dryRun &&
          playMakesOffer(def.playName) &&
          !hasQueueRow(opts, index)
        ) {
          introRowId = recordIntroQueueRow({
            playName: def.playName,
            email: def.toEmail(target),
            target: target as object,
            offer,
            candidates: offerSet?.candidates ?? [],
            draft: {
              subject: draft.subject,
              body: draft.body,
              receiptIds: send.receiptIds,
              ...(angle ? { angle } : {}),
              ...(voice?.key ? { voiceKey: voice.key } : {}),
              ...(learned ? { learningKey: learned.key } : {}),
              ...(formatKey ? { formatKey } : {}),
            },
          });
        }
        if (
          send.sent &&
          (def.enrollCadence ||
            getSequence(def.playName)?.steps.some((s) => s.channel === "direct_mail"))
        ) {
          const prospect = getLedger().findProspectByEmail(def.toEmail(target));
          const queueSource = opts.queueSources?.[index] ?? opts.queueSource;
          const queueId = opts.queueIds?.[index] ?? opts.queueId ?? introRowId;
          // The sequence starts with the offer the intro opened with.
          if (prospect)
            enrollInCadence({
              prospectId: prospect.id,
              playName: def.playName,
              ...(queueSource !== undefined ? { queueSource } : {}),
              ...(queueId != null ? { queueId } : {}),
              ...(offer ? { offer, offerCandidates: offerSet?.candidates ?? [] } : {}),
            });
        }

        return {
          target,
          subject: draft.subject,
          body: draft.body,
          receiptIds: [...prep.receiptIds, ...send.receiptIds],
          sent: send.sent,
          flags,
          ...(prep.enrichmentFailed ? { enrichmentFailed: true } : {}),
          ...(voice?.key ? { voiceKey: voice.key } : {}),
          ...(learned ? { learningKey: learned.key } : {}),
          ...(formatKey ? { formatKey } : {}),
          ...(offer ? { offer } : {}),
          ...(offerSet?.derived ? { offerCandidates: offerSet.candidates } : {}),
          ...(angle ? { angle } : {}),
          ...(prep.extra ?? ({} as X)),
        } as PlayDraft<T, X>;
      } catch (err) {
        // One target's own mailbox is paused or full: the others still go.
        const held = senderHeldFlag(err, opts.targets.length);
        if (held) {
          return {
            target,
            subject: "",
            body: "",
            receiptIds: [],
            sent: false,
            flags: [held],
            ...(def.errorExtra ?? ({} as X)),
          } as PlayDraft<T, X>;
        }
        // Daily-cap deferral is not a per-target failure: propagate so the
        // caller (drain / SSE run) leaves remaining targets queued.
        if (isSendDeferred(err)) throw err;
        // Neither is a cancellation: swallowing it here would turn every
        // remaining target into an errorDraft and let the run finish 'done'.
        // Propagating instead is what makes the run row land 'cancelled'.
        if (isRunCancelled(err)) throw err;
        logTargetError({ playName: def.playName, to: def.toEmail(target), err });
        return {
          target,
          ...errorDraft((err as Error)?.message),
          ...(def.errorExtra ?? ({} as X)),
        } as PlayDraft<T, X>;
      }
    },
    // parallelMap's per-completion hook: forward through if the caller wired
    // a progress sink. Stays in completion order (not index order); the SSE
    // consumer keys by the `index` arg.
    opts.onProgress ? (_target, result, index) => opts.onProgress?.(index, result) : undefined,
  );

  return { drafted };
}

/**
 * True when the target was drawn from a queue row: the drain (`queueSource`)
 * and a /run batch loaded from the queue (`queueSources`, null for a row the
 * founder typed) name its source, and those callers flip their own row.
 */
function hasQueueRow(
  opts: {
    queueSource?: string | null;
    queueSources?: ReadonlyArray<string | null | undefined>;
  },
  index: number,
): boolean {
  const source = opts.queueSources ? opts.queueSources[index] : opts.queueSource;
  return typeof source === "string";
}

/** Dedupe key of a queue row recorded for an intro sent from none: the address, as the CSV import keys its rows. */
export function introQueueDedupeKey(email: string): string {
  return `email:${email.trim().toLowerCase()}`;
}

/**
 * Keep a sent queue row for an intro that went out from no queue row (a
 * typed /run list, the CLI), so /queue has a record of every intro and the
 * sequence a link to the row it started from (its research input). The row
 * is the target as sent, with the address and the offer the intro opened
 * with, linked to the prospect. An unsent row under the same key (the
 * person queued by an import) is taken over instead: its payload is kept
 * and the sent offer replaces its own. Returns the row's id, null when none
 * was recorded.
 *
 * The status write records a machine disposition (`decided_by = 'machine'`),
 * and every approval rate and the ICP few-shot pool count human decisions
 * only (`humanDecisionWhereSql`), so the row reads as no review. The draft
 * is stored as an unattended send (`auto_sent`), as the drain stores its
 * own. Best-effort: the email already went out, so a failure here is logged.
 */
function recordIntroQueueRow(input: {
  playName: string;
  email: string;
  target: object;
  offer: ProspectOffer | null;
  candidates: ProspectOffer[];
  draft: {
    subject: string;
    body: string;
    receiptIds: number[];
    angle?: DraftAngle;
    voiceKey?: string;
    learningKey?: string;
    formatKey?: FirstTouchFormat;
  };
}): number | null {
  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (!email) return null;
  try {
    const ledger = getLedger();
    const dedupeKey = introQueueDedupeKey(email);
    const offerFields = input.offer
      ? {
          offer: input.offer,
          ...(input.candidates.length > 0 ? { offerCandidates: input.candidates } : {}),
        }
      : {};
    let id = ledger.enqueueTarget({
      playName: input.playName,
      payload: { ...input.target, email, ...offerFields },
      dedupeKey,
      source: "manual",
      notes: "recorded at send: the intro went out from no queue row",
    });
    let sent = false;
    if (id == null) {
      const existing = ledger.getQueueRowByDedupe(input.playName, dedupeKey);
      if (!existing) return null;
      id = existing.id;
      sent = existing.status === "sent";
      if (!sent) {
        let payload: Record<string, unknown> = { ...input.target };
        try {
          const parsed: unknown = JSON.parse(existing.payload_json);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            payload = parsed as Record<string, unknown>;
        } catch {
          // An unreadable payload is replaced by the target as sent.
        }
        // A whole-payload write: the sent offer replaces the row's own whole.
        if (input.offer) {
          delete payload["offer"];
          delete payload["offerCandidates"];
        }
        // Refused whole while a send or drain lease holds the row. The intro
        // already went out, so the row is still recorded sent, or a drain
        // could reach this person again; its holder's payload stays.
        const written = ledger.updateQueuePayload({
          id,
          payload: { ...payload, email, ...offerFields },
        });
        if (written === "busy") {
          logEvent("intro.queue-row.payload-busy", { play: input.playName, queueId: id }, "warn");
        }
      }
    }
    if (!sent) {
      const row = id;
      // The email was the first touch: a row on the call channel, new or
      // waiting there already, leaves First calls and is recorded as sent.
      // One write, so the row is never left off Call and still unsent.
      ledger.inTransaction(() => {
        if (channelOf(ledger.getQueueRow(row)?.channel) === "call")
          ledger.setQueueChannel(row, "email");
        ledger.setQueueDraft({
          id: row,
          draft: { ...input.draft, flags: [], sent: true, dryRun: false },
          sentBy: "machine",
        });
        ledger.setQueueStatus({ id: row, status: "sent" });
      });
    }
    const prospect = ledger.findProspectByEmail(email);
    if (prospect) ledger.setQueueProspectId(id, prospect.id);
    return id;
  } catch (err) {
    logEvent(
      "error.swallowed",
      {
        kind: "intro-queue-row",
        play: input.playName,
        message_120: ((err as Error).message ?? "").slice(0, 120),
      },
      "warn",
    );
    return null;
  }
}

/**
 * The common `prepare` body for plays that personalize via `safeEnrich` (cached
 * by email, never throws) and, on real sends only, a `deepResearch` dossier.
 * Pass `research` only when you want the research call to fire: callers gate it
 * on `!dryRun` (and, for accelerator-batch, on a launch URL being present).
 *
 * `signal` is forwarded by every play's `prepare`: this is the one place two
 * paid calls sit back to back, so a run cancelled during the enrich must not go
 * on to buy the dossier.
 */
/** A 429 is retried at most this many times before the row's draft errors. */
const RESEARCH_RATE_LIMIT_RETRIES = 2;
/** Spread so the rows a drain runs in parallel do not all retry in the same second. */
const RESEARCH_RETRY_JITTER_MS = 5_000;

/** Resolves after `ms`, or as soon as `signal` aborts, so a cancel never waits out the limit. */
export function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
let researchSleep = cancellableSleep;
/** Test-only: replace the rate-limit back-off sleep. */
export function _setResearchSleep(fn: (ms: number, signal?: AbortSignal) => Promise<void>): void {
  researchSleep = fn;
}

/**
 * deepResearch that waits out a rate limit. OneShot limits per wallet, so a
 * drain's parallel rows plus a scheduler sweep on the same wallet can draw a
 * 429 `retry_after: 60`; failing the row then turns a minute's wait into an
 * error draft. Waits `retry_after` (plus jitter) and retries at most twice,
 * as the newsfeed client does. Any other error still throws.
 */
async function researchWaitingOutRateLimit(
  input: Parameters<typeof deepResearch>[0],
  ctx: Parameters<typeof deepResearch>[1],
  signal?: AbortSignal,
): ReturnType<typeof deepResearch> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await deepResearch(input, ctx);
    } catch (err) {
      const retryAfterS = rateLimitRetryAfterS(err);
      if (retryAfterS === null || attempt >= RESEARCH_RATE_LIMIT_RETRIES) throw err;
      logEvent("research.rate_limited", {
        play: ctx.playName,
        retry_after_s: retryAfterS,
        attempt,
      });
      await researchSleep(
        retryAfterS * 1000 + Math.floor(Math.random() * RESEARCH_RETRY_JITTER_MS),
        signal,
      );
      throwIfCancelled(signal, `${ctx.playName} research`);
    }
  }
}

export async function standardEnrich(opts: {
  playName: string;
  enrichInput: Parameters<typeof safeEnrich>[0];
  enrichSlice: number;
  research?: { topic: string; slice?: number };
  signal?: AbortSignal;
}): Promise<Prepared> {
  const receiptIds: number[] = [];

  throwIfCancelled(opts.signal, `${opts.playName} enrich`);
  const enr = await safeEnrich(opts.enrichInput, { playName: opts.playName });
  if (enr.receiptId) receiptIds.push(enr.receiptId);
  const enrichmentFailed = (enr.result as { status?: string }).status === "failed";
  let dossier = JSON.stringify(enr.result, null, 2).slice(0, opts.enrichSlice);

  if (opts.research) {
    throwIfCancelled(opts.signal, `${opts.playName} research`);
    // Research adds context to a dossier the enrichment already grounds: a
    // research job that fails or outlasts its timeout drafts without it
    // instead of turning the row into an error draft. A cancelled run still
    // stops here.
    try {
      const research = await researchWaitingOutRateLimit(
        { topic: opts.research.topic, depth: "quick" },
        { playName: opts.playName },
        opts.signal,
      );
      receiptIds.push(research.receiptId);
      dossier +=
        "\n\n---\n\n" +
        JSON.stringify(research.result, null, 2).slice(0, opts.research.slice ?? 4000);
    } catch (err) {
      if (isRunCancelled(err)) throw err;
      throwIfCancelled(opts.signal, `${opts.playName} research`);
      logEvent(
        "research.skipped",
        { play: opts.playName, message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
    }
  }

  return { receiptIds, dossier, ...(enrichmentFailed ? { enrichmentFailed: true } : {}) };
}

/**
 * Hold a draft when enrichment failed and no other prospect-specific evidence
 * is available. A real title, bio, or researched role can still ground a draft;
 * a serialized enrichment failure cannot. Send holds depend on lint flags,
 * so the enrichment-failed UI badge alone is insufficient.
 */
export function lintGrounding(target: unknown, prep: { enrichmentFailed?: boolean }): string[] {
  if (!prep.enrichmentFailed) return [];
  const row = target as {
    title?: unknown;
    attendeeBio?: unknown;
    role?: unknown;
    currentRole?: unknown;
  };
  // A researched current role is the strongest grounding a row can carry.
  const hasOwnGrounding =
    nonBlank(row?.title) || nonBlank(row?.attendeeBio) || nonBlank(row?.currentRole);
  return hasOwnGrounding ? [] : ["ungrounded"];
}

/** "CURRENT ROLE: … / COMPANY FACTS: …" for a researched row, else "". */
export function researchedRoleLines(target: unknown): string {
  const row = target as { currentRole?: unknown; companyFacts?: unknown };
  const lines: string[] = [];
  if (nonBlank(row?.currentRole)) lines.push(`CURRENT ROLE: ${String(row.currentRole).trim()}`);
  if (nonBlank(row?.companyFacts)) lines.push(`COMPANY FACTS: ${String(row.companyFacts).trim()}`);
  return lines.join("\n");
}

/** "O'Hara Group" ≡ "O'HARA Group": case, punctuation and legal suffixes never count. Mirrors find's `normalizeCompany`. */
function companyKey(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(
      /\b(?:group|inc|incorporated|llc|ltd|limited|co|corp|corporation|gmbh|sas|srl|plc|ag|the)\b/g,
      " ",
    )
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * The stored address is at a company the research says this person has
 * left. Never swapped (dedupe, verification and consent history are keyed on
 * it); surfaced as a soft review flag with the researched work email in the
 * dossier, so the founder decides.
 */
export function lintStaleEmail(target: unknown): string[] {
  const row = target as {
    email?: unknown;
    companyAtFinder?: unknown;
    companyDomainAtFinder?: unknown;
    companyDomain?: unknown;
    personResearch?: unknown;
  };
  const research = row?.personResearch;
  if (!isPersonResearchDossier(research) || research.status === "unavailable") return [];
  const email = typeof row.email === "string" ? row.email.trim().toLowerCase() : "";
  const emailDomain = email.includes("@") ? email.split("@")[1]! : "";
  if (!emailDomain) return [];
  const finderCompany = companyKey(row.companyAtFinder);
  if (!finderCompany) return [];
  const finderDomain = String(row.companyDomainAtFinder ?? row.companyDomain ?? "")
    .trim()
    .toLowerCase();
  const domainIsFinders = finderDomain !== "" && emailDomain === finderDomain;
  const matching = research.organizations.filter((o) => companyKey(o.name) === finderCompany);
  // Someone who left and later returned to the finder's company still works there.
  const finderCompanyEnded = matching.length > 0 && matching.every((o) => !o.current);
  return domainIsFinders && finderCompanyEnded ? [FORMER_EMPLOYER_EMAIL_FLAG] : [];
}

function nonBlank(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * A finder that inferred the prospect's role (the first practitioner on their
 * team page) says so on the row: the draft must not state the role as fact.
 */
export function roleNoteLine(target: unknown): string | null {
  const note = (target as { nameSourceNote?: unknown } | null)?.nameSourceNote;
  if (typeof note !== "string" || !note.trim()) return null;
  return `ROLE NOTE: ${note.trim()} Do not say they own or run it.`;
}
