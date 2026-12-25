/**
 * Bridged calls on top of core's `CallBridge` (docs/calls.md). After the call
 * ends, the recording, transcript and suggestion advance one step per read
 * so no request waits on transcription. Nothing here logs an outcome: the
 * member confirms the suggestion through `recordCall`.
 */
import {
  CALL_FINDINGS,
  CALL_FOLLOWUP_SENDING,
  type CallFinding,
  isCallOutcome,
  isCallTechnique,
  type CallOutcome,
  type CallRecordView,
  type CallTechnique,
  type CallsMeResponse,
  type MemberPhoneView,
  type LiveCallsResponse,
  type LiveCallView,
} from "@oneshot-gtm/shared-types";
import {
  CallBridgeError,
  callBridgeFromEnv,
  recoverPendingBridgeStarts,
  callsOf,
  defaultPhoneCountry,
  doNotContactMatch,
  doNotContactOf,
  getLedger,
  getSharedDb,
  listPaymentHolds,
  loadConfig,
  logEvent,
  memberPhoneKey,
  normalizePhone,
  phoneLocalTime,
  type BridgeCallState,
  type BridgedCall,
  type CallBridge,
  type OneShotConfig,
  type TranscriptLine,
} from "@oneshot-gtm/core";
import { complete, loadPrompt, tryParseJsonObject } from "@oneshot-gtm/intel";
import { phoneForCall } from "./_cadence.ts";
import {
  cachedBriefTechnique,
  callOfferFor,
  callWriteHooks,
  firstCallPlayMismatch,
} from "./_calls.ts";

/** A verification nobody finished within this is marked failed on the next check. */
export const VERIFY_TIMEOUT_MS = 10 * 60_000;
/** A transcript still pending this long after the call started is given up on. */
export const TRANSCRIPT_GIVE_UP_MS = 6 * 3600_000;
/** How far back the sweep looks for calls with work left, and how many it takes per run. */
const SWEEP_LOOKBACK_MS = 2 * 24 * 3600_000;
const SWEEP_LIMIT = 20;
/** A deletion that failed is tried again after this. */
const DISCARD_RETRY_MS = 15 * 60_000;
/** Limit each paid pass and total spend per analysis. */
const MAX_PASSES = 8;
const MAX_TRANSCRIPT_CHARS = 16_000;
const MAX_NOTE_CHARS = 600;
const MAX_COMMITMENTS = 5;
/** The suggestion's model call: past this, a discard waiting on it carries on. */
const SUGGEST_TIMEOUT_MS = 60_000;

const VOICEMAIL = "it went to your voicemail, so nobody was dialled";
const ENDED_BEFORE_DIAL = "the call ended before they were dialled";
const START_UNCERTAIN =
  "The call provider did not confirm the call in time, so your phone may still ring; check it before calling again";
const KEYS_MISSING = "Connect a OneShot wallet in Setup before verifying your phone or calling.";

