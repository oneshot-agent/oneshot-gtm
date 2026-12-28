import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/queue/import. The destination side of a cross-workspace move.
// The row must land pending with the sender's positioning and verdicts
// stripped, and a rejected row this workspace already holds for the same
// play + dedupe key must be re-opened, not refused. Either way the import
// starts re-deriving this workspace's edge and verdicts in the background and
// answers without waiting for it (the move route allows it 10 s).

type Row = {
  id: number;
  play_name: string;
  dedupe_key: string;
  status: string;
  sent_at: string | null;
  send_started_at: string | null;
};

let enqueueResult: number | null = 51;
let existing: Row | null = null;
let companyRows: Array<{ own: number; taken: number; status: string }> = [];
const calls = {
  enqueue: [] as Array<Record<string, unknown>>,
  status: [] as Array<Record<string, unknown>>,
  payload: [] as Array<Record<string, unknown>>,
  cleared: [] as number[],
};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    getLedger: () => ({
      inTransaction: <T>(fn: () => T): T => fn(),
      importedQueueId: () => null,
      recordQueueImport: () => true,
      countQueueImport: () => {},
      legacyImportRefused: () => false,
      hasPendingMove: () => false,
      importedMoves: () => [],
      ledgerIdentity: () => "this-ledger",
      forgetReclaimedImports: () => {},
      enqueueTarget: (input: Record<string, unknown>) => {
        calls.enqueue.push(input);
        return enqueueResult;
      },
      getQueueRowByDedupe: () => existing,
      companyQueueRows: () => companyRows,
      setQueueStatus: (input: Record<string, unknown>) => {
        calls.status.push(input);
      },
      updateQueuePayload: (input: Record<string, unknown>) => {
        calls.payload.push(input);
      },
      clearQueueDraft: (id: number) => {
        calls.cleared.push(id);
      },
      getQueueRow: (id: number) => ({
        id,
        play_name: "luma-events",
        status: "pending",
        payload_json: "{}",
      }),
    }),
  };
});

const rederived: number[] = [];
const offered: Array<{ id: number; opts: unknown; afterRederive: boolean }> = [];
let rederiveGate: Promise<void> = Promise.resolve();
vi.mock("@oneshot-gtm/find", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/find")>("@oneshot-gtm/find");
  return {
    ...actual,
    rederiveQueueRow: async (_ledger: unknown, id: number) => {
      await rederiveGate;
      rederived.push(id);
      return { ok: true, patch: { yourEdgeSource: "none" } };
    },
    ensureQueueRowOffer: async (row: { id: number }, opts: unknown) => {
      offered.push({ id: row.id, opts, afterRederive: rederived.includes(row.id) });
      return row;
    },
  };
});

const { importQueueRowRoute, importRederiveSettled } = await import("../src/api/queue.ts");

