/**
 * The dialler's routes (plays `_calls.ts`). GET /api/calls stays cheap when
 * calls are off, since the nav reads it to decide whether to show the page.
 * POST /api/calls/brief pays for a completion only when no brief is stored or
 * `regenerate` asks for one.
 */
import { callsOf, getLedger, loadConfig } from "@oneshot-gtm/core";
import {
  CallBridgeRequestError,
  CallLogError,
  PREVIEW_STEP_MOVED,
  callBriefFor,
  callOfferView,
  callsMe,
  checkMemberPhone,
  discardBridgedRecording,
  hangUpBridgedCall,
  listCalls,
  liveCalls,
  memberCanBridge,
  recordCall,
  refreshBridgedCall,
  removeMemberPhone,
  assertCallActor,
  startBridgedCall,
  startBridgedRecording,
  setBridgedRecordingPaused,
  verifyMemberPhone,
  withCallHold,
} from "@oneshot-gtm/plays";
import {
  CALL_CONFIRMED_NOTES,
  isCallOutcome,
  isCallTechnique,
  isRoleGroup,
  isSizeBucket,
  type CallConfirmedNote,
  type CallReadState,
  type LogCallRequest,
  type ProspectMetricFilter,
} from "@oneshot-gtm/shared-types";
import { currentMember } from "../members.ts";
import { jsonResponse } from "../server.ts";

/** Longest note kept on a call. */
const MAX_NOTE_CHARS = 4000;
/** Most promises kept on a call, and the longest one. */
const MAX_COMMITMENTS = 10;
const MAX_COMMITMENT_CHARS = 300;
/** Longest dialled number read: a number with its extension fits. */
const MAX_PHONE_CHARS = 64;
/** A save's id from the dashboard. */
const CLIENT_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Longest objection, current process or next step kept on a call. */
const MAX_CONFIRMED_CHARS = 1000;
const CONFIRMED_NOTES = CALL_CONFIRMED_NOTES.map((n) => n.field);
/** An offer version key or snapshot ref (`CallBrief.offerSnapshot.key`, `.ref`). */
const OFFER_KEY_RE = /^[0-9a-f]{16}$/;

/** `?role=` and `?size=`; an unknown value is an error, as on the queue list. */
function metricFilters(url: URL): ProspectMetricFilter | { error: string } {
  const role = url.searchParams.get("role") ?? "";
  const size = url.searchParams.get("size") ?? "";
  if (role && !isRoleGroup(role)) return { error: `unknown role filter: ${role}` };
  if (size && !isSizeBucket(size)) return { error: `unknown size filter: ${size}` };
  return { ...(role ? { role } : {}), ...(size ? { size } : {}) } as ProspectMetricFilter;
}

export async function listCallsRoute(req: Request): Promise<Response> {
  const filter = metricFilters(new URL(req.url));
  if ("error" in filter) return jsonResponse({ error: filter.error }, 400, req);
  try {
    const out = listCalls(new Date(), filter);
    const member = currentMember(req);
    // A wallet outage leaves manual dialing available. Setup still reports the error.
    const bridged =
      out.dialMode === "bridge" &&
      member != null &&
      (await memberCanBridge(member.email).catch(() => false));
    return jsonResponse({ ...out, dialMode: bridged ? "bridge" : "tel" }, 200, req);
  } catch (err) {
    return jsonResponse({ error: (err as Error).message ?? "calls failed" }, 500, req);
  }
}

async function jsonBody(req: Request): Promise<Record<string, unknown> | Response> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return jsonResponse({ error: "body must be a JSON object" }, 400, req);
    return body as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "body must be JSON" }, 400, req);
  }
}

function isOfferKey(value: unknown): value is string {
  return typeof value === "string" && OFFER_KEY_RE.test(value);
}

function isConfirmedNote(value: unknown): value is CallConfirmedNote {
  return CONFIRMED_NOTES.some((field) => field === value);
}

