import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/queue/:id/move. The source side of a cross-workspace move.
// Registry from a temp dir (never the real one); every network call stubbed:
// the destination's health probe and its /api/queue/import.

const tmp = mkdtempSync(join(tmpdir(), "oneshot-move-route-"));
const alphaHome = join(tmp, "alpha");
mkdirSync(alphaHome, { recursive: true });
writeFileSync(
  join(tmp, "registry.json"),
  JSON.stringify({
    default: "default",
    workspaces: { alpha: { home: alphaHome, port: 3999, createdAt: "2026-08-24T00:00:00Z" } },
  }),
);
process.env["ONESHOT_GTM_WORKSPACES"] = tmp;
process.env["ONESHOT_GTM_WORKSPACE"] = "default";
process.env["PORT"] = "3030";

/** What the stubbed destination does: health answers only once `up`; import answers `importReply`. */
let up = true;
/** The health body: `{}` is a build from before health named its workspace. */
let healthBody: Record<string, unknown> = {
  queueMoveReports: true,
  ledger: "alpha-ledger",
  ledgerSession: "alpha-session",
};
let importReply: { status: number; body: unknown } = {
  status: 201,
  body: { queueId: 77, reused: false },
};
const importBodies: unknown[] = [];
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.endsWith("/api/health")) {
    if (!up) throw new Error("down");
    return new Response(JSON.stringify(healthBody), { status: 200 });
  }
  if (url.endsWith("/api/queue/import/v2")) {
    importBodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(importReply.body), { status: importReply.status });
  }
  throw new Error(`unexpected fetch ${url}`);
});
vi.stubGlobal("fetch", fetchMock);

