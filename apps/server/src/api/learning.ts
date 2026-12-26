import {
  demoMode,
  getLedger,
  decideLearning,
  LearningDecisionError,
  recoverLearningApplications,
} from "@oneshot-gtm/core";
import type {
  LearningDecisionResult,
  LearningGuidanceResult,
  LearningKind,
  LearningProposalStatus,
  LearningProposalView,
  LearningProposalsResult,
} from "@oneshot-gtm/shared-types";
import { evidenceFor, notStored } from "../learning-evidence.ts";
import { linkedInViewer } from "../members.ts";
import { jsonResponse } from "../server.ts";

/**
 * Unified learning review (issue #813). One list and one decision path for
 * every learned change: a writing preference, a prospect's angle, a play's
 * configured angle set, the ICP one-liner. Approval is the only way any of
 * them reaches a draft, and it changes only drafts written afterwards —
 * nothing here rewrites or sends an existing draft.
 *
 * Each kind has an `apply` (write the approved value where the active value
 * lives) and a `revert` (put the proposal's `current` snapshot back), both
 * behind a baseline check: the proposal was computed against the value
 * active when it was generated, so if that value has since moved (a /setup
 * edit, another approval) the approval is refused with 409 rather than
 * silently discarding the newer decision. The order mirrors the #750 ICP
 * route: check → decide → apply → mark applied → mark siblings stale, and a
 * failed apply reverts the decision so the store never records an approval
 * that did not take effect.
 */

const KINDS: ReadonlyArray<LearningKind> = [
  "preference",
  "prospect_angle",
  "campaign_angle",
  "icp",
  "offer",
];
const STATUSES: ReadonlyArray<LearningProposalStatus> = [
  "pending",
  "approved",
  "dismissed",
  "stale",
  "rolled_back",
];
const READ_ONLY = { error: "The demo is read-only." };

function parseKind(v: string | null): LearningKind | undefined {
  return v && (KINDS as ReadonlyArray<string>).includes(v) ? (v as LearningKind) : undefined;
}

/**
 * The proposal as the member making the request reads it. The scope is named
 * as the founder knows it — a prospect's name rather than its id, the play's
 * name for a campaign angle — resolved at read time so rows proposed before
 * this field existed get it too. The evidence leaves out LinkedIn messages on
 * an account another member connected (`evidenceFor`).
 */
function withScopeLabel(
  viewer: ReturnType<typeof linkedInViewer>,
  prospects: Map<number, { name: string | null; company: string | null }>,
  stored: LearningProposalView,
): LearningProposalView {
  const p = { ...stored, evidence: evidenceFor(viewer, stored.evidence, stored) };
  if (p.kind === "prospect_angle" && p.scope.prospectId != null) {
    const prospect = prospects.get(p.scope.prospectId);
    const label = [prospect?.name, prospect?.company].filter(Boolean).join(" · ");
    return { ...p, scopeLabel: label || null };
  }
  if (p.kind === "campaign_angle") return { ...p, scopeLabel: p.scope.playName ?? null };
  return { ...p, scopeLabel: null };
}

/** GET /api/learning/proposals?kind&status&prospectId&playName&limit — `status` defaults to pending; `all` for history. */
export function listLearningProposalsRoute(req: Request): Response {
  const ledger = getLedger();
  recoverLearningApplications(ledger);
  const url = new URL(req.url);
  const statusParam = url.searchParams.get("status");
  const status =
    statusParam === "all"
      ? "all"
      : statusParam && (STATUSES as ReadonlyArray<string>).includes(statusParam)
        ? (statusParam as LearningProposalStatus)
        : "pending";
  const prospectId = Number.parseInt(url.searchParams.get("prospectId") ?? "", 10);
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const raw = ledger.learning.list({
    kind: parseKind(url.searchParams.get("kind")),
    status,
    ...(Number.isFinite(prospectId) ? { prospectId } : {}),
    ...(url.searchParams.get("playName") ? { playName: url.searchParams.get("playName")! } : {}),
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 500) : 200,
  });
  // Resolve viewer once and batch-load prospect names/companies instead of N+1 per proposal.
  const viewer = linkedInViewer(req);
  const ids = raw
    .filter((p) => p.kind === "prospect_angle" && p.scope.prospectId != null)
    .map((p) => p.scope.prospectId!);
  const prospects = new Map<number, { name: string | null; company: string | null }>();
  if (ids.length > 0) {
    if (typeof ledger.listProspectsByIds === "function") {
      for (const [id, p] of ledger.listProspectsByIds(ids)) prospects.set(id, p);
    } else {
      for (const id of new Set(ids)) {
        const p = ledger.getProspectById(id);
        if (p) prospects.set(id, p);
      }
    }
  }
  const body: LearningProposalsResult = {
    proposals: raw.map((p) => withScopeLabel(viewer, prospects, p)),
  };
  return notStored(jsonResponse(body, 200, req));
}