/**
 * `noOffer` and `offerUnrecorded`: what the brief read says of its offer
 * when it names none. Each a flag, sent alone: never both, never beside
 * `offerRef` or `offerKey`.
 */
function offerFlagsOf(
  body: Record<string, unknown>,
): { noOffer?: true; offerUnrecorded?: true } | { error: string } {
  const flags: { noOffer?: true; offerUnrecorded?: true } = {};
  for (const flag of ["noOffer", "offerUnrecorded"] as const) {
    const value = body[flag];
    if (value === undefined || value === null || value === false) continue;
    if (value !== true) return { error: `${flag} must be true or false` };
    flags[flag] = true;
  }
  const said = Object.keys(flags);
  const named = body["offerRef"] != null || body["offerKey"] != null;
  return said.length > 1 || (said.length === 1 && named)
    ? { error: "noOffer, offerUnrecorded and a named offer cannot be sent together" }
    : flags;
}

/** `read`: the outcome and notes the dashboard had read of the call (`CallReadState`). */
function readStateOf(value: unknown): CallReadState | null | { error: string } {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return { error: "read must be an object" };
  const read: CallReadState = {};
  for (const [key, was] of Object.entries(value)) {
    if (key === "outcome") {
      if (was !== null && !isCallOutcome(was)) return { error: "read.outcome is not an outcome" };
      read.outcome = was;
    } else if (key === "commitments") {
      if (!Array.isArray(was) || was.some((c) => typeof c !== "string"))
        return { error: "read.commitments must be a list of text" };
      read.commitments = was as string[];
    } else if (key === "holdUntil") {
      if (was !== null && (typeof was !== "string" || was.length > 40))
        return { error: "read.holdUntil must be a date or null" };
      read.holdUntil = was;
    } else if (key === "note") {
      if (was !== null && (typeof was !== "string" || was.length > MAX_NOTE_CHARS))
        return { error: "read.note must be text or null" };
      read.note = was;
    } else if (isConfirmedNote(key)) {
      if (was !== null && (typeof was !== "string" || was.length > MAX_CONFIRMED_CHARS))
        return { error: `read.${key} must be text or null` };
      read[key] = was;
    } else return { error: "read names something a call does not keep" };
  }
  return read;
}