type Row = {
  id: number;
  play_name: string;
  payload_json: string;
  dedupe_key: string;
  source: string | null;
  status: string;
  notes: string | null;
  sent_at: string | null;
  send_started_at: string | null;
  drain_claimed_at: string | null;
  revision?: number;
};
let row: Row | null = null;
/** Every status/notes write, in order. The reserve/restore dance is the point. */
const statusCalls: Array<Record<string, unknown>> = [];
const noteCalls: Array<Record<string, unknown>> = [];
/** Moves the mocked ledger reserved and has not settled, as its move records would show. */
let unsettled = 0;
/** The reservation the mocked ledger made: its note and the row it found. */
let reservation: { notes: string; found: Row; dropped: boolean } | null = null;
/** Every compare-and-set restore attempt (#983), with whether it landed. */
const restoreCalls: Array<Record<string, unknown>> = [];
/** The per-move id is random; a move's note is `moved to <workspace> #<8 hex>`. */
const movedTo = (workspace: string, prefix = "") =>
  new RegExp(`^${prefix}moved to ${workspace} #[0-9a-f]{8}$`);

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  const setQueueStatus = (input: Record<string, unknown>) => {
    statusCalls.push(input);
    // A person's rejection drops what a move's reservation found, as the ledger does.
    if (reservation && input["status"] === "rejected" && input["decidedBy"] === "human")
      reservation.dropped = true;
    // Mirror the write so the post-import re-read sees it.
    if (row && typeof input["status"] === "string") row.status = input["status"];
    if (row && typeof input["notes"] === "string") row.notes = input["notes"];
  };
  const restoreQueueMoveIf = (input: {
    id: number;
    reservedNotes: string;
    status: string;
    notes: string | null;
  }) => {
    // Mirror the ledger's single UPDATE: lands only while the row is still
    // `rejected` with the reservation note, never puts a sent row back live.
    const live = input.status === "pending" || input.status === "approved";
    const landed =
      !!row &&
      row.status === "rejected" &&
      row.notes === input.reservedNotes &&
      !(live && row.sent_at != null);
    restoreCalls.push({ ...input, landed });
    if (landed && row) {
      row.status = input.status;
      row.notes = input.notes === "" ? null : input.notes;
    }
    return landed;
  };
  const moveRefusal = (r: Row) =>
    r.status === "sent" || r.sent_at != null
      ? "sent"
      : r.status === "approved"
        ? "approved"
        : r.send_started_at != null
          ? "sending"
          : r.drain_claimed_at && Date.now() - Date.parse(r.drain_claimed_at) < 15 * 60_000
            ? "draining"
            : unsettled > 0
              ? "moving"
              : null;
  return {
    ...actual,
    getLedger: () => ({
      getQueueRow: () => row,
      findProspectByEmail: () => undefined,
      setQueueStatus,
      // As the ledger does: refused only while a send holds the row.
      rejectUnlessSending: (input: Record<string, unknown>) => {
        setQueueStatus({ ...input, status: "rejected" });
        return true;
      },
      moveRefusal,
      // Asked how a move ended, the stubbed destination never answers in this file.
      pendingQueueMoves: () => (unsettled > 0 ? [{ moveId: "m", destination: "alpha" }] : []),
      reserveQueueMove: ({
        moveId: _moveId,
        destination: _destination,
        destinationLedger: _destinationLedger,
        destinationSession: _destinationSession,
        noteFor,
        ...input
      }: Record<string, unknown> & { noteFor?: (r: Row) => string }) => {
        if (!row || moveRefusal(row)) return null;
        unsettled++;
        const found = { ...row };
        const notes = noteFor ? noteFor(found) : String(input["notes"]);
        setQueueStatus({ ...input, notes, status: "rejected" });
        reservation = { notes, found, dropped: false };
        return found;
      },
      // As the ledger does: a refused move restores what its reservation found.
      settleQueueMove: (input: { restore?: boolean }) => {
        unsettled--;
        const made = reservation!;
        return input.restore && !made.dropped
          ? restoreQueueMoveIf({
              id: made.found.id,
              reservedNotes: made.notes,
              status: made.found.status,
              notes: made.found.notes,
            })
          : false;
      },
      // As the ledger does: the approval lands only on the revision it names,
      // and never while a move of the row has not reported.
      approveQueueRowAsReviewed: ({ revision, ...decision }: Record<string, unknown>) => {
        if (!row || revision !== (row.revision ?? 0)) return "changed";
        if (unsettled > 0) return "moving";
        statusCalls.push({ ...decision, status: "approved", decidedBy: "human" });
        row.status = "approved";
        return "approved";
      },
      setQueueNotes: (input: Record<string, unknown>) => {
        noteCalls.push(input);
        if (row && typeof input["notes"] === "string") row.notes = input["notes"];
      },
    }),
  };
});

// Approving buys recent posts in the background; never here.
vi.mock("@oneshot-gtm/find", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find")),
  scheduleNewsfeedOnApproval: () => {},
}));

const {
  approveQueueRoute,
  moveQueueRowRoute,
  moveNote,
  rejectQueueRoute,
  REJECT_REASON_MAX_CHARS,
} = await import("../src/api/queue.ts");
const { _setLaunchSpawn } = await import("../src/api/workspace.ts");

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const req = (body: unknown) =>
  new Request("http://127.0.0.1:3030/api/queue/746/move", {
    method: "POST",
    body: JSON.stringify(body),
  });

/** A founder's reject/approve click on the row: no reason, and for an approve the revision the page read. */
const decide = (action: string, revision = row?.revision ?? 0) =>
  new Request(`http://127.0.0.1:3030/api/queue/746/${action}`, {
    method: "POST",
    ...(action === "approve" ? { body: JSON.stringify({ revision }) } : {}),
  });

