import { getLedger, safeParseJsonRecord, titleCompanyHold } from "@oneshot-gtm/core";
import { jsonResponse } from "../server.ts";

/**
 * POST /api/queue/:id/title-company `{ approve: true, key }`: the founder confirms
 * the person works at the row's company although their title names another
 * employer. `key` is the pair they were shown (`sendHold.key`), and all the
 * approval covers. 409 when the row's pair is another one by now, or the row
 * is no longer pending or approved.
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
  const { approve, key } = (body ?? {}) as { approve?: unknown; key?: unknown };
  if (approve !== true || typeof key !== "string") {
    return jsonResponse({ error: "body must be { approve: true, key }" }, 400, req);
  }
  const ledger = getLedger();
  const row = ledger.getQueueRow(id);
  if (!row) return jsonResponse({ error: `row #${id} not found` }, 404, req);
  const payload = safeParseJsonRecord(row.payload_json);
  if (!payload) return jsonResponse({ error: "row payload is not valid JSON" }, 400, req);
  if (titleCompanyHold(payload)?.key !== key) {
    return jsonResponse(
      { error: "the row's title or company changed; refresh and review it again" },
      409,
      req,
    );
  }
  const ok = ledger.patchLiveQueuePayload({
    id,
    patch: { titleCompanyApproved: key },
    expectPayloadJson: row.payload_json,
  });
  if (!ok) {
    return jsonResponse(
      { error: "row is no longer pending or approved, or it changed; refresh and review it again" },
      409,
      req,
    );
  }
  return jsonResponse({ ok: true, approved: key }, 200, req);
}