/** A request the bridge refuses; the route answers with its status and message. */
export class CallBridgeRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 502,
  ) {
    super(message);
    this.name = "CallBridgeRequestError";
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

function bridgeFor(opts: { bridge?: CallBridge | null }): CallBridge | null {
  return opts.bridge !== undefined ? opts.bridge : callBridgeFromEnv();
}

function providerError(err: unknown): CallBridgeRequestError {
  const message = (err as Error).message ?? "the call provider failed";
  return new CallBridgeRequestError(message, 502);
}

const NO_PHONE: MemberPhoneView = {
  phone: null,
  status: "none",
  validationCode: null,
  verifiedAt: null,
  error: null,
};

async function callingDb(bridge: CallBridge) {
  try {
    return getSharedDb().forCallingWallet(await bridge.wallet());
  } catch (error) {
    throw providerError(error);
  }
}
type CallingDb = Awaited<ReturnType<typeof callingDb>>;

const ORIGINAL_WALLET =
  "Reconnect the original OneShot wallet to finish its calls, charges and recordings.";

// A different wallet's 404 must never mark a live call gone or finish a deletion.
async function requireCallWallet(bridge: CallBridge, call: BridgedCall) {
  if (call.bridgeWallet && call.bridgeWallet !== (await bridge.wallet()).toLowerCase())
    throw new CallBridgeRequestError(ORIGINAL_WALLET, 409);
}

/** A verification belongs to the member on this OneShot wallet. */
function memberPhoneView(email: string | null, shared: CallingDb): MemberPhoneView {
  const row = shared.memberPhone(memberPhoneKey(email));
  if (!row) return { ...NO_PHONE };
  return {
    phone: row.phone,
    status: row.status,
    validationCode: row.status === "verifying" ? row.validation_code : null,
    verifiedAt: row.verified_at,
    error: row.error,
  };
}

/** GET /api/calls/me: whether this member's Call button can ring their phone. */
export async function callsMe(
  email: string | null,
  opts: { bridge?: CallBridge | null } = {},
): Promise<CallsMeResponse> {
  const calls = callsOf(loadConfig());
  const bridge = bridgeFor(opts);
  return {
    bridgeReady: calls.bridge != null && bridge != null,
    phone: bridge ? memberPhoneView(email, await callingDb(bridge)) : { ...NO_PHONE },
    record: calls.bridge?.record ?? false,
  };
}

/** True when this member's Call rings their phone: the keys are set and their phone is verified. */
export async function memberCanBridge(
  email: string | null,
  opts: { bridge?: CallBridge | null } = {},
): Promise<boolean> {
  const me = await callsMe(email, opts);
  return me.bridgeReady && me.phone.status === "verified";
}

/**
 * Require a challenge created for this member on this wallet. A caller ID
 * verified elsewhere must never be silently revoked or assigned to a member.
 */
export async function verifyMemberPhone(
  email: string | null,
  raw: string,
  opts: { bridge?: CallBridge | null } = {},
): Promise<MemberPhoneView> {
  const cfg = loadConfig();
  const phone = normalizePhone(raw, defaultPhoneCountry(cfg));
  if (!phone)
    throw new CallBridgeRequestError(
      "that is not a phone number that can be called; include the country code",
      400,
    );
  if (callsOf(cfg).bridge == null)
    throw new CallBridgeRequestError("bridged calls are off for this workspace", 409);
  const bridge = bridgeFor(opts);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  const shared = await callingDb(bridge);
  const member = memberPhoneKey(email);
  const own = shared.memberPhone(member);
  if (own && own.phone !== phone)
    throw new CallBridgeRequestError("Remove this number before verifying another.", 409);
  if (own?.status === "verified") return memberPhoneView(email, shared);
  // A caller ID verified for one member must never be claimable by another
  // without a code: reserved before the provider is asked.
  // A verification abandoned past its window holds the number for nobody.
  const staleBefore = new Date(Date.now() - VERIFY_TIMEOUT_MS).toISOString();
  const reservation = shared.reserveMemberPhone(member, phone, staleBefore, own);
  if (reservation.kind === "inactive")
    throw new CallBridgeRequestError("Your membership is no longer active.", 403);
  if (reservation.kind === "held")
    throw new CallBridgeRequestError("that number is another member's phone", 409);
  if (reservation.kind === "changed")
    throw new CallBridgeRequestError("Your phone changed. Check it before verifying again.", 409);
  const { token } = reservation;
  try {
    if (
      own?.status === "verifying" &&
      own.updated_at >= staleBefore &&
      own.validation_code &&
      own.caller_id &&
      (await bridge.isVerified(phone, own.caller_id))
    ) {
      shared.setMemberPhone(
        {
          member,
          phone,
          status: "verified",
          verifiedAt: new Date().toISOString(),
          callerId: own.caller_id,
        },
        token,
      );
      return memberPhoneView(email, shared);
    }
    if (await bridge.isVerified(phone))
      throw new CallBridgeRequestError(
        "This caller ID is already verified in OneShot. Remove it there before verifying it here, or use another number.",
        409,
      );
    // A removal or replacement during the provider lookup cancels this challenge.
    if (shared.memberPhone(member)?.write_token !== token)
      throw new CallBridgeRequestError("Your phone changed. Check it before verifying again.", 409);
    const { validationCode, callerId } = await bridge.verifyCallerId(phone);
    shared.setMemberPhone({ member, phone, status: "verifying", validationCode, callerId }, token);
  } catch (err) {
    shared.setMemberPhone(
      {
        member,
        phone,
        status: "failed",
        callerId: own?.caller_id ?? null,
        error: (err as Error).message,
      },
      token,
    );
    if (err instanceof CallBridgeRequestError) throw err;
    throw providerError(err);
  }
  logEvent("call.phone_verify_started", { member_set: email != null });
  return memberPhoneView(email, shared);
}

/**
 * Check a verification: verified once the provider lists the number; failed
 * when nobody typed the code within `VERIFY_TIMEOUT_MS`; else still verifying.
 */
export async function checkMemberPhone(
  email: string | null,
  opts: { bridge?: CallBridge | null; now?: Date } = {},
): Promise<MemberPhoneView> {
  const bridge = bridgeFor(opts);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  const shared = await callingDb(bridge);
  const member = memberPhoneKey(email);
  const row = shared.memberPhone(member);
  if (!row) throw new CallBridgeRequestError("no phone to check; add yours first", 409);
  if (row.status === "verified") return memberPhoneView(email, shared);
  const now = opts.now ?? new Date();
  let listed: boolean;
  try {
    listed = !!row.caller_id && (await bridge.isVerified(row.phone, row.caller_id));
  } catch (err) {
    throw providerError(err);
  }
  // Only the challenge Verify started (verifying, with a code), and only if
  // the row is still the one read before the provider was asked.
  const token = row.write_token ?? "";
  const expired = now.getTime() - Date.parse(row.updated_at) > VERIFY_TIMEOUT_MS;
  if (!expired && listed && row.status === "verifying" && row.validation_code) {
    shared.setMemberPhone(
      {
        member,
        phone: row.phone,
        status: "verified",
        verifiedAt: now.toISOString(),
        callerId: row.caller_id,
      },
      token,
    );
  } else if (row.status === "verifying" && expired) {
    shared.setMemberPhone(
      {
        member,
        phone: row.phone,
        status: "failed",
        callerId: row.caller_id,
        error: listed
          ? "Verification timed out. Remove this phone and verify again."
          : "the code was not entered in time; press Verify again",
      },
      token,
    );
  }
  return memberPhoneView(email, shared);
}

function heldByAnother(shared: CallingDb, member: string, phone: string): boolean {
  return shared
    .memberPhoneHolders(phone)
    .some((m) => m !== member && (m === "" || shared.activeMember(m) != null));
}

/**
 * Forget a member's phone and remove it as a caller ID, so using it again
 * needs a fresh code. A phone stored while the provider was removing the
 * old one is kept.
 */
export async function removeMemberPhone(
  email: string | null,
  opts: { bridge?: CallBridge | null } = {},
): Promise<MemberPhoneView> {
  const bridge = bridgeFor(opts);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  const shared = await callingDb(bridge);
  const member = memberPhoneKey(email);
  const row = shared.memberPhone(member);
  if (!row) return { ...NO_PHONE };
  if (row.caller_id && !heldByAnother(shared, member, row.phone)) {
    try {
      await bridge.removeCallerId(row.phone, row.caller_id);
    } catch (err) {
      throw providerError(err);
    }
  }
  if (!shared.deleteMemberPhone(member, row)) return memberPhoneView(email, shared);
  return { ...NO_PHONE };
}

function companyBlocked(cfg: OneShotConfig, prospectId: number, email: string | null): boolean {
  const dnc = doNotContactOf(cfg);
  if (dnc.domains.length === 0 && dnc.companies.length === 0) return false;
  return doNotContactMatch(getLedger().contactIdentityFor({ prospectId, email }), dnc) != null;
}

/** "14:05" from an ISO time in the prospect's first zone; the ISO time itself when unknown. */
function opensAtText(opensAt: string | null, zone: string | undefined): string {
  if (!opensAt) return "later";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(opensAt));
  } catch {
    return opensAt;
  }
}

/**
 * Why the prospect may no longer be dialled, rechecked as the member's phone
 * picks up (an opt-out or the window closing while it rang); null when they
 * may.
 */
function dialRefusal(prospectId: number, phone: string, now: Date): string | null {
  const cfg = loadConfig();
  const calls = callsOf(cfg);
  const ledger = getLedger();
  const prospect = ledger.getProspectById(prospectId);
  if (!calls.bridge) return "bridged calls were turned off, so nobody was dialled";
  if (
    !calls.enabled ||
    !prospect ||
    !ledger.callAllowed(prospectId) ||
    companyBlocked(cfg, prospectId, prospect.email ?? null)
  )
    return "contact with them is no longer allowed, so nobody was dialled";
  if (phoneForCall(prospectId, cfg).phone !== phone)
    return "their phone number changed, so nobody was dialled";
  if (!phoneLocalTime(phone, calls.window, now).inWindow)
    return "their call hours closed, so nobody was dialled";
  return null;
}

