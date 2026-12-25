import {
  type InfluencerAskKind,
  isRunCancelled,
  loadConfig,
  parallelMap,
  throwIfCancelled,
} from "@oneshot-gtm/core";
import { buildFollowUpEmail, getStep0MetadataField, registerSequence } from "./_cadence.ts";
import {
  INFLUENCER_PLAY,
  influencerAskFor,
  influencerAskLines,
  influencerAsksOf,
  influencerDraftChannel,
  influencerDraftFlags,
  influencerFactLines,
  influencerNotReadyMessage,
  influencerPostFlags,
  influencerPostLines,
  influencerPosts,
  influencerReadiness,
  influencerSplitKey,
} from "./_influencer-ask.ts";
import { errorDraft, logTargetError } from "./_lib.ts";
import { influencerMetadata } from "./_metadata.ts";
import type { DraftedRow } from "./registry.ts";
import { type EmailPlayDef, type Prepared, runEmailPlay, standardEnrich } from "./_run-play.ts";
import { draftXDm } from "./_x-first-touch.ts";

/**
 * Someone whose audience is the founder's buyers. Unlike a prospect they are
 * offered nothing for their firm: the message makes exactly one ask, from
 * workspace config (`influencerAsks`), and the app never agrees terms. Email
 * first, with one threaded follow-up; a row with no email is an X DM draft
 * the founder sends by hand and records with Mark sent.
 */
export interface InfluencerTarget {
  name: string;
  /** Absent: the row's channel is X, and its draft is a DM sent by hand. */
  email?: string | null;
  /** X handle, without the @. */
  handle?: string | null;
  twitterUrl?: string | null;
  linkedinUrl?: string | null;
  company?: string | null;
  title?: string | null;
  /** Pre-researched dossier. When set, `prepare` uses it verbatim. */
  dossier?: string;
  /** Their own recent posts, newest first, when the finder read them. */
  recentPosts?: string[];
  /** Which ask this draft makes. Set by the run from config, never by the caller. */
  influencerAsk?: InfluencerAskKind;
}

export interface InfluencerRunOptions {
  dryRun: boolean;
  targets: InfluencerTarget[];
  onProgress?: (index: number, draft: DraftedRow) => void;
  /** Abort signal for the run: see `runEmailPlay`'s `signal`. */
  signal?: AbortSignal;
  /** Explicit draft argument chosen by the user; bypasses automatic angle selection. */
  draftAngle?: string;
  queueSource?: string | null;
  queueSources?: ReadonlyArray<string | null | undefined>;
  /** The queue row being drafted: its dedupe key decides the ask under `split`. */
  queueId?: number | null;
  queueIds?: ReadonlyArray<number | null | undefined>;
  sendMarker?: string;
}

interface InfluencerExtra {
  askKey?: InfluencerAskKind;
  /** The channel the draft was written for; an `x` draft is never sent by the app. */
  channel?: "email" | "x";
}

export type InfluencerDraft = DraftedRow & InfluencerExtra & { target: InfluencerTarget };

const PLAY_NAME = INFLUENCER_PLAY;
const FOLLOW_UP_DAYS = 5;

type AppConfig = ReturnType<typeof loadConfig>;

/** The play's refusal before any paid call: throws the readiness reason when config has no ask to make. */
export function influencerPreflight(cfg: AppConfig = loadConfig()): void {
  const ready = influencerReadiness(cfg);
  if (!ready.ready) throw new Error(influencerNotReadyMessage(ready.reason));
}

function personLines(t: InfluencerTarget): string[] {
  return [
    `PERSON: ${t.name}${t.handle ? ` (@${t.handle} on X)` : ""}`,
    ...(t.title?.trim() ? [`ROLE: ${t.title.trim()}`] : []),
    ...(t.company?.trim() ? [`COMPANY: ${t.company.trim()}`] : []),
  ];
}