function prospectIdOf(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * `firstTouchQueueId` of a log or a start: the first-call row the page
 * showed (a row id), null for none, absent from an older page. Anything
 * else is refused.
 */
function firstTouchRowOf(
  body: Record<string, unknown>,
): { firstTouchQueueId?: number | null } | { error: string } {
  const value = body["firstTouchQueueId"];
  if (value === undefined) return {};
  if (value === null) return { firstTouchQueueId: null };
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? { firstTouchQueueId: value }
    : { error: "firstTouchQueueId must be a queue row id" };
}

export async function callBriefRoute(req: Request): Promise<Response> {
  if (!callsOf(loadConfig()).enabled)
    return jsonResponse({ error: "calls are off for this workspace" }, 409, req);
  const body = await jsonBody(req);
  if (body instanceof Response) return body;
  const prospectId = prospectIdOf(body["prospectId"]);
  if (prospectId == null) return jsonResponse({ error: "prospectId required" }, 400, req);
  const playName = body["playName"];
  if (playName !== undefined && playName !== null && typeof playName !== "string")
    return jsonResponse({ error: "playName must be a string" }, 400, req);
  const technique = body["technique"];
  if (technique !== undefined && technique !== null && !isCallTechnique(technique))
    return jsonResponse({ error: "technique must be a valid call technique" }, 400, req);
  const regenerate =
    body["regenerate"] === true || new URL(req.url).searchParams.get("regenerate") === "1";
  if (!getLedger().getProspectById(prospectId))
    return jsonResponse({ error: "prospect not found" }, 404, req);
  try {
    const play = typeof playName === "string" && playName ? playName : null;
    const brief = await callBriefFor({
      prospectId,
      ...(play ? { playName: play } : {}),
      ...(isCallTechnique(technique) ? { technique } : {}),
      regenerate,
    });
    // Where the offer it restates is kept, so the panel knows which route changes it.
    const offer = callOfferView(prospectId, play);
    return jsonResponse({ brief, ...(offer ? { offer } : {}) }, 200, req);
  } catch (err) {
    const message = (err as Error).message ?? "brief failed";
    // The cadence moved on while the brief was written: nothing was stored.
    return jsonResponse({ error: message }, message === PREVIEW_STEP_MOVED ? 409 : 502, req);
  }
}

export async function logCallRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const prospectId = prospectIdOf(params["id"]);
  if (prospectId == null) return jsonResponse({ error: "bad id" }, 400, req);
  const body = await jsonBody(req);
  if (body instanceof Response) return body;
  if (!isCallOutcome(body["outcome"]))
    return jsonResponse({ error: "outcome must be one of the call outcomes" }, 400, req);
  const note = body["note"];
  if (note !== undefined && note !== null && typeof note !== "string")
    return jsonResponse({ error: "note must be text" }, 400, req);
  if (typeof note === "string" && note.length > MAX_NOTE_CHARS)
    return jsonResponse({ error: `note must be under ${MAX_NOTE_CHARS} characters` }, 400, req);
  const duration = body["durationSec"];
  if (
    duration !== undefined &&
    duration !== null &&
    (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0)
  )
    return jsonResponse({ error: "durationSec must be a non-negative number" }, 400, req);
  const callId = body["callId"];
  if (callId !== undefined && callId !== null && prospectIdOf(callId) == null)
    return jsonResponse({ error: "callId must be a call id" }, 400, req);
  const holdUntil = body["holdUntil"];
  if (
    holdUntil !== undefined &&
    holdUntil !== null &&
    (typeof holdUntil !== "string" || !Number.isFinite(Date.parse(holdUntil)))
  )
    return jsonResponse({ error: "holdUntil must be a date (YYYY-MM-DD)" }, 400, req);
  const playName = body["playName"];
  if (playName !== undefined && playName !== null && typeof playName !== "string")
    return jsonResponse({ error: "playName must be a string" }, 400, req);
  const phone = body["phone"];
  if (
    phone !== undefined &&
    phone !== null &&
    (typeof phone !== "string" || phone.length > MAX_PHONE_CHARS)
  )
    return jsonResponse({ error: "phone must be the number dialled" }, 400, req);
  const commitments = body["commitments"];
  if (
    commitments !== undefined &&
    commitments !== null &&
    (!Array.isArray(commitments) ||
      commitments.length > MAX_COMMITMENTS ||
      commitments.some((c) => typeof c !== "string" || c.length > MAX_COMMITMENT_CHARS))
  )
    return jsonResponse(
      { error: `commitments must be up to ${MAX_COMMITMENTS} short lines of text` },
      400,
      req,
    );
  const currentStep = body["currentStep"];
  if (
    currentStep !== undefined &&
    currentStep !== null &&
    (typeof currentStep !== "number" || !Number.isInteger(currentStep) || currentStep < 0)
  )
    return jsonResponse({ error: "currentStep must be a step index" }, 400, req);
  const enrolledAt = body["enrolledAt"];
  if (
    enrolledAt !== undefined &&
    enrolledAt !== null &&
    (typeof enrolledAt !== "string" || !enrolledAt || enrolledAt.length > 64)
  )
    return jsonResponse({ error: "enrolledAt must be the cadence's enrolment time" }, 400, req);
  const clientKey = body["clientKey"];
  if (
    clientKey !== undefined &&
    clientKey !== null &&
    (typeof clientKey !== "string" || !CLIENT_KEY_RE.test(clientKey))
  )
    return jsonResponse({ error: "clientKey must be 8–64 letters, digits, - or _" }, 400, req);
  const scriptTechnique = body["scriptTechnique"];
  if (
    scriptTechnique !== undefined &&
    scriptTechnique !== null &&
    !isCallTechnique(scriptTechnique)
  )
    return jsonResponse({ error: "unknown scriptTechnique" }, 400, req);
  const offerKey = body["offerKey"];
  if (offerKey !== undefined && offerKey !== null && !isOfferKey(offerKey))
    return jsonResponse({ error: "offerKey must be a brief's offer key" }, 400, req);
  const offerRef = body["offerRef"];
  if (offerRef !== undefined && offerRef !== null && !isOfferKey(offerRef))
    return jsonResponse({ error: "offerRef must be a brief's offer ref" }, 400, req);
  // Absent keeps what the call has; null or blank clears it; text sets it.
  const confirmed: Partial<Record<CallConfirmedNote, string | null>> = {};
  for (const field of CONFIRMED_NOTES) {
    const value = body[field];
    if (value === undefined) continue;
    if (value !== null && typeof value !== "string")
      return jsonResponse({ error: `${field} must be text` }, 400, req);
    if (value !== null && value.length > MAX_CONFIRMED_CHARS)
      return jsonResponse(
        { error: `${field} must be under ${MAX_CONFIRMED_CHARS} characters` },
        400,
        req,
      );
    confirmed[field] = value?.trim() || null;
  }
  const offerFlags = offerFlagsOf(body);
  if ("error" in offerFlags) return jsonResponse(offerFlags, 400, req);
  const read = readStateOf(body["read"]);
  if (read && "error" in read) return jsonResponse(read, 400, req);
  const noteSuggested = body["noteSuggested"];
  if (noteSuggested != null && typeof noteSuggested !== "boolean")
    return jsonResponse({ error: "noteSuggested must be true or false" }, 400, req);
  const suggestedNotes = body["suggestedNotes"];
  if (
    suggestedNotes !== undefined &&
    suggestedNotes !== null &&
    !(Array.isArray(suggestedNotes) && suggestedNotes.every(isConfirmedNote))
  )
    return jsonResponse(
      { error: `suggestedNotes must be a list of ${CONFIRMED_NOTES.join(", ")}` },
      400,
      req,
    );
  const firstTouch = firstTouchRowOf(body);
  if ("error" in firstTouch) return jsonResponse(firstTouch, 400, req);
  const request: LogCallRequest = {
    outcome: body["outcome"],
    ...firstTouch,
    ...(typeof note === "string" ? { note } : {}),
    ...(typeof duration === "number" ? { durationSec: duration } : {}),
    ...(callId != null ? { callId: prospectIdOf(callId)! } : {}),
    ...(typeof playName === "string" && playName ? { playName } : {}),
    ...(typeof holdUntil === "string" ? { holdUntil } : {}),
    ...(typeof phone === "string" && phone.trim() ? { phone } : {}),
    ...(Array.isArray(commitments)
      ? { commitments: (commitments as string[]).map((c) => c.trim()).filter(Boolean) }
      : {}),
    ...(currentStep !== undefined ? { currentStep: currentStep as number | null } : {}),
    ...(typeof enrolledAt === "string" ? { enrolledAt } : {}),
    ...(typeof clientKey === "string" ? { clientKey } : {}),
    ...(isCallTechnique(scriptTechnique) ? { scriptTechnique } : {}),
    ...(isOfferKey(offerKey) ? { offerKey } : {}),
    ...(isOfferKey(offerRef) ? { offerRef } : {}),
    ...offerFlags,
    ...(noteSuggested === true ? { noteSuggested: true as const } : {}),
    ...(read ? { read } : {}),
    ...confirmed,
    ...(Array.isArray(suggestedNotes) && suggestedNotes.length > 0
      ? { suggestedNotes: [...new Set(suggestedNotes as CallConfirmedNote[])] }
      : {}),
  };
  try {
    const actor = currentMember(req);
    const call = recordCall(
      prospectId,
      request,
      new Date(),
      actor?.email ?? null,
      actor?.role ?? "member",
    );
    return jsonResponse({ call }, 200, req);
  } catch (err) {
    if (err instanceof CallLogError)
      return jsonResponse(
        { error: err.message, ...(err.code ? { code: err.code } : {}) },
        err.status,
        req,
      );
    return jsonResponse({ error: (err as Error).message ?? "logging the call failed" }, 500, req);
  }
}

