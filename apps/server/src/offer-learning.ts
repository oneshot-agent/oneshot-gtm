import {
  OFFER_REVISION_MIN_CONVERSATIONS,
  currentWorkspaceName,
  demoMode,
  getLedger,
  getReplyReviewStore,
  learningScopeKey,
  loadConfig,
  logEvent,
  namedOfferBody,
  namedOfferBodyHash,
  namedOffersOf,
  offerRevisionEvidence,
  productBriefText,
  tryReserveDailySpend,
  type NamedOfferBody,
  type OfferRevisionEvidence,
  type OneShotConfig,
} from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import {
  CALL_OUTCOMES,
  type LearningEvidenceSample,
  type NamedOffer,
  type OfferNoteCount,
} from "@oneshot-gtm/shared-types";

/**
 * Revised named offers (learning kind `offer`), proposed on the scheduler
 * tick. The model is asked at most once a day per offer, and only when a
 * conversation was logged since its last run. Its answer is stored as a
 * pending proposal only if a Setup save would take it; approval alone
 * changes the offer (`learning-offer.ts` in core).
 */
const COOLDOWN_MS = 24 * 60 * 60_000;
/** Bounds a crashed process's lease; the model call is far shorter. */
const LEASE_MS = 5 * 60_000;
const NOTE_CHARS = 300;

const jobOf = (offerId: string) => `offer:${offerId}`;

const noted = (notes: OfferNoteCount[]) =>
  notes.map((n) => ({ text: n.text.slice(0, NOTE_CHARS), count: n.count }));

/** All the model is given of a call is what the founder confirmed. A name is a label: left out. */
export function offerRevisionInput(
  cfg: OneShotConfig,
  offer: NamedOffer,
  evidence: OfferRevisionEvidence,
) {
  return {
    product: cfg.productOneLiner,
    brief: productBriefText(cfg),
    offer: namedOfferBody(offer),
    conversations: evidence.conversations,
    outcomes: evidence.outcomes,
    objections: noted(evidence.objections),
    currentProcess: noted(evidence.currentProcess),
    nextSteps: noted(evidence.nextSteps),
  };
}

/**
 * The revised body when a Setup save would take it as this offer's
 * (`mergeNamedOffers`: every field present, within the limits, no amount of
 * money), with the id and name it has now and a body that differs from
 * today's. Null otherwise, whatever the model said.
 */
