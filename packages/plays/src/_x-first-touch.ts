import {
  CHANNEL_SPECS,
  getLedger,
  type InfluencerAskKind,
  loadConfig,
  xHandleFrom,
} from "@oneshot-gtm/core";
import { complete, loadPrompt } from "@oneshot-gtm/intel";
import {
  INFLUENCER_PLAY,
  influencerAskFor,
  influencerFactLines,
  influencerDmFlags,
  influencerPostFlags,
  influencerPostLines,
  influencerPosts,
  influencerSplitKey,
} from "./_influencer-ask.ts";
import { type LinkedInFirstTouchRow, signalLines } from "./_linkedin-first-touch.ts";
import { voiceBlock } from "./_lib.ts";
import { offerBlock, offerOf } from "./_prospect-offer.ts";

/**
 * First touch on the X channel: a DM drafted from the row's play signal.
 * OneShot has no X action API, so it is sent by hand and recorded with Mark
 * sent (channels.ts: x is `manual`). x-amplify-dm keeps its own amplifier
 * prompt; every other play's X rows are drafted here. An `influencer` row is
 * written from that play's ask and prompt, and held by its checks.
 */

/** The X handle a row's DM goes to: its `handle`, else its X profile URL. */
export function xHandleOf(payload: Record<string, unknown>): string | null {
  const handle = typeof payload["handle"] === "string" ? payload["handle"] : null;
  const url = typeof payload["twitterUrl"] === "string" ? payload["twitterUrl"] : null;
  return xHandleFrom(handle) ?? xHandleFrom(url);
}

export async function draftXDm(
  row: LinkedInFirstTouchRow,
  opts: { draftAngle?: string | null } = {},
): Promise<{
  subject: string;
  body: string;
  flags: string[];
  voiceKey: string | null;
  /** The `influencer` play only: which configured ask the DM makes. */
  askKey?: InfluencerAskKind;
  /** The version (`offerVersionKey`) of the offer the writer was given; absent when it was given none. */
  offerKey?: string;
}> {
  const cfg = loadConfig();
  const maxChars = CHANNEL_SPECS.x.firstTouchMaxChars ?? 280;
  const p = row.payload;
  const str = (k: string) =>
    typeof p[k] === "string" && (p[k] as string).trim() ? (p[k] as string).trim() : null;
  const name = str("name") ?? "them";
  const handle = xHandleOf(p);
  // No handle, no recipient: nothing to draft a sendable DM for.
  if (!handle) throw new Error("this row has no X handle");
  const voice = voiceBlock("intro");
  // Refuses here, before the model call, when config has no ask to make.
  const ask =
    row.playName === INFLUENCER_PLAY ? influencerAskFor(cfg, influencerSplitKey(row.id, p)) : null;
  const posts = ask ? influencerPosts(p) : [];
  const offer = offerOf(p);
  const offerLines = offerBlock(offer, cfg, row.playName, { brief: false });
  // A record of what the DM was written from: never part of the prompt.
  const offerKey = offer && offerLines ? getLedger().offerVersionKey({ ...offer }) : null;
  const input = [
    ...(ask
      ? [...influencerFactLines(cfg, ask), "CHANNEL: x"]
      : [`FOUNDER: ${cfg.founderName ?? ""}`, `PRODUCT: ${cfg.productOneLiner ?? ""}`]),
    "PERSON:",
    `  NAME: ${name}`,
    `  X: @${handle}`,
    ...((str("title") ?? str("currentRole"))
      ? [`  ROLE: ${str("title") ?? str("currentRole")}`]
      : []),
    ...(str("company") ? [`  COMPANY: ${str("company")}`] : []),
    ...(ask ? influencerPostLines(posts) : ["SIGNAL:", ...signalLines(row).map((l) => `  ${l}`)]),
    ...(opts.draftAngle ? [`ANGLE: ${opts.draftAngle}`] : []),
    ...(offerLines ? [offerLines] : []),
    ...(voice ? [`VOICE:\n${voice.text}`] : []),
    `MAX_CHARS: ${maxChars}`,
  ].join("\n");
  const res = await complete({
    messages: [
      { role: "system", content: ask ? loadPrompt("influencer") : loadPrompt("x-dm") },
      { role: "user", content: input },
    ],
    temperature: 0.7,
    maxTokens: 600,
  });
  const body = res.content.trim().replace(/^"|"$/g, "");
  if (!body) throw new Error("empty DM from the model");
  const flags: string[] = [];
  if (body.length > maxChars) flags.push(`dm-too-long: ${body.length}/${maxChars} characters`);
  if (ask) flags.push(...influencerDmFlags(body, cfg), ...influencerPostFlags(posts));
  return {
    subject: `X DM → @${handle}`,
    body,
    flags,
    voiceKey: voice?.key ?? null,
    ...(ask ? { askKey: ask.kind } : {}),
    ...(offerKey ? { offerKey } : {}),
  };
}
