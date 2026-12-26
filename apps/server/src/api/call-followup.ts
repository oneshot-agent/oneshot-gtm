/**
 * The follow-up email of a logged call (plays `_call-followup.ts`): read it,
 * draft it, save an edit, send it. Every route acts for the requesting
 * member, and only the call's own member or an owner gets past the 403.
 */
import { isDraining } from "@oneshot-gtm/core";
import {
  CallFollowupError,
  callFollowupFor,
  draftCallFollowup,
  saveCallFollowup,
  sendCallFollowup,
  type CallFollowupActor,
} from "@oneshot-gtm/plays";
import type { CallFollowupResponse, CallFollowupView } from "@oneshot-gtm/shared-types";
import { currentMember } from "../members.ts";
import { jsonResponse } from "../server.ts";

const MAX_SUBJECT_CHARS = 200;
const MAX_BODY_CHARS = 5000;

type Params = Record<string, string>;

function actorOf(req: Request): CallFollowupActor | Response {
  const member = currentMember(req);
  return member
    ? { email: member.email, role: member.role }
    : jsonResponse({ error: "sign in as a member to use calls" }, 403, req);
}

function callIdOf(params: Params): number | null {
  const id = Number(params["id"]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The JSON object a write carries; an empty body reads as `{}`. */
async function bodyOf(req: Request): Promise<Record<string, unknown> | Response> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    // Answered below with the same 400.
  }
  return jsonResponse({ error: "body must be a JSON object" }, 400, req);
}

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/** Run one follow-up action and answer with the follow-up as it then stands. */
async function answer(
  req: Request,
  fallback: string,
  run: () => CallFollowupView | null | Promise<CallFollowupView | null>,
): Promise<Response> {
  try {
    return jsonResponse({ followup: await run() } satisfies CallFollowupResponse, 200, req);
  } catch (err) {
    if (err instanceof CallFollowupError)
      return jsonResponse(
        { error: err.message, ...(err.code ? { code: err.code } : {}) },
        err.status,
        req,
      );
    return jsonResponse({ error: (err as Error).message ?? fallback }, 502, req);
  }
}

export async function getCallFollowupRoute(req: Request, params: Params): Promise<Response> {
  const actor = actorOf(req);
  if (actor instanceof Response) return actor;
  const callId = callIdOf(params);
  if (callId == null) return jsonResponse({ error: "bad id" }, 400, req);
  return answer(req, "reading the follow-up failed", () => callFollowupFor(callId, actor));
}

/** POST: draft the follow-up, or with `revision` write that unsent draft again. One paid completion, more when a writing check asks for a rewrite. */
export async function draftCallFollowupRoute(req: Request, params: Params): Promise<Response> {
  const actor = actorOf(req);
  if (actor instanceof Response) return actor;
  const callId = callIdOf(params);
  if (callId == null) return jsonResponse({ error: "bad id" }, 400, req);
  const body = await bodyOf(req);
  if (body instanceof Response) return body;
  const revision = body["revision"] ?? null;
  if (revision !== null && !isRevision(revision))
    return jsonResponse({ error: "revision must be the draft's revision" }, 400, req);
  return answer(req, "drafting the follow-up failed", () =>
    draftCallFollowup({ callId, actor, revision }),
  );
}

export async function saveCallFollowupRoute(req: Request, params: Params): Promise<Response> {
  const actor = actorOf(req);
  if (actor instanceof Response) return actor;
  const callId = callIdOf(params);
  if (callId == null) return jsonResponse({ error: "bad id" }, 400, req);
  const body = await bodyOf(req);
  if (body instanceof Response) return body;
  const { revision, subject, body: text } = body;
  if (!isRevision(revision))
    return jsonResponse({ error: "revision must be the draft's revision" }, 400, req);
  if (typeof subject !== "string" || subject.length > MAX_SUBJECT_CHARS)
    return jsonResponse(
      { error: `subject must be text under ${MAX_SUBJECT_CHARS} characters` },
      400,
      req,
    );
  if (typeof text !== "string" || !text.trim() || text.length > MAX_BODY_CHARS)
    return jsonResponse(
      { error: `body must be text under ${MAX_BODY_CHARS} characters` },
      400,
      req,
    );
  return answer(req, "saving the follow-up failed", () =>
    saveCallFollowup({ callId, actor, revision, subject, body: text }),
  );
}

export async function sendCallFollowupRoute(req: Request, params: Params): Promise<Response> {
  const actor = actorOf(req);
  if (actor instanceof Response) return actor;
  const callId = callIdOf(params);
  if (callId == null) return jsonResponse({ error: "bad id" }, 400, req);
  const body = await bodyOf(req);
  if (body instanceof Response) return body;
  const revision = body["revision"];
  if (!isRevision(revision))
    return jsonResponse({ error: "revision must be the draft's revision" }, 400, req);
  const acknowledge = body["acknowledgeUnconfirmed"] ?? false;
  if (typeof acknowledge !== "boolean")
    return jsonResponse({ error: "acknowledgeUnconfirmed must be true or false" }, 400, req);
  // Asked after the body is read: a restart may have begun meanwhile.
  if (isDraining())
    return jsonResponse({ error: "server restarting — retry in a moment" }, 503, req);
  return answer(req, "sending the follow-up failed", () =>
    sendCallFollowup({ callId, actor, revision, acknowledgeUnconfirmed: acknowledge }),
  );
}