function emailDef(cfg: AppConfig): EmailPlayDef<InfluencerTarget, InfluencerExtra> {
  const asks = influencerAsksOf(cfg);
  // The posts each prompt was given, by its `prep`: the hold is read from them.
  const postsGiven = new WeakMap<object, string[]>();
  return {
    playName: PLAY_NAME,
    promptName: "influencer",
    maxBodyWords: 100,
    // Links, prices and discounts hold the draft, as on every first touch
    // that bans them; the ask is paraphrased, so nothing is exempt.
    hardBans: true,
    draftFlags: (draft, _t, c) => influencerDraftFlags(`${draft.subject}\n${draft.body}`, c),
    extraFlags: (_t, prep) => influencerPostFlags(postsGiven.get(prep) ?? []),
    ownFounderFacts: true,
    // The brief format forbids opening on the reader's post, which this play requires.
    fixedOpening: true,
    enrollCadence: true,
    // An email row whose address is gone has nothing to draft.
    requiredFields: ["name", "email"],
    toEmail: (t) => t.email ?? "",
    prepare: async (t, _dryRun, signal): Promise<Prepared<InfluencerExtra>> => {
      const prep =
        t.dossier != null
          ? { receiptIds: [], dossier: t.dossier }
          : await standardEnrich({
              playName: PLAY_NAME,
              enrichInput: { ...(t.email ? { email: t.email } : {}), name: t.name },
              enrichSlice: 5000,
              ...(signal ? { signal } : {}),
            });
      return {
        ...prep,
        extra: { ...(t.influencerAsk ? { askKey: t.influencerAsk } : {}), channel: "email" },
      };
    },
    buildInputBlock: (t, prep, c) => {
      const kind = t.influencerAsk ?? "goal";
      const posts = influencerPosts(t as unknown as Record<string, unknown>);
      postsGiven.set(prep, posts);
      return [
        ...influencerFactLines(c, { kind, text: asks[kind] }),
        "CHANNEL: email",
        "STEP: first",
        ...personLines(t),
        ...influencerPostLines(posts),
        `DOSSIER:\n${prep.dossier || "(no dossier; rely on the person and their posts only)"}`,
      ].join("\n");
    },
    prospectMeta: (t) => ({
      name: t.name,
      email: t.email ?? null,
      company: t.company ?? null,
      // Polymorphic social-URL column: their X profile when that is all we hold.
      linkedin_url: t.linkedinUrl ?? t.twitterUrl ?? null,
      source: PLAY_NAME,
      source_profile_url: t.twitterUrl ?? t.linkedinUrl ?? null,
    }),
    metadata: influencerMetadata,
  };
}