export async function checkedOfferRevision(
  cfg: { offers?: unknown },
  offer: NamedOffer,
  revised: unknown,
): Promise<NamedOfferBody | null> {
  if (!revised || typeof revised !== "object" || Array.isArray(revised)) return null;
  // Loaded here, not at the top: the scheduler's own imports stay clear of the API routes.
  const { mergeNamedOffers, SetupValidationError } = await import("./api/setup.ts");
  const offers = namedOffersOf(cfg);
  const candidate = { id: offer.id, name: offer.name, ...revised } as NamedOffer;
  let saved: NamedOffer[] | undefined;
  try {
    saved = mergeNamedOffers(
      offers.map((o) => (o.id === offer.id ? candidate : o)),
      offers,
    );
  } catch (err) {
    if (err instanceof SetupValidationError) return null;
    throw err;
  }
  const next = saved?.find((o) => o.id === offer.id);
  if (!next || next.name !== offer.name) return null;
  return namedOfferBodyHash(next) === namedOfferBodyHash(offer) ? null : namedOfferBody(next);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function offerRevisionSummary(e: OfferRevisionEvidence): string {
  const ended = CALL_OUTCOMES.filter((o) => e.outcomes[o.outcome])
    .map((o) => `${e.outcomes[o.outcome]} ${o.title.toLowerCase()}`)
    .join(", ");
  const notes = [
    plural(e.objections.length, "objection"),
    plural(e.currentProcess.length, "current-process note"),
    plural(e.nextSteps.length, "next step"),
  ].join(", ");
  return `${plural(e.conversations, "conversation")} under version ${e.version} (${ended}). You confirmed ${notes}.`;
}

const samplesOf = (label: string, notes: OfferNoteCount[]): LearningEvidenceSample[] =>
  notes.map((n) => ({ label: `${label} (${n.count})`, text: n.text.slice(0, NOTE_CHARS) }));

/**
 * A pending revision whose offer was edited or removed since can no longer
 * be approved: it goes stale, as a proposal does when an approval moves the
 * value it was made against.
 */
function retireMoved(offers: NamedOffer[], now: string): void {
  const learning = getLedger().learning;
  for (const p of learning.list({ kind: "offer", status: "pending" })) {
    const offer = offers.find((o) => o.id === p.scope.offerId);
    if (!offer || namedOfferBodyHash(offer) !== p.baselineKey)
      learning.markStale("offer", learningScopeKey("offer", p.scope), now);
  }
}

async function proposeRevision(cfg: OneShotConfig, offer: NamedOffer, now: number) {
  const ledger = getLedger();
  const evidence = offerRevisionEvidence(ledger.learning.db, offer);
  // Evidence first, before the lease: too few conversations never spend the cooldown or a model call.
  if (!evidence || evidence.callIds.length < OFFER_REVISION_MIN_CONVERSATIONS) return false;
  const job = jobOf(offer.id);
  const newest = Math.max(...evidence.callIds);
  // The notes read last time, with nothing logged since, would get the same answer.
  if (newest <= ledger.learning.jobState(job).watermark) return false;
  const token = ledger.learning.claimJob(job, now, { cooldownMs: COOLDOWN_MS, leaseMs: LEASE_MS });
  if (!token) return false;
  let reservation: ReturnType<typeof tryReserveDailySpend> | undefined;
  try {
    reservation = tryReserveDailySpend(1);
    if (!reservation.granted) {
      ledger.learning.failJob(job, token, "Paused by the daily spend limit; will retry.");
      logEvent("learning.offer.spend_capped", {}, "warn");
      return false;
    }
    const response = await complete({
      messages: [
        { role: "system", content: loadPrompt("learning-offer") },
        { role: "user", content: JSON.stringify(offerRevisionInput(cfg, offer, evidence)) },
      ],
      temperature: 0.2,
      maxTokens: 900,
      timeoutMs: 60_000,
    });
    const parsed = tryParseJsonObject<{ revised?: unknown }>(response.content, {});
    const body = await checkedOfferRevision(cfg, offer, parsed.revised);
    const dedupeKey = body ? `${offer.id}:${namedOfferBodyHash(body)}` : "";
    const scope = { offerId: offer.id };
    const proposal =
      body &&
      !ledger.learning.wasJustDismissed("offer", dedupeKey, learningScopeKey("offer", scope))
        ? ledger.learning.insert({
            kind: "offer",
            scope,
            current: offer,
            proposed: body,
            evidence: {
              refs: evidence.callIds.map((id) => ({ type: "call", id })),
              samples: [
                ...samplesOf("Objection", evidence.objections),
                ...samplesOf("Current process", evidence.currentProcess),
                ...samplesOf("Next step", evidence.nextSteps),
              ],
              counts: { conversations: evidence.conversations, version: evidence.version },
              method: "confirmed-call-notes",
            },
            evidenceSummary: offerRevisionSummary(evidence),
            baselineKey: namedOfferBodyHash(offer),
            dedupeKey,
            createdAt: new Date(now).toISOString(),
          })
        : null;
    ledger.learning.finishJob(job, token, { watermark: newest, now: new Date(now).toISOString() });
    logEvent("learning.offer.evaluated", {
      conversations: evidence.conversations,
      proposed: !!proposal,
    });
    return !!proposal;
  } catch {
    // A provider error can carry response text: keep it out of logs and the job row.
    ledger.learning.failJob(job, token, "Could not evaluate an offer revision; will retry.");
    logEvent("learning.offer.failed", {}, "warn");
    return false;
  } finally {
    if (reservation?.granted) reservation.release();
  }
}

/** Returns the number proposed. */
export async function refreshOfferLearning(now = Date.now()): Promise<number> {
  if (demoMode()) return 0;
  // The workspace's learning pause covers every source, this one included.
  if (!getReplyReviewStore().learning.status(currentWorkspaceName()).enabled) return 0;
  const cfg = loadConfig();
  const offers = namedOffersOf(cfg);
  retireMoved(offers, new Date(now).toISOString());
  let proposed = 0;
  for (const offer of offers) if (await proposeRevision(cfg, offer, now)) proposed++;
  return proposed;
}