/**
 * GET /api/prospects/:id/call-offer?play=: the offer a call to this person
 * would be made with, the others written for them, and where they are kept
 * (`CallOfferView`), so the dial panel can switch offers before dialling
 * through the queue's or the cadence's offer route. Reads only; `offer` is
 * null when they have none to pick.
 */
export function callOfferRoute(req: Request, params: Record<string, string>): Response {
  const prospectId = prospectIdOf(params["id"]);
  if (prospectId == null) return jsonResponse({ error: "bad id" }, 400, req);
  if (!getLedger().getProspectById(prospectId))
    return jsonResponse({ error: "prospect not found" }, 404, req);
  const play = new URL(req.url).searchParams.get("play");
  return jsonResponse({ offer: callOfferView(prospectId, play || null) }, 200, req);
}

export function prospectCallsRoute(req: Request, params: Record<string, string>): Response {
  const prospectId = prospectIdOf(params["id"]);
  if (prospectId == null) return jsonResponse({ error: "bad id" }, 400, req);
  return jsonResponse({ calls: getLedger().listCallsForProspect(prospectId) }, 200, req);
}

// Bridged calls (docs/calls.md): every route acts for the requesting member,
// so a request that is nobody's is refused even past the server's own gate.

function memberOf(req: Request): { email: string | null; role: "owner" | "member" } | Response {
  const member = currentMember(req);
  return member
    ? { email: member.email, role: member.role }
    : jsonResponse({ error: "sign in as a member to use calls" }, 403, req);
}