beforeEach(() => {
  up = true;
  importReply = { status: 201, body: { queueId: 77, reused: false } };
  importBodies.length = 0;
  statusCalls.length = 0;
  noteCalls.length = 0;
  restoreCalls.length = 0;
  unsettled = 0;
  healthBody = { queueMoveReports: true, ledger: "alpha-ledger", ledgerSession: "alpha-session" };
  reservation = null;
  fetchMock.mockClear();
  _setLaunchSpawn();
  row = {
    id: 746,
    play_name: "accelerator-batch",
    payload_json: JSON.stringify({
      name: "Ada",
      email: "ada@example.com",
      cohort: "yc-w26",
      yourEdge: "the beta edge",
      icpVerdict: "pass",
    }),
    dedupe_key: "acc:ada@example.com",
    source: "find:accelerator-batch:yc-w26",
    status: "pending",
    notes: null,
    sent_at: null,
    send_started_at: null,
    drain_claimed_at: null,
  };
});

describe("moveNote", () => {
  it("writes the destination and move id, appends to a human reason, replaces a machine one", () => {
    expect(moveNote(null, "alpha", "a1")).toBe("moved to alpha #a1");
    expect(moveNote("wrong stage", "alpha", "a1")).toBe("wrong stage · moved to alpha #a1");
    expect(moveNote("auto: batch too old", "alpha", "a1")).toBe("moved to alpha #a1");
  });

  it("replaces an earlier move's marker, with or without an id, so the note names the move that holds the row", () => {
    expect(moveNote("wrong stage · moved to alpha #a1", "alpha", "b2")).toBe(
      "wrong stage · moved to alpha #b2",
    );
    expect(moveNote("moved to alpha #a1", "beta", "b2")).toBe("moved to beta #b2");
    expect(moveNote("wrong stage · moved to alpha", "alpha", "b2")).toBe(
      "wrong stage · moved to alpha #b2",
    );
    expect(moveNote("they moved to Berlin", "alpha", "b2")).toBe(
      "they moved to Berlin · moved to alpha #b2",
    );
  });

  it("trims a long reason to the cap and never the move marker", () => {
    const note = moveNote("x".repeat(400), "alpha", "a1b2c3d4");
    expect(note).toHaveLength(REJECT_REASON_MAX_CHARS);
    expect(note.endsWith(" · moved to alpha #a1b2c3d4")).toBe(true);
  });
});