/**
 * POST /api/learning/proposals/:id/approve, body `{ value? }` for an
 * edit-and-approve. 409 on an unknown id, a decided proposal, or a moved
 * baseline; 500 (and the decision reverted) when applying failed.
 */
export async function approveLearningProposalRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  if (demoMode()) return jsonResponse(READ_ONLY, 403, req);
  let body: { value?: unknown } = {};
  try {
    body = (await req.json()) as { value?: unknown };
  } catch {
    /* approve as proposed */
  }
  return decisionResponse(req, params, "approve", body?.value);
}

function decisionResponse(
  req: Request,
  params: Record<string, string>,
  action: "approve" | "dismiss" | "rollback",
  value?: unknown,
): Response {
  if (demoMode()) return jsonResponse(READ_ONLY, 403, req);
  try {
    const ledger = getLedger();
    const decided = decideLearning(ledger, params["id"] ?? "", action, value);
    const prospects = new Map<number, { name: string | null; company: string | null }>();
    if (decided.kind === "prospect_angle" && decided.scope.prospectId != null) {
      const p = ledger.getProspectById(decided.scope.prospectId);
      if (p) prospects.set(decided.scope.prospectId, p);
    }
    const proposal = withScopeLabel(linkedInViewer(req), prospects, decided);
    return notStored(
      jsonResponse({ ok: true, proposal } satisfies LearningDecisionResult, 200, req),
    );
  } catch (e) {
    return jsonResponse(
      { error: (e as Error).message },
      e instanceof LearningDecisionError ? e.status : 500,
      req,
    );
  }
}

export function dismissLearningProposalRoute(
  req: Request,
  params: Record<string, string>,
): Response {
  return decisionResponse(req, params, "dismiss");
}
export function rollbackLearningProposalRoute(
  req: Request,
  params: Record<string, string>,
): Response {
  return decisionResponse(req, params, "rollback");
}

/** GET /api/learning/guidance — every approved preference, enabled or not, with the current guidance version. */
export function listLearningGuidanceRoute(req: Request): Response {
  const learning = getLedger().learning;
  const viewer = linkedInViewer(req);
  const body: LearningGuidanceResult = {
    version: learning.guidanceVersion(),
    // The rule is every member's; the LinkedIn messages behind it are not.
    guidance: learning
      .listGuidance(true)
      .map((g) => Object.assign({}, g, { evidence: evidenceFor(viewer, g.evidence) })),
  };
  return notStored(jsonResponse(body, 200, req));
}

/** POST /api/learning/guidance/:id, body `{ enabled }`. */
export async function setLearningGuidanceRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  if (demoMode()) return jsonResponse(READ_ONLY, 403, req);
  let body: { enabled?: unknown } = {};
  try {
    body = (await req.json()) as { enabled?: unknown };
  } catch {
    return jsonResponse({ error: "invalid JSON body" }, 400, req);
  }
  if (typeof body.enabled !== "boolean")
    return jsonResponse({ error: "enabled (boolean) required" }, 400, req);
  try {
    getLedger().learning.setGuidanceEnabled(params["id"] ?? "", body.enabled);
  } catch (err) {
    return jsonResponse({ error: (err as Error).message }, 409, req);
  }
  return jsonResponse({ ok: true }, 200, req);
}

/** POST /api/learning/guidance/:id/rollback — the preference stops applying for good. */
export function rollbackLearningGuidanceRoute(
  req: Request,
  params: Record<string, string>,
): Response {
  if (demoMode()) return jsonResponse(READ_ONLY, 403, req);
  const ledger = getLedger();
  const id = params["id"] ?? "";
  const row = ledger.learning.getGuidance(id);
  if (!row) return jsonResponse({ error: "Learned preference not found" }, 409, req);
  return ledger.transaction(() => {
    if (!ledger.learning.rollbackGuidance(id))
      return jsonResponse({ error: "Learned preference was already rolled back" }, 409, req);
    if (row.proposalId) ledger.learning.rollback(row.proposalId, new Date().toISOString());
    return jsonResponse({ ok: true }, 200, req);
  });
}
