import { getLedger, safeParseJsonRecord, titleCompanyHold } from "@oneshot-gtm/core";
import { jsonResponse } from "../server.ts";

/**
 * POST /api/queue/:id/title-company `{ approve: true }`: the founder confirms
 * the person works at the row's company although their title names another
 * employer. The approval covers this title at this company, and the sequence
 * the row starts, so a changed title or company is checked again. 409 when
 * the row is no longer pending or approved, or changed underneath the request.
 */
export async function approveTitleCompanyRoute(
  req: Request,
  params: Record<string, string>,
): Promise<Response> {
  const id = Number.parseInt(params["id"] ?? "", 10);
  if (!Number.isFinite(id)) return jsonResponse({ error: "bad id" }, 400, req);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || (body as { approve?: unknown }).approve !== true) {
    return jsonResponse({ error: "body must be { approve: true }" }, 400, req);
  }
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  const payload = safeParseJsonRecord(row.payload_json);
  if (!payload) return jsonResponse({ error: "row payload is not valid JSON" }, 400, req);
  const hold = titleCompanyHold(payload);
  if (!hold) return jsonResponse({ error: "the row's send is not held for its title" }, 400, req);
  const ok = ledger.patchLiveQueuePayload({
    id,
    patch: { titleCompanyApproved: hold.key },
    expectPayloadJson: row.payload_json,
  });
  if (!ok) {
    return jsonResponse(
      { error: "row is no longer pending or approved, or it changed; refresh and review it again" },
      409,
      req,
    );
  }
  return jsonResponse({ ok: true, approved: hold.key }, 200, req);
}
