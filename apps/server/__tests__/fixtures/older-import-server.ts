import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { communityThread, currentWorkspaceName, getLedger } from "@oneshot-gtm/core";
import { portableQueuePayload, type MovedFrom } from "@oneshot-gtm/find";
import { MANUAL_PLAYS, PLAYS } from "@oneshot-gtm/plays";
import type { ImportQueueRowRequest, ImportQueueRowResult } from "@oneshot-gtm/shared-types";
import { jsonResponse } from "../../src/server.ts";

// An older build's server on a workspace ledger: POST /api/queue/import as the
// build before moves carried ids served it. `isImportRequest` and
// `importQueueRowRoute` are that build's source, unchanged; it asks the ledger
// nothing before it writes the row. Run as a process of its own, it prints its
// port. While OLDER_IMPORT_HOLD names a directory holding a file `hold`, an
// import stops at its write to the ledger, says so with a file `held`, and
// goes on once a file `release` is there.

/** That build re-derived the row after its write; providers are out of this test's reach. */
const startImportRederive = (_queueId: number): void => {};

function isImportRequest(body: unknown): body is ImportQueueRowRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  const from = b["movedFrom"];
  return (
    typeof b["playName"] === "string" &&
    b["playName"].trim() !== "" &&
    typeof b["dedupeKey"] === "string" &&
    b["dedupeKey"].trim() !== "" &&
    typeof b["source"] === "string" &&
    !!b["payload"] &&
    typeof b["payload"] === "object" &&
    !Array.isArray(b["payload"]) &&
    !!from &&
    typeof from === "object" &&
    typeof (from as { workspace?: unknown }).workspace === "string" &&
    typeof (from as { queueId?: unknown }).queueId === "number"
  );
}

async function importQueueRowRoute(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "JSON body required" }, 400, req);
  }
  if (!isImportRequest(body)) {
    return jsonResponse(
      {
        error:
          "body must be {playName, dedupeKey, source, payload, movedFrom:{workspace, queueId}}",
      },
      400,
      req,
    );
  }
  // The sender checked who held this port before posting; a different
  // workspace that took the port since must not keep the row.
  if (body.toWorkspace !== undefined && body.toWorkspace !== currentWorkspaceName()) {
    return jsonResponse(
      { error: `this server is workspace "${currentWorkspaceName()}", not the move's destination` },
      409,
      req,
    );
  }
  const playName = body.playName.trim();
  if (!(playName in PLAYS) && !(playName in MANUAL_PLAYS)) {
    return jsonResponse({ error: `unknown play '${playName}'` }, 400, req);
  }
  const portable = portableQueuePayload(body.payload);
  if (!portable) return jsonResponse({ error: "payload must be an object" }, 400, req);
  const movedFrom: MovedFrom = {
    workspace: body.movedFrom.workspace,
    queueId: body.movedFrom.queueId,
    at: new Date().toISOString(),
  };
  const payload = { ...portable, movedFrom };
  const thread = communityThread(payload);
  if (playName === "community-reply" && !thread)
    return jsonResponse({ error: "valid community thread required" }, 400, req);
  const notes = `moved from ${movedFrom.workspace}`;
  const ledger = getLedger();
  const dedupeKey = body.dedupeKey.trim();
  const inserted = ledger.enqueueTarget({
    playName,
    payload,
    dedupeKey,
    source: body.source,
    ...(thread ? { channel: thread.platform } : {}),
    notes,
  });
  if (inserted != null) {
    startImportRederive(inserted);
    const out: ImportQueueRowResult = { queueId: inserted, reused: false };
    return jsonResponse(out, 201, req);
  }
  // Unique (play_name, dedupe_key): this workspace already has the person on
  // this play. Re-open it unless it actually went out from here.
  const existing = ledger.getQueueRowByDedupe(playName, dedupeKey);
  if (!existing) return jsonResponse({ error: "could not enqueue the row" }, 500, req);
  if (existing.status === "sent" || existing.sent_at != null || existing.send_started_at != null) {
    return jsonResponse(
      { error: `already sent to this person from this workspace (row #${existing.id})` },
      409,
      req,
    );
  }
  // Draft first, status last: a draft written here against an older
  // payload/edge must not be sendable verbatim, and if the process dies
  // between these writes the row is left rejected with no draft (harmless)
  // rather than pending with a stale one that a later approval could send.
  // A row whose channel follows its payload cannot change it under a live
  // drain lease, and the payload is refused with it. The lease is read and the
  // draft dropped under one write lock, so a drain that claims the row after
  // `existing` was read still leaves a refused import's row exactly as it was.
  if (ledger.updateQueuePayload({ id: existing.id, payload, clearDraft: true }) === "busy") {
    return jsonResponse(
      { error: `row #${existing.id} is being drafted right now; try again in a few minutes` },
      409,
      req,
    );
  }
  ledger.setQueueStatus({ id: existing.id, status: "pending", notes });
  startImportRederive(existing.id);
  const out: ImportQueueRowResult = { queueId: existing.id, reused: true };
  return jsonResponse(out, 200, req);
}

const ledger = getLedger();
const holdDir = process.env["OLDER_IMPORT_HOLD"];
const write = ledger.enqueueTarget.bind(ledger);
ledger.enqueueTarget = (input) => {
  if (holdDir && existsSync(join(holdDir, "hold"))) {
    writeFileSync(join(holdDir, "held"), "");
    while (!existsSync(join(holdDir, "release"))) Bun.sleepSync(10);
  }
  return write(input);
};

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  // A held import answers long after it was taken.
  idleTimeout: 120,
  fetch: (req) =>
    new URL(req.url).pathname === "/api/queue/import"
      ? importQueueRowRoute(req)
      : new Response("not found", { status: 404 }),
});
console.log(server.port);