describe("POST /api/queue/:id/move", () => {
  it("imports the portable payload into the running destination, then rejects the row here", async () => {
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      destination: { name: "alpha", port: 3999, queueId: 77, reused: false },
    });
    expect(importBodies).toHaveLength(1);
    const sent = importBodies[0] as Record<string, unknown>;
    expect(sent["playName"]).toBe("accelerator-batch");
    expect(sent["dedupeKey"]).toBe("acc:ada@example.com");
    expect(sent["source"]).toBe("find:accelerator-batch:yc-w26");
    expect(sent["movedFrom"]).toEqual({
      workspace: "default",
      queueId: 746,
      moveId: expect.any(String),
    });
    // The destination checks this against its own name before it writes.
    expect(sent["toWorkspace"]).toBe("alpha");
    const payload = sent["payload"] as Record<string, unknown>;
    expect(payload).toEqual({ name: "Ada", email: "ada@example.com", cohort: "yc-w26" });
    expect(statusCalls).toEqual([
      {
        id: 746,
        status: "rejected",
        decidedBy: "human",
        decisionReason: "other",
        member: null,
        notes: expect.stringMatching(movedTo("alpha")),
      },
    ]);
  });

  it("keeps an already-rejected row's reason and appends the destination", async () => {
    row!.status = "rejected";
    row!.notes = "wrong industry";
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(200);
    expect(statusCalls[0]?.["notes"]).toMatch(movedTo("alpha", "wrong industry · "));
  });

  it("starts a stopped destination and waits for it before importing", async () => {
    up = false;
    const spawned: string[] = [];
    _setLaunchSpawn(({ env }) => {
      spawned.push(`${env["ONESHOT_GTM_WORKSPACE"]}:${env["PORT"]}`);
      up = true; // the child "comes up" before the next probe
    });
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(200);
    expect(spawned).toEqual(["alpha:3999"]);
    expect(importBodies).toHaveLength(1);
  });

  it("never imports into a different workspace answering on the destination's port, and writes nothing", async () => {
    row!.notes = "looks good";
    healthBody = { ok: true, workspace: "beta" };
    const spawn = vi.fn();
    _setLaunchSpawn(spawn);
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain(
      'workspace "beta" is answering',
    );
    expect(importBodies).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(statusCalls).toEqual([]);
    expect(row).toMatchObject({ status: "pending", notes: "looks good" });

    // The same port answering as the destination itself takes the row.
    healthBody = {
      ok: true,
      workspace: "alpha",
      queueMoveReports: true,
      ledger: "alpha-ledger",
      ledgerSession: "alpha-session",
    };
    expect((await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" })).status).toBe(200);
    expect(importBodies).toHaveLength(1);
  });

  it("refuses a destination whose build cannot report how a move ended, and writes nothing", async () => {
    healthBody = { ok: true, workspace: "alpha" };
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/older build/);
    expect(importBodies).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it("refuses a destination whose build names no server session to hold to its answer, and writes nothing", async () => {
    healthBody = { ok: true, workspace: "alpha", queueMoveReports: true, ledger: "alpha-ledger" };
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/older build/);
    expect(importBodies).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it("refuses an approved row: reject it first", async () => {
    row!.status = "approved";
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/reject it first/);
    expect(importBodies).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it("refuses a company found again for another audience, and writes nothing", async () => {
    row!.dedupe_key = "list-page:acme.example@finance";
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/another audience/);
    expect(importBodies).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it("restores the row as its reservation found it when the destination refuses", async () => {
    row!.notes = "looks good";
    importReply = {
      status: 409,
      body: { error: "already sent to this person from this workspace (row #9)" },
    };
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("alpha: already sent");
    expect(statusCalls.map((c) => c["status"])).toEqual(["rejected"]);
    expect(restoreCalls).toEqual([
      {
        id: 746,
        reservedNotes: statusCalls[0]?.["notes"],
        status: "pending",
        notes: "looks good",
        landed: true,
      },
    ]);
    expect(noteCalls).toEqual([]);
    expect(row).toMatchObject({ status: "pending", notes: "looks good" });
  });

  it("leaves the row alone when its note changed under the reservation (restore is a compare-and-set)", async () => {
    let release!: (response: Response) => void;
    const paused = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    fetchMock.mockResolvedValueOnce(new Response("{}"));
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          queueMoveReports: true,
          ledger: "alpha-ledger",
          ledgerSession: "alpha-session",
        }),
      ),
    );
    fetchMock.mockImplementationOnce(() => {
      reached();
      return paused;
    });
    const moving = moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    await waiting;
    // The founder rejects the row by hand while the destination is slow.
    row!.notes = "wrong stage";
    release(new Response(JSON.stringify({ error: "refused" }), { status: 409 }));
    expect((await moving).status).toBe(409);
    expect(restoreCalls).toEqual([expect.objectContaining({ status: "pending", landed: false })]);
    expect(row).toMatchObject({ status: "rejected", notes: "wrong stage" });
  });

  it("keeps a founder's reject made during the move even when it leaves the reservation's note", async () => {
    let release!: (response: Response) => void;
    const paused = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    fetchMock.mockResolvedValueOnce(new Response("{}"));
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          queueMoveReports: true,
          ledger: "alpha-ledger",
          ledgerSession: "alpha-session",
        }),
      ),
    );
    fetchMock.mockImplementationOnce(() => {
      reached();
      return paused;
    });
    const moving = moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    await waiting;
    const reservedNote = row!.notes;
    // No reason typed: status and note stay exactly as the reservation wrote them.
    const rejected = await rejectQueueRoute(
      new Request("http://127.0.0.1:3030/api/queue/746/reject", { method: "POST" }),
      { id: "746" },
    );
    expect(rejected.status).toBe(200);
    expect(row).toMatchObject({ status: "rejected", notes: reservedNote });
    release(new Response(JSON.stringify({ error: "refused" }), { status: 409 }));
    expect((await moving).status).toBe(409);
    expect(restoreCalls).toEqual([]);
    expect(row).toMatchObject({ status: "rejected", notes: reservedNote });
  });

  it("refuses a founder's approve while the move is in flight, and the refused move restores the row", async () => {
    let release!: (response: Response) => void;
    const paused = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    fetchMock.mockResolvedValueOnce(new Response("{}"));
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          queueMoveReports: true,
          ledger: "alpha-ledger",
          ledgerSession: "alpha-session",
        }),
      ),
    );
    fetchMock.mockImplementationOnce(() => {
      reached();
      return paused;
    });
    row!.revision = 7;
    const moving = moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    // A failed assertion must not leave the move in flight for the next test.
    try {
      await waiting;
      const refused = await approveQueueRoute(decide("approve", 7), { id: "746" });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toMatch(/has not heard back/);
      expect(row).toMatchObject({
        status: "rejected",
        notes: expect.stringMatching(movedTo("alpha")),
      });
    } finally {
      release(new Response(JSON.stringify({ error: "refused" }), { status: 409 }));
    }
    expect((await moving).status).toBe(409);
    expect(restoreCalls).toEqual([expect.objectContaining({ status: "pending", landed: true })]);
    expect(row).toMatchObject({ status: "pending", notes: null });
  });

  it("writes nothing when the destination cannot be started", async () => {
    up = false;
    _setLaunchSpawn(() => {
      /* never comes up */
    });
    // #978 readiness now accommodates cold-boot cleanup; advance that wait
    // without spending 150s in real time.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const moving = moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
      await vi.runAllTimersAsync();
      const res = await moving;
      expect(res.status).toBe(503);
      expect(statusCalls).toEqual([]);
      expect(row).toMatchObject({ status: "pending", notes: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a second move of the row while the first awaits its answer", async () => {
    let release!: (response: Response) => void;
    const paused = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    fetchMock.mockResolvedValueOnce(new Response("{}"));
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          queueMoveReports: true,
          ledger: "alpha-ledger",
          ledgerSession: "alpha-session",
        }),
      ),
    );
    fetchMock.mockImplementationOnce(() => {
      reached();
      return paused;
    });
    const first = moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    try {
      await waiting;
      const second = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toMatch(/has not heard back/);
    } finally {
      release(new Response(JSON.stringify({ queueId: 77, reused: false }), { status: 201 }));
    }
    expect((await first).status).toBe(200);
    expect(statusCalls.map((c) => c["status"])).toEqual(["rejected"]);
  });

  it("refuses a row the drain has leased in the last 15 minutes", async () => {
    row!.drain_claimed_at = new Date(Date.now() - 60_000).toISOString();
    const res = await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" });
    expect(res.status).toBe(409);
    expect(statusCalls).toHaveLength(0);
    expect(importBodies).toHaveLength(0);
  });

  it("refuses a sent or in-flight row, the current workspace, an unknown one, and a bad body", async () => {
    row!.status = "sent";
    row!.sent_at = "2026-09-01T00:00:00Z";
    expect((await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" })).status).toBe(409);
    row!.status = "pending";
    row!.sent_at = null;
    expect((await moveQueueRowRoute(req({ workspace: "default" }), { id: "746" })).status).toBe(
      400,
    );
    expect((await moveQueueRowRoute(req({ workspace: "nope" }), { id: "746" })).status).toBe(404);
    expect((await moveQueueRowRoute(req({}), { id: "746" })).status).toBe(400);
    row = null;
    expect((await moveQueueRowRoute(req({ workspace: "alpha" }), { id: "746" })).status).toBe(404);
    expect(importBodies).toHaveLength(0);
    expect(statusCalls).toHaveLength(0);
  });
});