/**
 * Place a bridged call behind the same gates as the Calls page (each refusal
 * a 409 with a plain message). The `calls` row is written only once the
 * provider took the call, so a refused call leaves no trace.
 */
export async function startBridgedCall(input: {
  prospectId: number;
  playName?: string | null;
  /** The member placing it (email); null for the unlisted local owner. */
  member: string | null;
  scriptTechnique?: CallTechnique | null;
  /** The key of the offer on the brief the member read (`callOfferFor`). */
  offerKey?: string | null;
  /** That brief's own snapshot (`CallOfferSnapshot.ref`). */
  offerRef?: string | null;
  /** That brief was written with no offer: the call keeps none. */
  noOffer?: boolean;
  /** That brief kept no record of its offer (`callOfferFor`). */
  offerUnrecorded?: boolean;
  /** The first-call row the call is placed from, null for none: written with the call. */
  firstTouchQueueId?: number | null;
  now?: Date;
  bridge?: CallBridge | null;
}): Promise<CallRecordView> {
  const now = input.now ?? new Date();
  const cfg = loadConfig();
  const calls = callsOf(cfg);
  if (!calls.enabled) throw new CallBridgeRequestError("calls are off for this workspace", 409);
  if (!calls.bridge)
    throw new CallBridgeRequestError("bridged calls are off for this workspace", 409);
  const bridge = bridgeFor(input);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  const shared = await callingDb(bridge);
  const ledger = getLedger();
  const identity = ledger.ledgerIdentity();
  if (
    ledger.hasPendingCallsFromOtherWallet(shared.wallet) ||
    listPaymentHolds().some(
      (h) =>
        h.method === "bridgeCall" && h.ledger_identity === identity && h.wallet !== shared.wallet,
    )
  ) {
    throw new CallBridgeRequestError(ORIGINAL_WALLET, 409);
  }
  const memberKey = memberPhoneKey(input.member);
  const verified = shared.memberPhone(memberKey);
  const memberPhone = verified?.status === "verified" ? verified.phone : null;
  if (!memberPhone || !verified?.caller_id)
    throw new CallBridgeRequestError("verify your phone in Setup → Calls before calling", 409);
  const prospect = ledger.getProspectById(input.prospectId);
  if (!prospect) throw new CallBridgeRequestError("prospect not found", 404);
  if (
    !ledger.callAllowed(input.prospectId) ||
    companyBlocked(cfg, input.prospectId, prospect.email ?? null)
  )
    throw new CallBridgeRequestError("contact with this person is not allowed", 409);
  const number = phoneForCall(input.prospectId, cfg).phone;
  if (!number) throw new CallBridgeRequestError("no usable number for this person", 409);
  if (number === memberPhone) throw new CallBridgeRequestError("that is your own number", 409);
  const local = phoneLocalTime(number, calls.window, now);
  if (!local.inWindow)
    throw new CallBridgeRequestError(
      `outside their call hours: it is ${local.localTime ?? "outside the window"} there; calls open ${opensAtText(local.opensAt, local.zones[0])} their time`,
      409,
    );
  // One call per person and per member at a time. A start still waiting on
  // the provider has no row yet, so it is held here until it has one.
  const startKeys = [`p:${input.prospectId}`, `m:${memberKeyOf(input.member)}`];
  if (startKeys.some((k) => starting.has(k)))
    throw new CallBridgeRequestError("a call is already being placed; wait a moment", 409);
  await refuseWhileLive(input.prospectId, input.member, bridge, now);
  if (startKeys.some((k) => starting.has(k)))
    throw new CallBridgeRequestError("a call is already being placed; wait a moment", 409);
  for (const k of startKeys) starting.add(k);
  try {
    // The same number may have been removed or verified by a different
    // app on this wallet since the member entered their verification code.
    const stillVerified = await bridge
      .isVerified(memberPhone, verified.caller_id)
      .catch((err: unknown) => {
        throw providerError(err);
      });
    if (!stillVerified || shared.memberPhone(memberKey)?.write_token !== verified.write_token) {
      if (!stillVerified) shared.deleteMemberPhone(memberKey, verified);
      throw new CallBridgeRequestError(
        "Your caller ID changed. Verify your phone again in Setup → Calls.",
        409,
      );
    }
    // Caller ID verification and live-call reconciliation involved network reads.
    // Re-check the recipient and current limits before authorizing a paid call.
    const checkedAt = input.now ?? new Date();
    const refusal = dialRefusal(input.prospectId, number, checkedAt);
    if (refusal) throw new CallBridgeRequestError(refusal, 409);
    return await placeBridgedCall(input, {
      bridgeWallet: shared.wallet,
      calls: callsOf(loadConfig()),
      bridge,
      number,
      memberPhone,
      now: checkedAt,
      zone: local.zones.length === 1 ? local.zones[0] : undefined,
    });
  } finally {
    for (const k of startKeys) starting.delete(k);
  }
}

/** Starts waiting on the provider, by `p:<prospect>` and `m:<member key>`. */
const starting = new Set<string>();

/** A live call older than this is stale. */
export const LIVE_CALL_MAX_MS = 4 * 3600_000;

function memberKeyOf(member: string | null): string {
  return member == null ? "" : memberPhoneKey(member);
}

/**
 * Refuse a second call to someone already on one, or from a member already
 * on one. A call that only looks live (nobody read it since it ended) is
 * read from the provider first, so a stale row never blocks calling.
 */
async function refuseWhileLive(
  prospectId: number,
  member: string | null,
  bridge: CallBridge,
  now: Date,
): Promise<void> {
  const me = memberKeyOf(member);
  const blocking = () =>
    getLedger()
      .listLiveCalls({
        sinceIso: now.toISOString(),
        liveSinceIso: new Date(now.getTime() - LIVE_CALL_MAX_MS).toISOString(),
        endedMember: me,
        endedLimit: 0,
      })
      .map((r) => r.view)
      .filter((v) => v.prospectId === prospectId || memberKeyOf(v.member) === me);
  const first = blocking();
  if (first.length === 0) return;
  for (const v of first) await refreshBridgedCall(v.id, { bridge, now }).catch(() => undefined);
  const still = blocking();
  const same = still.find((v) => v.prospectId === prospectId);
  if (same) {
    const mine = memberKeyOf(same.member) === me;
    throw new CallBridgeRequestError(
      mine
        ? "you're already calling them"
        : `${same.member ?? "someone"} is already on a call with them`,
      409,
    );
  }
  if (still.length > 0) throw new CallBridgeRequestError("hang up your other call first", 409);
}