export async function runInfluencer(
  opts: InfluencerRunOptions,
): Promise<{ drafted: InfluencerDraft[] }> {
  const cfg = loadConfig();
  if (!cfg.founderName || !cfg.productOneLiner) {
    throw new Error("founder profile incomplete. Run: oneshot-gtm config founder");
  }
  influencerPreflight(cfg);
  const queueIdOf = (i: number): number | null => opts.queueIds?.[i] ?? opts.queueId ?? null;
  // The ask is decided once per row and stamped on the target, so the prompt,
  // the step-0 record and the stored draft all name the same one.
  const targets = opts.targets.map((t, i): InfluencerTarget => {
    const row = (t ?? {}) as InfluencerTarget;
    const ask = influencerAskFor(
      cfg,
      influencerSplitKey(queueIdOf(i), row as unknown as Record<string, unknown>),
    );
    return { ...row, influencerAsk: ask.kind };
  });
  const emailIdx: number[] = [];
  const xIdx: number[] = [];
  targets.forEach((t, i) =>
    (influencerDraftChannel(queueIdOf(i), t as unknown as Record<string, unknown>) === "email"
      ? emailIdx
      : xIdx
    ).push(i),
  );
  const drafted: InfluencerDraft[] = Array.from({ length: targets.length });

  const emails =
    emailIdx.length === 0
      ? Promise.resolve()
      : runEmailPlay(emailDef(cfg), {
          dryRun: opts.dryRun,
          targets: emailIdx.map((i) => targets[i]!),
          ...(opts.onProgress ? { onProgress: (j, d) => opts.onProgress?.(emailIdx[j]!, d) } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.draftAngle ? { draftAngle: opts.draftAngle } : {}),
          ...(opts.queueSource !== undefined ? { queueSource: opts.queueSource } : {}),
          ...(opts.queueSources
            ? { queueSources: emailIdx.map((i) => opts.queueSources![i]) }
            : {}),
          ...(opts.queueId != null ? { queueId: opts.queueId } : {}),
          ...(opts.queueIds ? { queueIds: emailIdx.map((i) => opts.queueIds![i]) } : {}),
          ...(opts.sendMarker ? { sendMarker: opts.sendMarker } : {}),
        }).then((run) => run.drafted.forEach((d, j) => (drafted[emailIdx[j]!] = d)));

  // No email: an X DM from the same ask. Never sent here, on any run: the
  // founder copies it, sends it by hand and records it with Mark sent.
  const dms = parallelMap(
    xIdx,
    4,
    async (i): Promise<InfluencerDraft> => {
      const target = targets[i]!;
      try {
        throwIfCancelled(opts.signal, `${PLAY_NAME} draft`);
        const dm = await draftXDm(
          {
            id: queueIdOf(i) ?? 0,
            playName: PLAY_NAME,
            payload: target as unknown as Record<string, unknown>,
            notes: null,
          },
          { draftAngle: opts.draftAngle ?? null },
        );
        throwIfCancelled(opts.signal, `${PLAY_NAME} draft`);
        // The DM reads config again, so the ask its prompt made is the one named.
        const askKey = dm.askKey ?? target.influencerAsk;
        return {
          target: askKey ? { ...target, influencerAsk: askKey } : target,
          subject: dm.subject,
          body: dm.body,
          flags: dm.flags,
          sent: false,
          receiptIds: [],
          ...(dm.voiceKey ? { voiceKey: dm.voiceKey } : {}),
          ...(askKey ? { askKey } : {}),
          channel: "x",
        };
      } catch (err) {
        if (isRunCancelled(err)) throw err;
        logTargetError({ playName: PLAY_NAME, err });
        return { target, ...errorDraft((err as Error)?.message), channel: "x" };
      }
    },
    (i, result) => {
      drafted[i] = result;
      opts.onProgress?.(i, result);
    },
  );

  await Promise.all([emails, dms]);
  return { drafted };
}

registerSequence({
  playName: PLAY_NAME,
  // One ask, repeated once in the same thread, then nothing: a second chase
  // of someone who owes the founder no answer costs the relationship.
  fixed: true,
  threadsLastEmail: true,
  threadRequired: true,
  steps: [
    {
      dayOffset: FOLLOW_UP_DAYS,
      channel: "email",
      breakOnReply: true,
      label: "single follow-up",
      maxBodyWords: 60,
      builder: async (ctx) => {
        // The ask the first email made, in today's wording of it. One the
        // workspace has since removed leaves nothing to repeat.
        const kind = getStep0MetadataField(ctx.prospect.id, PLAY_NAME, "influencerAsk");
        const text = kind === "goal" || kind === "paid" ? influencerAsksOf(ctx.cfg)[kind] : "";
        if ((kind !== "goal" && kind !== "paid") || !text) return null;
        const built = await buildFollowUpEmail({
          playName: PLAY_NAME,
          promptName: "influencer",
          contextLines: [
            ...influencerAskLines(ctx.cfg, { kind, text }),
            "CHANNEL: email",
            "STEP: follow-up",
            `CONTEXT: the first email went unanswered about ${FOLLOW_UP_DAYS} days ago. This is the only follow-up; nothing is sent after it.`,
          ],
          hardBans: true,
        })(ctx);
        return built?.kind === "email" ? { ...built, noMoney: true } : built;
      },
    },
  ],
});
