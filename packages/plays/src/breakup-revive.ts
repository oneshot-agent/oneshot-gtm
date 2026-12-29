import {
  getLedger,
  isRunCancelled,
  isSendDeferred,
  loadConfig,
  throwIfCancelled,
} from "@oneshot-gtm/core";
import {
  draftEmailFromPrompt,
  errorDraft,
  lintEmail,
  logTargetError,
  sendDraftedEmail,
  senderHeldFlag,
  learningBlock,
  stampLearningInput,
  voiceBlock,
} from "./_lib.ts";

const PLAY_NAME = "breakup-revive";

export interface BreakupReviveTarget {
  name: string | null;
  email: string;
  company: string | null;
  daysCold: number;
  lastEventAt: string | null;
  linkedinUrl?: string | null;
  phone?: string | null;
}

export interface BreakupReviveOptions {
  dryRun: boolean;
  /**
   * When provided, skip the ledger scan and use these prospects directly.
   * The queue-based flow (`find breakup-revive` → `find drain breakup-revive`)
   * goes through this path. When omitted, fall back to scanning the ledger.
   */
  targets?: BreakupReviveTarget[];
  /** Min days since last activity to consider cold. Default 60. (Ledger-scan mode only.) */
  minDays?: number;
  /** Max days since last activity to consider revivable. Default 90. (Ledger-scan mode only.) */
  maxDays?: number;
  /** Hard cap on prospects to revive in one run. Default 25. */
  limit?: number;
  /** Optional value drop to lead with (a new feature, a benchmark, a case study you can offer). */
  valueDrop?: string;
  /** Abort signal for the run: see `runEmailPlay`'s `signal`. */
  signal?: AbortSignal;
  /** Explicit draft argument chosen by the user; bypasses automatic angle selection. */
  draftAngle?: string;
  /** The id of the queue row being sent (queue drain); see `runEmailPlay`. */
  queueId?: number | null;
  /** Per target, the id of its queue row (a /run batch from the queue); see `runEmailPlay`. */
  queueIds?: ReadonlyArray<number | null | undefined>;
  /** Called after each target completes, with the target's original index. */
  onProgress?: (index: number, draft: BreakupReviveDraft) => void;
}

export interface BreakupReviveDraft {
  prospectEmail: string | null;
  prospectName: string | null;
  daysCold: number;
  subject: string;
  body: string;
  receiptIds: number[];
  sent: boolean;
  flags: string[];
  originalTargetIndex?: number;
  /** Fingerprint of the approved learned-guidance set in the prompt (#813); absent when none applied. */
  learningKey?: string | null;
}