/** The provider call and its row, once every gate passed. */
async function placeBridgedCall(
  input: {
    prospectId: number;
    playName?: string | null;
    member: string | null;
    scriptTechnique?: CallTechnique | null;
    offerKey?: string | null;
    offerRef?: string | null;
    noOffer?: boolean;
    offerUnrecorded?: boolean;
    firstTouchQueueId?: number | null;
  },
  ctx: {
    calls: ReturnType<typeof callsOf>;
    bridge: CallBridge;
    bridgeWallet: string;
    zone: string | undefined;
    number: string;
    memberPhone: string;
    now: Date;
  },
): Promise<CallRecordView> {
  const { calls, bridge, number, memberPhone, now, zone } = ctx;
  const ledger = getLedger();
  if (!calls.bridge)
    throw new CallBridgeRequestError("bridged calls are off for this workspace", 409);
  // A call placed from one of their queue rows is that row's play's.
  const named = input.playName?.trim() || null;
  const from = input.firstTouchQueueId != null ? ledger.getQueueRow(input.firstTouchQueueId) : null;
  const own = from?.prospect_id === input.prospectId ? from : null;
  if (own && named && named !== own.play_name)
    throw new CallBridgeRequestError(firstCallPlayMismatch(own.play_name, named), 400);
  const bridgeStartKey = ledger.reserveBridgeStart({
    prospectId: input.prospectId,
    member: input.member,
    nowIso: now.toISOString(),
  });
  if (!bridgeStartKey)
    throw new CallBridgeRequestError(
      "A previous call is still being confirmed. Check it before calling again.",
      409,
    );
  const playName = own?.play_name ?? named;
  const scriptTechnique = isCallTechnique(input.scriptTechnique)
    ? input.scriptTechnique
    : cachedBriefTechnique(input.prospectId, playName);
  const row = {
    // The start's choice, in the call's own write: its first outcome save goes by it.
    ...(input.firstTouchQueueId !== undefined ? { firstTouchChoice: own?.id ?? null } : {}),
    bridgeStartKey,
    bridgeWallet: ctx.bridgeWallet,
    prospectId: input.prospectId,
    playName,
    startedAt: now.toISOString(),
    phone: number,
    provider: "oneshot" as const,
    member: input.member,
    memberPhone,
    // "ask" records nothing until the member presses Record.
    transcriptStatus: calls.bridge.record === "always" ? ("pending" as const) : ("none" as const),
    scriptTechnique,
    // Copied now: the call keeps this offer whatever the prospect's becomes.
    offer: callOfferFor({
      prospectId: input.prospectId,
      playName,
      offerRef: input.offerRef,
      offerKey: input.offerKey,
      noOffer: input.noOffer === true,
      offerUnrecorded: input.offerUnrecorded === true,
    }),
  };
  let callId: string;
  try {
    ({ callId } = await bridge.start({
      memberPhone,
      prospectPhone: number,
      record: calls.bridge.record,
      maxMinutes: calls.bridge.maxMinutes,
      idempotencyKey: bridgeStartKey,
      ...(zone ? { recipientTimezone: zone } : {}),
    }));
  } catch (err) {
    // Never retried: a second try could ring the member twice.
    if (err instanceof CallBridgeError && err.uncertain) {
      ledger.insertCall({
        ...row,
        status: "failed",
        statusReason: START_UNCERTAIN,
        transcriptStatus: "none",
      });
      throw new CallBridgeRequestError(START_UNCERTAIN, 502);
    }
    ledger.finishBridgeStart(bridgeStartKey);
    throw providerError(err);
  }
  let id: number;
  try {
    id = ledger.insertCall({ ...row, callRef: callId, status: "ringing_founder" });
  } catch (err) {
    // A call nothing tracks would bridge nobody; end it, or leave its reference where it can be found.
    await bridge
      .hangUp(callId)
      .catch((hangErr: unknown) =>
        logEvent(
          "call.untracked",
          { call_ref: callId, message_120: ((hangErr as Error).message ?? "").slice(0, 120) },
          "error",
        ),
      );
    throw err;
  }
  ledger.finishBridgeStart(bridgeStartKey);
  logEvent("call.started", {
    prospect_id: input.prospectId,
    record: String(calls.bridge.record),
  });
  return ledger.getCall(id)!;
}

/**
 * Whether `actor` may act on a bridged call: hanging up and recording are
 * the placing member's alone (recording waits on their own consent); an
 * owner may also delete its recording. A call the unlisted local owner
 * placed belongs to every owner. Refusal is a 403, before anything is done.
 */
export function assertCallActor(
  callId: number,
  actor: { email: string | null; role: "owner" | "member" },
  action: "hangup" | "record" | "discard",
): void {
  const call = getLedger().getCall(callId);
  if (!call || call.provider !== "oneshot")
    throw new CallBridgeRequestError("bridged call not found", 404);
  const placedBy = call.member == null ? null : memberPhoneKey(call.member);
  const own = placedBy === (actor.email == null ? null : memberPhoneKey(actor.email));
  const owner = actor.role === "owner";
  if (own || (owner && (placedBy == null || action === "discard"))) return;
  throw new CallBridgeRequestError(
    action === "discard"
      ? "only the member who placed this call, or an owner, can delete its recording"
      : `only the member who placed this call can ${action === "record" ? "record" : "hang up"} it`,
    403,
  );
}

/** Ended calls without an outcome stay on the member's bar this long, as long as a transcript may take. */
const OWN_ENDED_MS = TRANSCRIPT_GIVE_UP_MS;
/**
 * The member's own unlogged ended calls the bar reads at most: every one
 * stays until logged (the bar shows a few and counts the rest); this only
 * bounds a runaway list.
 */
const OWN_ENDED_LIMIT = 100;
/** The member's own calls read from the provider per poll. */
const OWN_READ_LIMIT = 4;

/**
 * The live bar for one member: every bridged call in the workspace not over
 * yet, then the member's own ended calls with no outcome. Their own calls are
 * read from the provider first, as the dial panel's poll does, so a call keeps
 * moving from any page. Teammates' calls are shown as stored.
 */