function bridgeError(req: Request, err: unknown, fallback: string): Response {
  if (err instanceof CallBridgeRequestError)
    return jsonResponse({ error: err.message }, err.status, req);
  return jsonResponse({ error: (err as Error).message ?? fallback }, 500, req);
}

export async function callsMeRoute(req: Request): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  try {
    return jsonResponse(await callsMe(member.email), 200, req);
  } catch (err) {
    return bridgeError(req, err, "checking the caller ID failed");
  }
}

export async function verifyPhoneRoute(req: Request): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const body = await jsonBody(req);
  if (body instanceof Response) return body;
  const phone = body["phone"];
  if (typeof phone !== "string" || !phone.trim() || phone.length > MAX_PHONE_CHARS)
    return jsonResponse({ error: "phone required" }, 400, req);
  try {
    return jsonResponse(await verifyMemberPhone(member.email, phone), 200, req);
  } catch (err) {
    return bridgeError(req, err, "verifying the phone failed");
  }
}

export async function checkPhoneRoute(req: Request): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  try {
    return jsonResponse(await checkMemberPhone(member.email), 200, req);
  } catch (err) {
    return bridgeError(req, err, "checking the phone failed");
  }
}

export async function removePhoneRoute(req: Request): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  try {
    return jsonResponse(await removeMemberPhone(member.email), 200, req);
  } catch (err) {
    return bridgeError(req, err, "removing the phone failed");
  }
}

