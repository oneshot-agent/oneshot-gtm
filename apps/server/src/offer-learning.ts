import { createHash } from "node:crypto";
import {
  OFFER_REVISION_MIN_CONVERSATIONS,
  completeLearningDecision,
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
  withConfigLock,
  type NamedOfferBody,
  type OfferRevisionEvidence,
  type OneShotConfig,
} from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import {
  CALL_OUTCOMES,
  NAMED_OFFER_BODY_FIELDS,
  type LearningEvidenceSample,
  type NamedOffer,
  type OfferNoteCount,
} from "@oneshot-gtm/shared-types";

/**
 * Revised named offers (learning kind `offer`), proposed on the scheduler
 * tick. The model is asked at most once a day per offer, and only when the
 * confirmed notes differ from those of its last run. Its answer is stored as
 * a pending proposal only if a Setup save would take it; approval alone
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
    objections: noted(evidence.objections),
    currentProcess: noted(evidence.currentProcess),
    nextSteps: noted(evidence.nextSteps),
  };
}

/** Each number whole, its decimals included and thousands commas dropped: 1.5 is not 1 and 5. */
const numbersIn = (texts: Array<string | undefined>): string[] =>
  texts.flatMap((text) =>
    (text?.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,(?=\d{3}(?!\d))/g, "")),
  );

/**
 * The revised body when a Setup save would take it as this offer's
 * (`mergeNamedOffers`: every field present, within the limits, no amount of
 * money), with the id and name it has now and a body that differs from
 * today's. It may not drop the audience, nor state a number that is in
 * neither today's body nor `notes`, the confirmed notes the model was given.
 * Null otherwise, whatever the model said.
 */
export async function checkedOfferRevision(
  cfg: { offers?: unknown },
  offer: NamedOffer,
  revised: unknown,
  notes: string[],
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
  if (!next || next.name !== offer.name || (offer.audience && !next.audience)) return null;
  const known = new Set(numbersIn([...NAMED_OFFER_BODY_FIELDS.map((f) => offer[f]), ...notes]));
  if (numbersIn(NAMED_OFFER_BODY_FIELDS.map((f) => next[f])).some((n) => !known.has(n)))
    return null;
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

const bodyHash = (value: unknown): string | null =>
  value && typeof value === "object" ? namedOfferBodyHash(value as NamedOfferBody) : null;

/**
 * Bring each offer's proposals in line with what the config holds. An
 * approval or a roll back writes the config, then records itself: one
 * interrupted in between is recorded here, so it shows in the history and
 * can be rolled back. A pending revision whose offer was otherwise edited or
 * removed can no longer be approved and goes stale.
 */
function retireMoved(now: string): void {
  const ledger = getLedger();
  withConfigLock(() => {
    const active = new Map(
      namedOffersOf(loadConfig()).map((o) => [o.id, namedOfferBodyHash(o)] as const),
    );
    for (const p of ledger.learning.list({ kind: "offer", status: "pending" })) {
      const body = active.get(p.scope.offerId ?? "");
      if (body && body === bodyHash(p.proposed))
        ledger.transaction(() => completeLearningDecision(ledger, p, "approve", p.proposed, now));
      else if (body !== p.baselineKey)
        ledger.learning.markStale("offer", learningScopeKey("offer", p.scope), now);
    }
    // Only an offer's latest approval can be rolled back, so only it can be half rolled back.
    const latest = new Set<string>();
    const approved = ledger.learning
      .list({ kind: "offer", status: "approved" })
      .toSorted((a, b) => (b.appliedAt ?? "").localeCompare(a.appliedAt ?? ""));
    for (const p of approved) {
      const id = p.scope.offerId ?? "";
      if (latest.has(id)) continue;
      latest.add(id);
      if (active.has(id) && active.get(id) === bodyHash(p.current))
        ledger.transaction(() => completeLearningDecision(ledger, p, "rollback", undefined, now));
    }
  });
}

/** 48 bits of a hash of everything a run reads: equal means the model would be asked the same. */
function evidenceMark(evidence: OfferRevisionEvidence): number {
  const { version, callIds, objections, currentProcess, nextSteps } = evidence;
  const read = JSON.stringify([version, callIds, objections, currentProcess, nextSteps]);
  return Number.parseInt(createHash("sha256").update(read).digest("hex").slice(0, 12), 16);
}

async function proposeRevision(cfg: OneShotConfig, offer: NamedOffer, now: number) {
  const ledger = getLedger();
  const evidence = offerRevisionEvidence(ledger.learning.db, offer);
  // Evidence first, before the lease: too few conversations never spend the cooldown or a model call.
  if (!evidence || evidence.callIds.length < OFFER_REVISION_MIN_CONVERSATIONS) return false;
  const job = jobOf(offer.id);
  const mark = evidenceMark(evidence);
  if (mark === ledger.learning.jobState(job).watermark) return false;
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
    const input = offerRevisionInput(cfg, offer, evidence);
    const response = await complete({
      messages: [
        { role: "system", content: loadPrompt("learning-offer") },
        { role: "user", content: JSON.stringify(input) },
      ],
      temperature: 0.2,
      maxTokens: 900,
      timeoutMs: 60_000,
    });
    // Paused while the model answered: nothing is stored, and the notes are read again later.
    if (!getReplyReviewStore().learning.status(currentWorkspaceName()).enabled) {
      ledger.learning.failJob(job, token, "Learning was paused; will retry.");
      return false;
    }
    const parsed = tryParseJsonObject<{ revised?: unknown } | null>(response.content, null);
    // Prose or broken JSON is a failed run, retried later: only an answer says "no change".
    if (!parsed || typeof parsed !== "object" || !("revised" in parsed))
      throw new Error("Invalid offer revision response");
    const notes = [...input.objections, ...input.currentProcess, ...input.nextSteps];
    const body = await checkedOfferRevision(
      cfg,
      offer,
      parsed.revised,
      notes.map((n) => n.text),
    );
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
    ledger.learning.finishJob(job, token, { watermark: mark, now: new Date(now).toISOString() });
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
  retireMoved(new Date(now).toISOString());
  let proposed = 0;
  for (const { id } of namedOffersOf(loadConfig())) {
    // Read again for each offer: a pause or a Setup save can land while the model answers.
    if (!getReplyReviewStore().learning.status(currentWorkspaceName()).enabled) break;
    const cfg = loadConfig();
    const offer = namedOffersOf(cfg).find((o) => o.id === id);
    if (offer && (await proposeRevision(cfg, offer, now))) proposed++;
  }
  return proposed;
}