export async function liveCalls(
  member: string | null,
  opts: { bridge?: CallBridge | null; now?: Date } = {},
): Promise<LiveCallsResponse> {
  const calls = callsOf(loadConfig());
  if (!calls.enabled || !calls.bridge) return { enabled: false, record: false, calls: [] };
  const now = opts.now ?? new Date();
  const me = memberKeyOf(member);
  const read = () =>
    getLedger().listLiveCalls({
      sinceIso: new Date(now.getTime() - OWN_ENDED_MS).toISOString(),
      liveSinceIso: new Date(now.getTime() - LIVE_CALL_MAX_MS).toISOString(),
      endedMember: me,
      endedLimit: OWN_ENDED_LIMIT,
    });
  const mine = (m: string | null) => memberKeyOf(m) === me;
  const bridge = bridgeFor(opts);
  const own = read().filter((r) => mine(r.view.member));
  // Read from the provider: live calls, and the newest few ended ones whose
  // transcript is still on its way. Older ones are left to the sweep.
  if (bridge)
    for (const r of own.slice(0, OWN_READ_LIMIT)) {
      await refreshBridgedCall(r.view.id, { bridge, now }).catch((err: unknown) =>
        logEvent(
          "call.live_read_failed",
          { call_id: r.view.id, message_120: ((err as Error).message ?? "").slice(0, 120) },
          "warn",
        ),
      );
    }
  const rows = read();
  const live = rows.filter((r) => !TERMINAL.has(r.view.status ?? ""));
  const ended = rows.filter((r) => TERMINAL.has(r.view.status ?? "") && mine(r.view.member));
  // No transcript body: the bar polls every few seconds and never shows one.
  const out: LiveCallView[] = [];
  for (const r of [...live, ...ended]) {
    const { transcript: _transcript, ...view } = r.view;
    if (view.suggestion) {
      const { outcome, note, commitments } = view.suggestion;
      view.suggestion = { outcome, note, commitments };
    }
    out.push(
      Object.assign(view, {
        prospectName: r.prospectName,
        prospectCompany: r.prospectCompany,
        mine: mine(r.view.member),
      }),
    );
  }
  return { enabled: true, record: calls.bridge.record, calls: out };
}

/** Hang up a bridged call (ringing or connected), then read its state. */
export async function hangUpBridgedCall(
  callId: number,
  opts: { bridge?: CallBridge | null } = {},
): Promise<CallRecordView> {
  const call = getLedger().getBridgedCall(callId);
  if (!call || call.view.provider !== "oneshot")
    throw new CallBridgeRequestError("OneShot call not found", 404);
  const bridge = bridgeFor(opts);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  await requireCallWallet(bridge, call);
  try {
    await bridge.hangUp(call.callId);
  } catch (err) {
    throw providerError(err);
  }
  return refreshBridgedCall(callId, { bridge });
}

const TERMINAL = new Set(["ended", "failed"]);

/** Work in flight per call, so overlapping reads never advance one call twice. */
const inFlight = new Map<number, Promise<void>>();

/** Tests: wait for every background advance started by `refreshBridgedCall`. */
export async function settleBridgedCallWork(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled(inFlight.values());
}

/**
 * A call with its live state: while it rings or talks, read from the
 * provider and stored; once over, the recording, transcript and suggestion
 * are advanced one step, in the background unless `wait`, so the dial
 * panel's poll returns at once and picks the result up on a later read. A
 * `tel:` call, or no bridge, is returned as stored.
 */