export async function startCallRoute(req: Request): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const body = await jsonBody(req);
  if (body instanceof Response) return body;
  const prospectId = prospectIdOf(body["prospectId"]);
  if (prospectId == null) return jsonResponse({ error: "prospectId required" }, 400, req);
  const playName = body["playName"];
  if (playName !== undefined && playName !== null && typeof playName !== "string")
    return jsonResponse({ error: "playName must be a string" }, 400, req);
  const scriptTechnique = body["scriptTechnique"];
  if (
    scriptTechnique !== undefined &&
    scriptTechnique !== null &&
    !isCallTechnique(scriptTechnique)
  )
    return jsonResponse({ error: "unknown scriptTechnique" }, 400, req);
  const offerKey = body["offerKey"];
  if (offerKey !== undefined && offerKey !== null && !isOfferKey(offerKey))
    return jsonResponse({ error: "offerKey must be a brief's offer key" }, 400, req);
  const offerRef = body["offerRef"];
  if (offerRef !== undefined && offerRef !== null && !isOfferKey(offerRef))
    return jsonResponse({ error: "offerRef must be a brief's offer ref" }, 400, req);
  const offerFlags = offerFlagsOf(body);
  if ("error" in offerFlags) return jsonResponse(offerFlags, 400, req);
  const firstTouch = firstTouchRowOf(body);
  if ("error" in firstTouch) return jsonResponse(firstTouch, 400, req);
  try {
    const call = await startBridgedCall({
      prospectId,
      ...firstTouch,
      playName: typeof playName === "string" ? playName : null,
      member: member.email,
      ...(isCallTechnique(scriptTechnique) ? { scriptTechnique } : {}),
      ...(isOfferKey(offerKey) ? { offerKey } : {}),
      ...(isOfferKey(offerRef) ? { offerRef } : {}),
      ...offerFlags,
    });
    return jsonResponse(call, 200, req);
  } catch (err) {
    return bridgeError(req, err, "starting the call failed");
  }
}

/**
 * GET /api/calls/live: the live bar on every page. Reading it moves the
 * reader's own calls on, so a call placed from the dial panel keeps going
 * when the member opens another page.
 */
export async function liveCallsRoute(req: Request): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  try {
    return jsonResponse(await liveCalls(member.email), 200, req);
  } catch (err) {
    return jsonResponse({ error: (err as Error).message ?? "reading live calls failed" }, 500, req);
  }
}

export async function getCallRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const id = prospectIdOf(params["id"]);
  if (id == null) return jsonResponse({ error: "bad id" }, 400, req);
  try {
    return jsonResponse(withCallHold(await refreshBridgedCall(id)), 200, req);
  } catch (err) {
    return bridgeError(req, err, "reading the call failed");
  }
}

export async function hangUpCallRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const id = prospectIdOf(params["id"]);
  if (id == null) return jsonResponse({ error: "bad id" }, 400, req);
  try {
    assertCallActor(id, member, "hangup");
    return jsonResponse(await hangUpBridgedCall(id), 200, req);
  } catch (err) {
    return bridgeError(req, err, "hanging up failed");
  }
}

/** The prospect agreed to recording: record the connected call from now. */
export async function recordCallRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const id = prospectIdOf(params["id"]);
  if (id == null) return jsonResponse({ error: "bad id" }, 400, req);
  try {
    assertCallActor(id, member, "record");
    return jsonResponse(await startBridgedRecording(id), 200, req);
  } catch (err) {
    return bridgeError(req, err, "starting the recording failed");
  }
}

/** POST /api/calls/:id/stop-recording: stop recording a connected call; Record resumes it. */
export async function stopRecordingRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const id = prospectIdOf(params["id"]);
  if (id == null) return jsonResponse({ error: "bad id" }, 400, req);
  try {
    assertCallActor(id, member, "record");
    return jsonResponse(await setBridgedRecordingPaused(id, true), 200, req);
  } catch (err) {
    return bridgeError(req, err, "stopping the recording failed");
  }
}

/** The prospect declined recording: delete it, whether or not an outcome is logged. */
export async function discardRecordingRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const member = memberOf(req);
  if (member instanceof Response) return member;
  const id = prospectIdOf(params["id"]);
  if (id == null) return jsonResponse({ error: "bad id" }, 400, req);
  try {
    assertCallActor(id, member, "discard");
    return jsonResponse(await discardBridgedRecording(id), 200, req);
  } catch (err) {
    return bridgeError(req, err, "deleting the recording failed");
  }
}