export async function runBreakupRevive(
  opts: BreakupReviveOptions,
): Promise<{ drafted: BreakupReviveDraft[] }> {
  const cfg = loadConfig();
  if (!cfg.founderName || !cfg.productOneLiner) {
    throw new Error("founder profile incomplete. Run: oneshot-gtm config founder");
  }

  const targets = opts.targets ?? ledgerScanTargets(opts);
  const drafted: BreakupReviveDraft[] = [];
  // A revive is a breakup-class touch: the voice card's no-aphorism budget.
  const voice = voiceBlock("breakup");

  for (const [index, t] of targets.entries()) {
    if (!t.email) continue;
    const learned = learningBlock({
      channel: "email",
      stage: "follow_up",
      cfg,
      email: t.email,
      playName: PLAY_NAME,
      campaignAngle: opts.draftAngle,
      replaceProspectAngle: !!opts.draftAngle,
    });
    let result: BreakupReviveDraft;
    try {
      // Custom serial loop, so it repeats runEmailPlay's guards itself.
      throwIfCancelled(opts.signal, `${PLAY_NAME} draft`);
      const draft = await draftEmailFromPrompt({
        promptName: "breakup-revive-email",
        maxBodyWords: 80,
        followUp: true,
        inputBlock: ((input: string) => {
          stampLearningInput(learned, input);
          return input;
        })(
          [
            ...(opts.draftAngle
              ? [
                  `SELECTED ANGLE: ${opts.draftAngle}`,
                  "Build the draft around this argument while preserving the play’s channel, tone, and factual constraints.",
                ]
              : []),
            `FOUNDER: ${cfg.founderName}`,
            `PRODUCT: ${cfg.productOneLiner}`,
            `PROSPECT: ${t.name ?? "(unknown)"} at ${t.company ?? "(unknown)"}`,
            `DAYS SINCE LAST ACTIVITY: ${t.daysCold}`,
            `OPTIONAL VALUE DROP: ${opts.valueDrop ?? "(none — go with a probe question instead)"}`,
            ...(voice ? ["", voice.text] : []),
            ...(learned ? ["", learned.text] : []),
          ].join("\n"),
        ),
      });

      const flags = lintEmail(draft.subject, draft.body, 80, undefined, { followUp: true });

      throwIfCancelled(opts.signal, `${PLAY_NAME} send`);
      const send = await sendDraftedEmail({
        playName: PLAY_NAME,
        to: t.email,
        queueId: opts.queueIds?.[index] ?? opts.queueId ?? null,
        draft,
        flags,
        prospectMeta: {
          name: t.name,
          email: t.email,
          company: t.company,
          linkedin_url: t.linkedinUrl ?? null,
          phone: t.phone ?? null,
          source: "breakup-revive",
        },
        metadata: { daysCold: t.daysCold, lastEventAt: t.lastEventAt },
        dryRun: opts.dryRun,
        // Re-engaging an already-contacted cold prospect is the whole point:
        // opt out of the cross-play first-touch guard.
        allowRecontact: true,
      });

      result = {
        prospectEmail: t.email,
        prospectName: t.name,
        daysCold: t.daysCold,
        subject: draft.subject,
        body: draft.body,
        receiptIds: send.receiptIds,
        sent: send.sent,
        flags,
        originalTargetIndex: index,
        ...(learned ? { learningKey: learned.key } : {}),
      };
    } catch (err) {
      // Everyone here has a sender already: one paused or full mailbox holds
      // its own people, and the rest still go.
      const held = senderHeldFlag(err, targets.length);
      // Daily-cap deferral is not a per-target failure: abort the run so the
      // caller leaves remaining targets queued instead of stamping error drafts.
      if (!held && isSendDeferred(err)) throw err;
      // Same for a cancellation: propagate so the run row lands 'cancelled'.
      if (isRunCancelled(err)) throw err;
      if (!held) logTargetError({ playName: PLAY_NAME, to: t.email, err });
      const stub = held
        ? { subject: "", body: "", receiptIds: [], sent: false, flags: [held] }
        : errorDraft((err as Error)?.message);
      result = {
        prospectEmail: t.email,
        prospectName: t.name,
        daysCold: t.daysCold,
        subject: stub.subject,
        body: stub.body,
        receiptIds: stub.receiptIds,
        sent: stub.sent,
        flags: stub.flags,
        originalTargetIndex: index,
      };
    }
    drafted.push(result);
    // Keep observer failures distinct from a target's draft/send failure. In
    // particular, do not manufacture a second error draft and callback.
    opts.onProgress?.(index, result);
  }

  return { drafted };
}

function ledgerScanTargets(opts: BreakupReviveOptions): BreakupReviveTarget[] {
  const ledger = getLedger();
  const cold = ledger.listColdProspects({
    minDaysSinceLastEvent: opts.minDays ?? 60,
    maxDaysSinceLastEvent: opts.maxDays ?? 90,
    ...(opts.limit ? { limit: opts.limit } : {}),
  });
  return cold
    .filter((p): p is typeof p & { email: string } => p.email != null)
    .map((p) => ({
      name: p.name,
      email: p.email,
      company: p.company,
      daysCold: p.last_event_at
        ? Math.floor((Date.now() - new Date(p.last_event_at).getTime()) / (24 * 3600 * 1000))
        : 0,
      lastEventAt: p.last_event_at,
      linkedinUrl: p.linkedin_url ?? null,
      phone: p.phone ?? null,
    }));
}