export async function refreshBridgedCall(
  callId: number,
  opts: { bridge?: CallBridge | null; now?: Date; wait?: boolean } = {},
): Promise<CallRecordView> {
  const ledger = getLedger();
  const call = ledger.getBridgedCall(callId);
  if (!call || call.view.provider !== "oneshot") {
    const view = ledger.getCall(callId);
    if (!view) throw new CallBridgeRequestError("call not found", 404);
    return view;
  }
  const bridge = bridgeFor(opts);
  if (!bridge) return call.view;
  if (!TERMINAL.has(call.view.status ?? "") || call.discardPending || hasTranscriptWork(call.view))
    await requireCallWallet(bridge, call);
  const now = opts.now ?? new Date();
  if (!TERMINAL.has(call.view.status ?? "")) {
    try {
      const state = await bridge.status(call.callId);
      // The prospect declined recording and the hang-up did not get through: again.
      if (call.discardPending && !TERMINAL.has(state.status))
        await bridge
          .hangUp(call.callId)
          .catch((err: unknown) =>
            logEvent(
              "call.discard_hangup_failed",
              { call_id: callId, message_120: ((err as Error).message ?? "").slice(0, 120) },
              "warn",
            ),
          );
      // Read after the status request: the window may have closed while it ran.
      if (!call.bridgedAt) await holdStep(call, state, bridge, opts.now ?? new Date());
      else
        ledger.inTransaction(() => {
          ledger.updateBridgedCall(callId, {
            status: state.status,
            ...(state.reason ? { statusReason: state.reason } : {}),
            ...(state.durationSec != null ? { durationSec: state.durationSec } : {}),
          });
          if (TERMINAL.has(state.status) && !state.prospectAnswered) discardMemberOnly(callId);
        });
    } catch (err) {
      // A call the provider no longer has will never move again.
      if (err instanceof CallBridgeError && err.code === "gone")
        ledger.updateBridgedCall(callId, { status: "failed" });
      logEvent(
        "call.status_failed",
        { call_id: callId, message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
    }
  }
  const fresh = ledger.getBridgedCall(callId)!;
  if (
    TERMINAL.has(fresh.view.status ?? "") &&
    (fresh.discardPending || hasTranscriptWork(fresh.view))
  ) {
    const work = inFlight.get(callId) ?? startAdvance(callId, bridge, now);
    if (opts.wait) await work;
  }
  return ledger.getCall(callId)!;
}

// In always mode the member's leg can be recorded before the prospect
// answers. Queue cleanup with the terminal write so a crash cannot strand it.
function discardMemberOnly(id: number) {
  const ledger = getLedger();
  const view = ledger.getCall(id);
  if (
    view &&
    TERMINAL.has(view.status ?? "") &&
    !view.connectedAt &&
    // The sweep may have given up on the transcript before it learned nobody answered.
    (view.transcriptStatus === "pending" || view.transcriptStatus === "failed")
  )
    ledger.markRecordingDiscard(id);
}

/**
 * Wait for OneShot to confirm a human on the member's leg before dialling.
 * `claimBridge` lets exactly one of two overlapping polls act on it.
 */
async function holdStep(
  call: BridgedCall,
  state: BridgeCallState,
  bridge: CallBridge,
  now: Date,
): Promise<void> {
  const ledger = getLedger();
  const id = call.view.id;
  // Both only while no poll has claimed the call: a claimed one is that poll's to write.
  if (TERMINAL.has(state.status)) {
    ledger.inTransaction(() => {
      if (ledger.getBridgedCall(id)?.bridgedAt) return;
      ledger.updateUnclaimedCall(id, {
        status: state.status,
        statusReason:
          state.answered === "machine"
            ? VOICEMAIL
            : state.reason
              ? state.reason
              : state.status === "failed"
                ? "your phone did not pick up (busy, declined or unanswered)"
                : ENDED_BEFORE_DIAL,
      });
      discardMemberOnly(id);
    });
    return;
  }
  if (state.answerPending || state.answered === "unknown") {
    ledger.updateUnclaimedCall(id, { status: "ringing_founder" });
    return;
  }
  // Another poll owns the call now, and may have moved it on already.
  if (!ledger.claimBridge(id, now.toISOString())) return;
  const fail = async (reason: string) => {
    await bridge.hangUp(call.callId).catch(() => {});
    ledger.inTransaction(() => {
      ledger.updateBridgedCall(id, {
        status: "failed",
        statusReason: reason,
        recordingFrom: null,
        recordingRequestedAt: null,
      });
      discardMemberOnly(id);
    });
  };
  if (state.answered === "machine") return fail(VOICEMAIL);
  if (!call.memberPhone || !call.phone) return fail("the call is missing a number");
  const refusal = dialRefusal(call.view.prospectId, call.phone, now);
  if (refusal) return fail(refusal);
  // OneShot fixes the mode when the bridge is admitted. Never connect on
  // stale recording permission if it changed while the member was ringing.
  if (state.record !== callsOf(loadConfig()).bridge?.record)
    return fail("Recording settings changed. Restart the call to apply them.");
  const record = state.record === "always";
  ledger.updateBridgedCall(
    id,
    record
      ? {
          transcriptStatus: "pending",
          recordingFrom: "answer",
          recordingRequestedAt: now.toISOString(),
        }
      : { transcriptStatus: "none" },
  );
  try {
    await bridge.connect(call.callId);
  } catch (err) {
    // Unknown outcome: the next read sees the prospect's leg, or the hold running out.
    if (!(err instanceof CallBridgeError && err.uncertain))
      return fail(`could not dial them: ${(err as Error).message}`);
  }
  ledger.updateBridgedCall(id, { status: "ringing_prospect" });
}

function hasTranscriptWork(view: CallRecordView): boolean {
  return (
    view.transcriptStatus === "pending" ||
    (view.transcriptStatus === "ready" && view.suggestion == null && !!view.transcript?.length)
  );
}

function startAdvance(callId: number, bridge: CallBridge, now: Date): Promise<void> {
  const work = (
    getLedger().getBridgedCall(callId)?.discardPending
      ? advanceDiscard(callId, bridge, now)
      : advanceTranscript(callId, bridge)
  )
    .catch((err) =>
      logEvent(
        "call.transcript_failed",
        { call_id: callId, message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      ),
    )
    .finally(() => inFlight.delete(callId));
  inFlight.set(callId, work);
  return work;
}

/** OneShot publishes a complete transcript on the bridge itself. */
async function advanceTranscript(callId: number, bridge: CallBridge): Promise<void> {
  const ledger = getLedger();
  let call: BridgedCall = ledger.getBridgedCall(callId)!;
  if (call.view.transcriptStatus === "pending") {
    const t = await bridge.transcript(call.callId);
    if (t.status === "pending") return;
    if (t.status === "deleted" || t.status === "deleting") {
      ledger.markRecordingDiscard(callId);
      if (t.status === "deleted") ledger.finishRecordingDiscard(callId);
      return;
    }
    if (t.status !== "ready") {
      ledger.updateBridgedCall(callId, { transcriptStatus: t.status });
      return;
    }
    ledger.updateBridgedCall(callId, { transcript: t.lines ?? [], transcriptStatus: "ready" });
    call = ledger.getBridgedCall(callId)!;
  }
  if (
    call.view.transcriptStatus === "ready" &&
    call.view.suggestion == null &&
    call.view.transcript?.length
  ) {
    const prospect = ledger.getProspectById(call.view.prospectId);
    const suggestion = await suggestCallOutcome({
      transcript: call.view.transcript,
      prospectName: prospect?.name ?? null,
      company: prospect?.company ?? null,
      cfg: loadConfig(),
      cancelled: () => ledger.getCall(callId)?.transcriptStatus !== "ready",
    });
    if (ledger.getCall(callId)?.transcriptStatus !== "ready") return;
    ledger.updateBridgedCall(callId, { suggestion });
    logEvent("call.suggested", { call_id: callId, outcome: suggestion.outcome });
  }
}

/**
 * The prospect agreed to recording (the "ask" mode): record the connected
 * call from now, both sides on their own channel. Pressing it twice records
 * once; a call already recorded, or whose recording was declined, is
 * returned as it is.
 */
export async function startBridgedRecording(
  callId: number,
  opts: { bridge?: CallBridge | null } = {},
): Promise<CallRecordView> {
  return queueRecordingOp(callId, () => applyRecord(callId, opts));
}

async function applyRecord(
  callId: number,
  opts: { bridge?: CallBridge | null },
): Promise<CallRecordView> {
  const ledger = getLedger();
  const call = ledger.getBridgedCall(callId);
  if (!call || call.view.provider !== "oneshot")
    throw new CallBridgeRequestError("OneShot call not found", 404);
  if (!callsOf(loadConfig()).bridge?.record)
    throw new CallBridgeRequestError("recording is off for this workspace", 409);
  // Recorded already: Record resumes the same recording, queued behind any
  // Stop still on its way, so the last press wins (a no-op when recording).
  if (call.view.transcriptStatus === "pending" && !call.discardPending)
    return applyRecordingPaused(callId, false, opts);
  if (call.view.transcriptStatus !== "none" || call.discardPending) return call.view;
  const bridge = bridgeFor(opts);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  await requireCallWallet(bridge, call);
  let state: BridgeCallState;
  try {
    state = await bridge.status(call.callId);
  } catch (err) {
    throw providerError(err);
  }
  if (state.status !== "connected")
    throw new CallBridgeRequestError("Record works only while you are connected to them", 409);
  // Again after the status request: recording may have been turned off while it ran.
  if (!callsOf(loadConfig()).bridge?.record)
    throw new CallBridgeRequestError("recording is off for this workspace", 409);
  // This read can be the first to observe the connection. A queued Stop must see it too.
  ledger.updateBridgedCall(callId, { status: "connected" });
  if (ledger.getCall(callId)?.status !== "connected")
    throw new CallBridgeRequestError("Record works only while you are connected to them", 409);
  if (!ledger.claimRecording(callId, new Date().toISOString())) return ledger.getCall(callId)!;
  try {
    await bridge.setRecordingPaused(call.callId, false);
  } catch (err) {
    // Unknown outcome: the transcript step finds a recording, or gives up on none.
    if (err instanceof CallBridgeError && err.uncertain) {
      recordingUnsure.add(callId);
      throw new CallBridgeRequestError(
        "The call provider did not confirm the recording started; it may be recording",
        502,
      );
    }
    ledger.releaseRecording(callId);
    throw providerError(err);
  }
  recordingUnsure.delete(callId);
  logEvent("call.recording_started", { call_id: callId });
  return ledger.getCall(callId)!;
}

/**
 * Stop recording a connected call, or resume it (`paused` false). The call
 * stays up; what was recorded before Stop is kept and transcribed after the
 * call, and a stopped stretch is left out. Works the same whether the
 * recording started from the answer or from Record.
 */
export async function setBridgedRecordingPaused(
  callId: number,
  paused: boolean,
  opts: { bridge?: CallBridge | null } = {},
): Promise<CallRecordView> {
  return queueRecordingOp(callId, () => applyRecordingPaused(callId, paused, opts));
}

// Include the first Record's status read and unpause so Stop cannot overtake either.
function queueRecordingOp(
  callId: number,
  operation: () => Promise<CallRecordView>,
): Promise<CallRecordView> {
  const prev = recordingOps.get(callId) ?? Promise.resolve();
  const run = prev.then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  recordingOps.set(callId, tail);
  void tail.then(() => {
    if (recordingOps.get(callId) === tail) recordingOps.delete(callId);
  });
  return run;
}

/** Record and Stop requests reach the provider and ledger in the order pressed. */
const recordingOps = new Map<number, Promise<void>>();
/** Calls whose last stop/resume the provider may or may not have applied: the next press is sent. */
const recordingUnsure = new Set<number>();

async function applyRecordingPaused(
  callId: number,
  paused: boolean,
  opts: { bridge?: CallBridge | null },
): Promise<CallRecordView> {
  const ledger = getLedger();
  const call = ledger.getBridgedCall(callId);
  if (!call || call.view.provider !== "oneshot")
    throw new CallBridgeRequestError("OneShot call not found", 404);
  if (call.view.transcriptStatus !== "pending" || call.discardPending)
    throw new CallBridgeRequestError("nothing is being recorded on this call", 409);
  if (call.view.status !== "connected")
    throw new CallBridgeRequestError(
      `${paused ? "Stop recording" : "Record"} works only while you are connected to them`,
      409,
    );
  if ((call.view.recordingPaused === true) === paused && !recordingUnsure.has(callId))
    return call.view;
  const bridge = bridgeFor(opts);
  if (!bridge) throw new CallBridgeRequestError(KEYS_MISSING, 409);
  await requireCallWallet(bridge, call);
  try {
    await bridge.setRecordingPaused(call.callId, paused);
  } catch (err) {
    if (err instanceof CallBridgeError && err.uncertain) {
      recordingUnsure.add(callId);
      // An uncertain resume may already have restarted capture.
      if (!paused) ledger.updateBridgedCall(callId, { recordingPaused: false });
      throw new CallBridgeRequestError(
        `The call provider did not confirm the recording ${paused ? "stopped" : "started again"}; press it again`,
        502,
      );
    }
    throw providerError(err);
  }
  recordingUnsure.delete(callId);
  ledger.updateBridgedCall(callId, { recordingPaused: paused });
  logEvent(paused ? "call.recording_stopped" : "call.recording_resumed", { call_id: callId });
  return ledger.getCall(callId)!;
}

/**
 * The prospect declined recording: hang up if the call is still live, drop
 * the transcript, suggestion and promises at once, then delete the
 * provider's transcripts and recording (now, or on a later read or sweep
 * while the recording is still processing). Separate from logging an
 * outcome; the flag is stored first, so the sweep finishes what fails here.
 */
export async function discardBridgedRecording(
  callId: number,
  opts: { bridge?: CallBridge | null; now?: Date } = {},
): Promise<CallRecordView> {
  const ledger = getLedger();
  const call = ledger.getBridgedCall(callId);
  if (!call || call.view.provider !== "oneshot")
    throw new CallBridgeRequestError("OneShot call not found", 404);
  // It removes the call's promises, which a follow-up being sent states.
  callWriteHooks.settleFollowup(callId, opts.now ?? new Date());
  if (ledger.callFollowups.sendHeld(callId))
    throw new CallBridgeRequestError(CALL_FOLLOWUP_SENDING, 409);
  ledger.markRecordingDiscard(callId);
  const bridge = bridgeFor(opts);
  if (!bridge) return ledger.getCall(callId)!;
  await requireCallWallet(bridge, call);
  // A failed hang-up is retried by every later read while the call is live.
  if (!TERMINAL.has(call.view.status ?? "")) await bridge.hangUp(call.callId).catch(() => {});
  await inFlight.get(callId);
  await refreshBridgedCall(callId, { bridge, ...(opts.now ? { now: opts.now } : {}), wait: true });
  return ledger.getCall(callId)!;
}

async function advanceDiscard(callId: number, bridge: CallBridge, now: Date): Promise<void> {
  try {
    await discardStep(callId, bridge, now);
  } catch (err) {
    // Behind the deletions that can run now, so one failing never holds them up.
    getLedger().deferDiscard(callId, new Date(now.getTime() + DISCARD_RETRY_MS).toISOString());
    throw err;
  }
}

async function discardStep(callId: number, bridge: CallBridge, now: Date): Promise<void> {
  const ledger = getLedger();
  const call = ledger.getBridgedCall(callId)!;
  // OneShot owns all recording and transcript copies, including those
  // that are still processing. Only mark deletion done after confirmation.
  if (!(await bridge.deleteRecording(call.callId))) {
    ledger.deferDiscard(callId, new Date(now.getTime() + 60_000).toISOString());
    return;
  }
  ledger.finishRecordingDiscard(callId);
  logEvent("call.recording_discarded", { call_id: callId });
}

/** The scheduler's sweep: finishes bridged calls whose tab closed, and gives up on stale transcripts. */
export async function sweepBridgedCalls(
  opts: { bridge?: CallBridge | null; now?: Date } = {},
): Promise<{ checked: number; gaveUp: number }> {
  // Even with Calls off, finish settlement and remove discarded recordings.
  const bridge = bridgeFor(opts);
  if (!bridge) return { checked: 0, gaveUp: 0 };
  if (opts.bridge === undefined)
    await recoverPendingBridgeStarts().catch(() => logEvent("call.recovery_pending", {}, "warn"));
  const calls = callsOf(loadConfig());
  const working = calls.enabled && calls.bridge != null;
  const now = opts.now ?? new Date();
  const ledger = getLedger();
  const gaveUp = working
    ? ledger.failStaleTranscripts(new Date(now.getTime() - TRANSCRIPT_GIVE_UP_MS).toISOString())
    : 0;
  const rows = ledger.listBridgedCallsToAdvance(
    new Date(now.getTime() - SWEEP_LOOKBACK_MS).toISOString(),
    SWEEP_LIMIT,
    undefined,
    now.toISOString(),
    !working,
  );
  for (const row of rows) {
    try {
      await refreshBridgedCall(row.view.id, { bridge, now, wait: true });
    } catch (err) {
      logEvent(
        "call.sweep_failed",
        { call_id: row.view.id, message_120: ((err as Error).message ?? "").slice(0, 120) },
        "warn",
      );
    }
  }
  return { checked: rows.length, gaveUp };
}

/** "m:ss" from seconds. */
function clock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Preserve the original IDs even for a single sentence spanning two passes. */
export function transcriptParts(lines: readonly TranscriptLine[]) {
  const parts: { text: string; first: number; last: number }[] = [];
  for (const [i, line] of lines.entries()) {
    const prefix = `#${i} [${clock(line.startSec)}] ${line.speaker === "founder" ? "CALLER" : "PROSPECT"}: `;
    const width = MAX_TRANSCRIPT_CHARS - prefix.length;
    for (let j = 0; j < line.text.length; j += width) {
      const sentence = prefix + line.text.slice(j, j + width);
      const part = parts.at(-1);
      if (!part || part.text.length + 1 + sentence.length > MAX_TRANSCRIPT_CHARS) {
        parts.push({ text: sentence, first: i, last: i });
      } else {
        part.text += "\n" + sentence;
        part.last = i;
      }
    }
  }
  return parts;
}

/**
 * The model's proposal, made safe: an outcome from `CALL_OUTCOMES` (else
 * no_answer when the prospect said nothing, not_now when they did), a short
 * note, and at most five promises.
 */
export function parseCallOutcome(
  content: string | Record<string, unknown>,
  fallback: { prospectSpoke: boolean; validLine?: (id: number) => boolean },
): NonNullable<CallRecordView["suggestion"]> {
  const value: unknown =
    typeof content === "string" ? tryParseJsonObject<unknown>(content, {}) : content;
  // `null`, an array or a scalar parses too: anything but an object is the fallback.
  const parsed: Record<string, unknown> =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const raw = parsed["outcome"];
  const outcome: CallOutcome = isCallOutcome(raw)
    ? raw
    : fallback.prospectSpoke
      ? "not_now"
      : "no_answer";
  const commitments = (Array.isArray(parsed["commitments"]) ? parsed["commitments"] : [])
    .map((c) => str(c).slice(0, 200))
    .filter(Boolean)
    .slice(0, MAX_COMMITMENTS);
  const findings: CallFinding[] = [];
  for (const item of Array.isArray(parsed["findings"]) ? parsed["findings"] : []) {
    const text = str(item?.text).slice(0, 240);
    const label = CALL_FINDINGS.find((l) => l === item?.label);
    if (
      !text ||
      !label ||
      findings.some((f) => f.label === label) ||
      !Number.isInteger(item.line) ||
      !fallback.validLine?.(item.line)
    )
      continue;
    findings.push({ label, text, line: item.line });
  }
  return {
    outcome,
    note: str(parsed["note"]).slice(0, MAX_NOTE_CHARS),
    commitments,
    ...(findings.length ? { findings } : {}),
  };
}

/**
 * Suggest the outcome of a call from its transcript: one paid completion per part
 * with the previous structured summary carried forward. The member confirms or changes it; it is
 * never logged on its own.
 */
export async function suggestCallOutcome(input: {
  transcript: readonly TranscriptLine[];
  prospectName: string | null;
  company: string | null;
  cfg: OneShotConfig;
  cancelled?: () => boolean;
}): Promise<NonNullable<CallRecordView["suggestion"]>> {
  const parts = transcriptParts(input.transcript);
  const clipped = parts.length > MAX_PASSES;
  if (clipped) parts.splice(MAX_PASSES - 1, parts.length - MAX_PASSES);
  const prospectSpoke = input.transcript.some((l) => l.speaker === "prospect" && !!l.text.trim());
  let summary: CallRecordView["suggestion"] = null;
  let partial = clipped;
  for (const part of parts) {
    if (input.cancelled?.()) break;
    const user = [
      `CALLER: ${input.cfg.founderName ?? "(unknown)"}`,
      `PRODUCT: ${input.cfg.productOneLiner ?? "(unknown)"}`,
      `PROSPECT: ${input.prospectName ?? "(unknown)"}`,
      `COMPANY: ${input.company ?? "(unknown)"}`,
      ...(summary ? ["EARLIER DRAFT:", JSON.stringify(summary)] : []),
      ...(clipped && part === parts.at(-1) ? ["Some previous lines have been omitted."] : []),
      "TRANSCRIPT:",
      part.text,
    ].join("\n");
    const previous: CallFinding[] = summary?.findings ?? [];
    try {
      const res = await complete({
        messages: [
          { role: "system", content: loadPrompt("call-outcome") },
          { role: "user", content: user },
        ],
        temperature: 0.2,
        maxTokens: 1100,
        timeoutMs: SUGGEST_TIMEOUT_MS,
      });
      const parsed = tryParseJsonObject<Record<string, unknown>>(res.content, {});
      if (!isCallOutcome(parsed?.["outcome"])) {
        partial = true;
        continue;
      }
      const next = parseCallOutcome(parsed, {
        prospectSpoke,
        validLine: (id) =>
          !!input.transcript[id]?.text.trim() &&
          ((id >= part.first && id <= part.last) || previous.some((f) => f.line === id)),
      });
      summary = next;
      // An opt-out is final. No later summary may contradict it.
      if (next.outcome === "do_not_contact") {
        partial ||= part !== parts.at(-1);
        break;
      }
    } catch (error) {
      // A late failure must not make every poll pay for the successful parts again.
      if (!summary) throw error;
      partial = true;
      break;
    }
  }
  return {
    ...(summary ?? parseCallOutcome("{}", { prospectSpoke })),
    ...(partial ? { partial: true } : {}),
  };
}
