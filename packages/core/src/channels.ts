import { communityThread } from "./community.ts";
/**
 * Outreach channels a queue row or cadence step can use. Email is the default;
 * LinkedIn and X are first-class choices, not fallbacks. A workspace or
 * trigger can run on any of them. `call` is the founder's own phone call as
 * the first touch: it is made and logged on the Calls page.
 *
 * Each channel says how a person is addressed on it and who sends: `api`
 * (OneShot has the action, the drain sends), `manual` (the founder sends by
 * hand and records it with Mark sent, or calls and logs the outcome) or
 * `unavailable` (nothing can send it yet). Actions move from `manual`/`unavailable` to `api` as OneShot ships
 * them; nothing else about the row changes.
 */

export const OUTREACH_CHANNELS = [
  "email",
  "linkedin",
  "x",
  "reddit",
  "hacker-news",
  "call",
] as const;
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number];

export type ChannelSender = "api" | "manual" | "unavailable";

export interface ChannelSpec {
  /** What identifies the person on this channel. */
  address: "email" | "linkedin_profile" | "x_handle" | "thread" | "phone";
  /** First-touch draft limit in characters; null when the prompt's word budget governs (email). */
  firstTouchMaxChars: number | null;
  label: string;
}

export const CHANNEL_SPECS: Record<OutreachChannel, ChannelSpec> = {
  reddit: { address: "thread", firstTouchMaxChars: null, label: "Reddit" },
  "hacker-news": { address: "thread", firstTouchMaxChars: null, label: "Hacker News" },
  email: { address: "email", firstTouchMaxChars: null, label: "Email" },
  // LinkedIn accepts 300 characters on a connection note; accounts without
  // Premium are held to 200, so the draft target is the lower one.
  linkedin: { address: "linkedin_profile", firstTouchMaxChars: 200, label: "LinkedIn" },
  x: { address: "x_handle", firstTouchMaxChars: 280, label: "X" },
  // Nothing is drafted for a call: the brief is written on the Calls page.
  call: { address: "phone", firstTouchMaxChars: null, label: "Call" },
};

export function isOutreachChannel(value: unknown): value is OutreachChannel {
  return typeof value === "string" && (OUTREACH_CHANNELS as readonly string[]).includes(value);
}

/** A stored channel value, read defensively: anything unknown is email, the column default. */
export function channelOf(value: unknown): OutreachChannel {
  return isOutreachChannel(value) ? value : "email";
}

/**
 * Who sends a first touch on this channel. Email and LinkedIn (a connection
 * request with a note, OneShot's invite route) go through the API. X has no
 * OneShot action API, so X DMs are copied and sent by hand. A call is the
 * founder's own: nothing is sent for it.
 */
export function firstTouchSender(channel: OutreachChannel): ChannelSender {
  switch (channel) {
    case "email":
    case "linkedin":
      return "api";
    case "reddit":
    case "hacker-news":
    case "x":
    case "call":
      return "manual";
  }
}

/**
 * The channels a person can be reached on, from what the row's payload
 * carries: an email, a LinkedIn profile URL, an X handle or profile, a phone.
 */
export function channelAddresses(payload: Record<string, unknown>): OutreachChannel[] {
  const thread = communityThread(payload);
  if (thread) return [thread.platform];
  const has = (key: string) =>
    typeof payload[key] === "string" && (payload[key] as string).trim() !== "";
  const out: OutreachChannel[] = [];
  // `founderEmail` is the address a founder-targeting play sends to.
  if (has("email") || has("founderEmail")) out.push("email");
  if (has("linkedinUrl") && /linkedin\.com\/in\//i.test(payload["linkedinUrl"] as string)) {
    out.push("linkedin");
  }
  const handle = typeof payload["handle"] === "string" ? payload["handle"] : null;
  const url = typeof payload["twitterUrl"] === "string" ? payload["twitterUrl"] : null;
  if (xHandleFrom(handle) ?? xHandleFrom(url)) out.push("x");
  if (has("phone")) out.push("call");
  return out;
}

/**
 * The channel a row of this play is on when what it carries decides it, not
 * its enqueuer or the founder: an `influencer` row goes by email when it has
 * one, else as an X DM sent by hand. Null for every other play.
 */
export function rowChannelFor(playName: string, payload: unknown): OutreachChannel | null {
  if (playName !== "influencer") return null;
  const email =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>)["email"] : null;
  return typeof email === "string" && email.trim() !== "" ? "email" : "x";
}

/**
 * An X handle (without the @) from a handle or an x.com / twitter.com
 * profile URL; null when the value names no profile.
 */
export function xHandleFrom(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  const fromUrl = v.match(
    /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})(?:[/?#]|$)/i,
  );
  const handle = fromUrl ? fromUrl[1]! : v.replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) return null;
  return X_RESERVED_PATHS.includes(handle.toLowerCase()) ? null : handle;
}

/** x.com paths that look like a handle but name no profile (mirrored in apps/web). */
export const X_RESERVED_PATHS = [
  "about",
  "compose",
  "explore",
  "hashtag",
  "home",
  "i",
  "intent",
  "jobs",
  "login",
  "logout",
  "messages",
  "notifications",
  "privacy",
  "search",
  "settings",
  "share",
  "signup",
  "tos",
];