const req = (body: unknown) =>
  new Request("http://127.0.0.1:4031/api/queue/import", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const good = {
  playName: "luma-events",
  dedupeKey: "luma:ada@example.com",
  source: "find:luma-events:ai-builders-sf",
  payload: {
    name: "Ada",
    email: "ada@example.com",
    personResearch: { status: "ok" },
    yourEdge: "the sender's edge",
    icpVerdict: "reject",
    fitReason: "fits the other product",
  },
  movedFrom: { workspace: "beta", queueId: 746 },
};

beforeEach(() => {
  enqueueResult = 51;
  existing = null;
  calls.enqueue.length = 0;
  calls.status.length = 0;
  calls.payload.length = 0;
  calls.cleared.length = 0;
  rederived.length = 0;
  offered.length = 0;
  rederiveGate = Promise.resolve();
});

describe("POST /api/queue/import", () => {
  it("starts re-deriving the new row and answers before it finishes", async () => {
    let release!: () => void;
    rederiveGate = new Promise((resolve) => {
      release = resolve;
    });
    const res = await importQueueRowRoute(req(good));
    expect(res.status).toBe(201);
    expect(rederived).toEqual([]);
    release();
    await importRederiveSettled();
    expect(rederived).toEqual([51]);
  });

  it("then reads the company's pages and writes offers, in the background", async () => {
    await importQueueRowRoute(req(good));
    await importRederiveSettled();
    expect(offered).toEqual([{ id: 51, opts: { research: true }, afterRederive: true }]);
  });

  it("re-derives a re-opened row too", async () => {
    enqueueResult = null;
    existing = {
      id: 9,
      play_name: "luma-events",
      dedupe_key: "luma:ada@example.com",
      status: "rejected",
      sent_at: null,
      send_started_at: null,
    };
    await importQueueRowRoute(req(good));
    await importRederiveSettled();
    expect(rederived).toEqual([9]);
  });

  it("does not re-derive a refused import", async () => {
    enqueueResult = null;
    existing = {
      id: 9,
      play_name: "luma-events",
      dedupe_key: "luma:ada@example.com",
      status: "sent",
      sent_at: "2026-09-01T00:00:00Z",
      send_started_at: null,
    };
    await importQueueRowRoute(req(good));
    await importRederiveSettled();
    expect(rederived).toEqual([]);
  });

  it("enqueues a pending row with the portable payload, provenance and a 'moved from' note", async () => {
    const res = await importQueueRowRoute(req(good));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ queueId: 51, reused: false });
    expect(calls.enqueue).toHaveLength(1);
    const input = calls.enqueue[0]!;
    expect(input["playName"]).toBe("luma-events");
    expect(input["dedupeKey"]).toBe("luma:ada@example.com");
    expect(input["source"]).toBe("find:luma-events:ai-builders-sf");
    expect(input["notes"]).toBe("moved from beta");
    const payload = input["payload"] as Record<string, unknown>;
    expect(payload["name"]).toBe("Ada");
    expect(payload["personResearch"]).toEqual({ status: "ok" });
    expect(payload).not.toHaveProperty("yourEdge");
    expect(payload).not.toHaveProperty("icpVerdict");
    expect(payload).not.toHaveProperty("fitReason");
    expect(payload["movedFrom"]).toMatchObject({ workspace: "beta", queueId: 746 });
    expect(typeof (payload["movedFrom"] as { at: string }).at).toBe("string");
  });

  it("re-opens a rejected row it already holds: pending, fresh payload, stale draft cleared", async () => {
    enqueueResult = null;
    existing = {
      id: 9,
      play_name: "luma-events",
      dedupe_key: "luma:ada@example.com",
      status: "rejected",
      sent_at: null,
      send_started_at: null,
    };
    const res = await importQueueRowRoute(req(good));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queueId: 9, reused: true });
    expect(calls.status).toEqual([{ id: 9, status: "pending", notes: "moved from beta" }]);
    const written = calls.payload[0]!;
    expect(written["id"]).toBe(9);
    expect((written["payload"] as Record<string, unknown>)["movedFrom"]).toBeDefined();
    // Dropped in the payload write itself, never as a write of its own.
    expect(written["clearDraft"]).toBe(true);
    expect(calls.cleared).toEqual([]);
  });

  it("refuses when this workspace already sent to the person on that play", async () => {
    enqueueResult = null;
    existing = {
      id: 9,
      play_name: "luma-events",
      dedupe_key: "luma:ada@example.com",
      status: "sent",
      sent_at: "2026-09-01T00:00:00Z",
      send_started_at: null,
    };
    const res = await importQueueRowRoute(req(good));
    expect(res.status).toBe(409);
    expect(calls.status).toHaveLength(0);
    expect(calls.payload).toHaveLength(0);
  });

  it("refuses a row meant for another workspace before writing it, and takes its own", async () => {
    vi.stubEnv("ONESHOT_GTM_WORKSPACE", "alpha");
    try {
      const res = await importQueueRowRoute(req({ ...good, toWorkspace: "gamma" }));
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('workspace "alpha"');
      expect(calls.enqueue).toEqual([]);
      expect(calls.status).toEqual([]);

      expect((await importQueueRowRoute(req({ ...good, toWorkspace: "alpha" }))).status).toBe(201);
      // A sender from a build that names no destination is not checked.
      expect((await importQueueRowRoute(req(good))).status).toBe(201);
      expect(calls.enqueue).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a company worked here for another audience, and takes one only rejected there", async () => {
    try {
      companyRows = [
        { own: 1, taken: 0, status: "rejected" },
        { own: 0, taken: 1, status: "rejected" },
      ];
      const refused = await importQueueRowRoute(req(good));
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toContain("another audience");
      expect(calls.enqueue).toHaveLength(0);
      companyRows[1]!.taken = 0;
      expect((await importQueueRowRoute(req(good))).status).toBe(201);
    } finally {
      companyRows = [];
    }
  });

  it("rejects malformed bodies and unknown plays", async () => {
    expect((await importQueueRowRoute(req("not json"))).status).toBe(400);
    expect((await importQueueRowRoute(req({ ...good, dedupeKey: "" }))).status).toBe(400);
    expect((await importQueueRowRoute(req({ ...good, movedFrom: {} }))).status).toBe(400);
    expect((await importQueueRowRoute(req({ ...good, playName: "no-such-play" }))).status).toBe(
      400,
    );
    expect(calls.enqueue).toHaveLength(0);
  });
});
