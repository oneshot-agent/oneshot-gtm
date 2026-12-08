import { describe, expect, it, vi } from "vitest";
import { personResearchRows } from "../../web/src/lib/queueCase.ts";

// GET /api/queue carries `approvedByPlay`: whole-queue approved counts per
// play: alongside the filtered `rows`. /queue's drain button reads it, so the
// contract that matters is: the counts must NOT be narrowed by the request's
// status/play filters (the button has to work from the default `pending` view).

const listQueueCalls: Array<Record<string, unknown>> = [];
/** Ids handed to `getQueueRowsByIds`, one array per read. */
const rowReads: number[][] = [];
let nextRows: unknown[] = [];
let triggerConfig = JSON.stringify({ yourEdge: "current trigger edge" });
let configOrder: "ranked" | "newest" = "newest";
/** Rows a move holds that has not heard back from its destination. */
const heldIds = new Set<number>();

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    loadConfig: () => ({ ...actual.loadConfig(), queueReviewOrder: configOrder }),
    getLedger: () => ({
      findProspectByEmail: () => null,
      getTrigger: () => ({ config_json: triggerConfig }),
      listQueue: (args: Record<string, unknown>) => {
        listQueueCalls.push(args);
        const columns = args["columns"] as string[] | undefined;
        if (!columns) return nextRows;
        // The store honours the projection: a window row carries only those keys.
        return (nextRows as Array<Record<string, unknown>>).map((r) =>
          Object.fromEntries(columns.map((c) => [c, c === "event_city" ? null : r[c]])),
        );
      },
      getQueueRowsByIds: (ids: number[]) => {
        rowReads.push([...ids]);
        return new Map(
          (nextRows as Array<{ id: number }>)
            .filter((r) => ids.includes(r.id))
            .map((r) => [r.id, r]),
        );
      },
      countQueue: () => nextRows.length,
      queueCountsByPlay: () => ({ "luma-events": 2 }),
      queueCounts: () => ({ pending: 0, approved: 220, rejected: 0, sent: 0, expired: 0 }),
      approvedCountsByPlay: () => ({ "luma-events": 145, "repo-interest": 35 }),
      queueIdsWithPendingMoves: (ids: number[]) => new Set(ids.filter((id) => heldIds.has(id))),
      countPendingOfferSkips: () => 0,
      queueRevision: () => 7,
    }),
  };
});

const { listQueueRoute } = await import("../src/api/queue.ts");

async function body(url: string): Promise<Record<string, unknown>> {
  const res = listQueueRoute(new Request(url));
  return (await res.json()) as Record<string, unknown>;
}

describe("listQueueRoute", () => {
  it("returns per-play approved counts", async () => {
    const out = await body("http://x/api/queue");
    expect(out["approvedByPlay"]).toEqual({ "luma-events": 145, "repo-interest": 35 });
  });

  it("marks only a row an unreported move holds, so the page offers to check it", async () => {
    const saved = nextRows;
    nextRows = [
      { ...queueRow(null), id: 501 },
      { ...queueRow(null), id: 502 },
    ];
    heldIds.add(501);
    try {
      const rows = (await body("http://x/api/queue"))["rows"] as Array<{
        id: number;
        moveUnreported?: boolean;
      }>;
      expect(rows.find((r) => r.id === 501)?.moveUnreported).toBe(true);
      expect(rows.find((r) => r.id === 502)?.moveUnreported).toBeUndefined();
    } finally {
      heldIds.clear();
      nextRows = saved;
    }
  });

  it("passes an explicit ?ids= pick through to the row query", async () => {
    listQueueCalls.length = 0;
    await body("http://x/api/queue?ids=7,9,11&play=luma-events&status=approved");
    expect(listQueueCalls[0]).toMatchObject({
      ids: [7, 9, 11],
      playName: "luma-events",
      status: "approved",
    });
  });

  it("drops junk ids and raises the limit to cover the pick", async () => {
    listQueueCalls.length = 0;
    await body("http://x/api/queue?ids=7,abc,,-3,0,9&limit=1");
    // Only the two usable ids survive; limit can't be lower than the pick or
    // the tail of a big selection would silently vanish.
    expect(listQueueCalls[0]).toMatchObject({ ids: [7, 9], limit: 2 });
  });

  it("keeps a present-but-empty ?ids= as an explicit empty pick", async () => {
    // Regression: `?ids=` used to read as absent, so the route dropped the
    // filter and returned the ordinary batch. A mangled drain-selected URL
    // would hydrate rows the founder never picked.
    for (const url of ["http://x/api/queue?ids=", "http://x/api/queue?ids=abc"]) {
      listQueueCalls.length = 0;
      await body(url);
      expect(listQueueCalls[0], url).toHaveProperty("ids", []);
    }
  });

  it("still lists normally when ?ids= is absent entirely", async () => {
    listQueueCalls.length = 0;
    await body("http://x/api/queue?status=approved");
    expect(listQueueCalls[0]).not.toHaveProperty("ids");
  });

  it("keeps those counts whole-queue even when rows are filtered", async () => {
    listQueueCalls.length = 0;
    const out = await body("http://x/api/queue?status=pending&play=show-hn");
    // The filters reach the row query…
    expect(listQueueCalls[0]).toMatchObject({ status: "pending", playName: "show-hn" });
    expect(out["rows"]).toEqual([]);
    // …but not the counts, which is the whole point.
    expect(out["approvedByPlay"]).toEqual({ "luma-events": 145, "repo-interest": 35 });
  });
});

// Shadow-mode priority (issue #410): the view must carry a shape-checked
// `priority` or null: malformed stored JSON must never 500 the listing.

const VALID_PRIORITY = {
  version: "heuristic-v1",
  total: 72,
  components: {
    personFit: 90,
    accountFit: 55,
    intentStrength: 80,
    timingFreshness: 60,
    signalConfidence: 65,
    contactability: 85,
  },
  reasons: ["title: CTO"],
  finder: "post-funding",
  scoredAt: "2026-09-01T12:00:00.000Z",
};

function queueRow(priorityJson: string | null): Record<string, unknown> {
  return {
    id: 1,
    play_name: "post-funding",
    payload_json: JSON.stringify({ name: "Ada" }),
    dedupe_key: "k",
    source: "find:post-funding",
    status: "pending",
    found_at: "2026-09-01 10:00:00",
    reviewed_at: null,
    sent_at: null,
    notes: null,
    prospect_id: null,
    last_draft_json: null,
    last_drafted_at: null,
    send_started_at: null,
    priority_json: priorityJson,
  };
}

describe("listQueueRoute — priority projection", () => {
  async function priorityOf(priorityJson: string | null): Promise<unknown> {
    nextRows = [queueRow(priorityJson)];
    try {
      const out = await body("http://x/api/queue");
      return (out["rows"] as Array<Record<string, unknown>>)[0]!["priority"];
    } finally {
      nextRows = [];
    }
  }

  it("passes a valid artifact through intact", async () => {
    expect(await priorityOf(JSON.stringify(VALID_PRIORITY))).toEqual(VALID_PRIORITY);
  });

  it("reads an absent artifact as null", async () => {
    expect(await priorityOf(null)).toBeNull();
  });

  it("nulls out malformed or foreign artifacts instead of failing the listing", async () => {
    expect(await priorityOf("{not json")).toBeNull();
    expect(await priorityOf(JSON.stringify({ ...VALID_PRIORITY, version: "v2" }))).toBeNull();
    expect(await priorityOf(JSON.stringify({ ...VALID_PRIORITY, total: "72" }))).toBeNull();
    expect(
      await priorityOf(JSON.stringify({ ...VALID_PRIORITY, components: { personFit: 90 } })),
    ).toBeNull();
    expect(await priorityOf(JSON.stringify({ ...VALID_PRIORITY, reasons: "nope" }))).toBeNull();
  });

  it("rejects out-of-range and fractional scores as corruption", async () => {
    expect(await priorityOf(JSON.stringify({ ...VALID_PRIORITY, total: -1 }))).toBeNull();
    expect(await priorityOf(JSON.stringify({ ...VALID_PRIORITY, total: 72.5 }))).toBeNull();
    expect(
      await priorityOf(
        JSON.stringify({
          ...VALID_PRIORITY,
          components: { ...VALID_PRIORITY.components, personFit: 999 },
        }),
      ),
    ).toBeNull();
  });

  it("drops non-string entries from reasons", async () => {
    const got = (await priorityOf(
      JSON.stringify({ ...VALID_PRIORITY, reasons: ["ok", 42, null] }),
    )) as { reasons: string[] };
    expect(got.reasons).toEqual(["ok"]);
  });
});

// Ranked review order (Phase 2 PR-3): ranked applies ONLY to the pending
// review view, is config-defaulted, param-overridable, and echoed back.

function pendingRow(id: number, play: string, total: number | null): Record<string, unknown> {
  return {
    ...queueRow(
      total === null
        ? null
        : JSON.stringify({
            ...VALID_PRIORITY,
            total,
            components: { ...VALID_PRIORITY.components },
          }),
    ),
    id,
    play_name: play,
    dedupe_key: `k${id}`,
    found_at: `2026-09-01 10:00:${String(id).padStart(2, "0")}`,
  };
}

describe("listQueueRoute — ranked review order", () => {
  async function idsOf(url: string): Promise<{ ids: number[]; order: unknown }> {
    const out = await body(url);
    return {
      ids: (out["rows"] as Array<{ id: number }>).map((r) => r.id),
      order: out["order"],
    };
  }

  it("?order=ranked interleaves finders on the pending view and echoes the mode", async () => {
    listQueueCalls.length = 0;
    rowReads.length = 0;
    nextRows = [pendingRow(1, "aaa", 90), pendingRow(2, "aaa", 80), pendingRow(3, "zzz", 85)];
    try {
      const { ids, order } = await idsOf("http://x/api/queue?status=pending&order=ranked");
      expect(order).toBe("ranked");
      // zzz interleaves at slot 2 despite the lower (incomparable) total;
      // aaa's 80 is the bottom decile here and rotates to the exploration tail.
      expect(ids).toEqual([1, 3, 2]);
      // Ranked mode reads the wider window, not the page limit, and only the
      // ranking columns of it (#929); the page's rows are then read in full.
      expect(listQueueCalls[0]).toMatchObject({
        status: "pending",
        limit: 1000,
        columns: ["id", "play_name", "dedupe_key", "found_at", "priority_json", "event_city"],
      });
      expect(rowReads).toEqual([[1, 3, 2]]);
    } finally {
      nextRows = [];
    }
  });

  it("reads in full only the rows that make the page, in rank order (#929)", async () => {
    rowReads.length = 0;
    nextRows = [pendingRow(1, "aaa", 90), pendingRow(2, "aaa", 80), pendingRow(3, "zzz", 85)];
    try {
      const out = await body("http://x/api/queue?status=pending&order=ranked&limit=2");
      const rows = out["rows"] as Array<Record<string, unknown>>;
      expect(rows.map((r) => r["id"])).toEqual([1, 3]);
      expect(rowReads).toEqual([[1, 3]]);
      // The wire rows come from the full read, not the projected window.
      expect(rows[0]).toMatchObject({ payload: { name: "Ada" }, dedupeKey: "k1" });
    } finally {
      nextRows = [];
    }
  });

  it("the configured default applies when no param is given", async () => {
    configOrder = "ranked";
    nextRows = [pendingRow(1, "aaa", 10), pendingRow(2, "zzz", 90)];
    try {
      const ranked = await idsOf("http://x/api/queue?status=pending");
      expect(ranked.order).toBe("ranked");
      const overridden = await idsOf("http://x/api/queue?status=pending&order=newest");
      expect(overridden.order).toBe("newest");
      expect(overridden.ids).toEqual([1, 2]);
    } finally {
      configOrder = "newest";
      nextRows = [];
    }
  });

  it("never ranks other statuses or explicit id picks", async () => {
    nextRows = [pendingRow(1, "aaa", 10), pendingRow(2, "zzz", 90)];
    try {
      const approved = await idsOf("http://x/api/queue?status=approved&order=ranked");
      expect(approved.order).toBe("newest");
      expect(approved.ids).toEqual([1, 2]);
      const picked = await idsOf("http://x/api/queue?status=pending&order=ranked&ids=1,2");
      expect(picked.order).toBe("newest");
      expect(picked.ids).toEqual([1, 2]);
    } finally {
      nextRows = [];
    }
  });
});

describe("run-form queue hydration", () => {
  it("uses current trigger edges only when requested and preserves queue history", async () => {
    const row = queueRow(null);
    row.source = "find:github-stars:org/repo";
    row.payload_json = JSON.stringify({
      name: "Ada",
      email: "ada@example.com",
      yourEdge: "old edge",
    });
    nextRows = [row];
    try {
      const plain = await body("http://x/api/queue");
      const resolved = await body("http://x/api/queue?forRun=1");
      // The plain list carries the keys the page renders (#929); `yourEdge`
      // is the run form's alone, which `forRun=1` resolves afresh below.
      expect((plain.rows as Array<{ payload: unknown }>)[0]?.payload).toEqual({
        name: "Ada",
        email: "ada@example.com",
      });
      expect((resolved.rows as Array<{ payload: unknown }>)[0]?.payload).toMatchObject({
        email: "ada@example.com",
        yourEdge: "current trigger edge",
      });
      expect(JSON.parse(row.payload_json as string).yourEdge).toBe("old edge");
    } finally {
      nextRows = [];
    }
  });
  it("reports invalid trigger configuration rather than returning stale run targets", async () => {
    nextRows = [queueRow(null)];
    triggerConfig = "{";
    try {
      expect(listQueueRoute(new Request("http://x/api/queue?forRun=1")).status).toBe(400);
    } finally {
      nextRows = [];
      triggerConfig = JSON.stringify({ yourEdge: "current trigger edge" });
    }
  });
});

describe("listQueueRoute — timestamps", () => {
  it("sends found_at as ISO so the browser doesn't parse it as local time", async () => {
    nextRows = [queueRow(null)];
    try {
      const out = await body("http://x/api/queue");
      expect((out["rows"] as Array<Record<string, unknown>>)[0]!["foundAt"]).toBe(
        "2026-09-01T10:00:00Z",
      );
    } finally {
      nextRows = [];
    }
  });
});

describe("listQueueRoute — channel", () => {
  it("tells the page each row's channel and who sends it", async () => {
    nextRows = [
      { ...queueRow(null), id: 1, channel: "email" },
      { ...queueRow(null), id: 2, play_name: "x-amplify-dm", channel: "x" },
      { ...queueRow(null), id: 3 },
    ];
    try {
      const rows = (await body("http://x/api/queue"))["rows"] as Array<Record<string, unknown>>;
      const byId = Object.fromEntries(rows.map((r) => [r["id"], [r["channel"], r["sender"]]]));
      expect(byId).toEqual({ 1: ["email", "api"], 2: ["x", "manual"], 3: ["email", "api"] });
    } finally {
      nextRows = [];
    }
  });
});

describe("list payload trim (#929)", () => {
  it("carries only the keys the list renders; the run form's read keeps the whole target", async () => {
    const row = queueRow(null);
    row.payload_json = JSON.stringify({
      name: "Ada",
      email: "ada@example.com",
      eventTitle: "Demo night",
      personResearch: { status: "complete", facts: ["x"] },
      offerCandidates: [{ goal: "g" }],
      dossier: "a long dossier the list never shows",
      rawEvent: { html: "<p>…</p>" },
      yourEdge: "old edge",
    });
    nextRows = [row];
    try {
      const plain = await body("http://x/api/queue");
      expect((plain.rows as Array<{ payload: unknown }>)[0]?.payload).toEqual({
        name: "Ada",
        email: "ada@example.com",
        eventTitle: "Demo night",
        personResearch: { status: "complete", facts: ["x"] },
        offerCandidates: [{ goal: "g" }],
      });
      const resolved = await body("http://x/api/queue?forRun=1");
      expect((resolved.rows as Array<{ payload: unknown }>)[0]?.payload).toMatchObject({
        dossier: "a long dossier the list never shows",
        rawEvent: { html: "<p>…</p>" },
      });
    } finally {
      nextRows = [];
    }
  });

  it("keeps every person-research field the open row's Profile history reads (formerRoles was dropped once)", async () => {
    // What a researched row carries after `_person-research.ts` stamps it:
    // the trimmed list payload must still yield every history row the page
    // renders through `personResearchRows`, not only the ones a fixture had.
    const row = queueRow(null);
    row.payload_json = JSON.stringify({
      name: "Ada",
      email: "ada@example.com",
      personResearch: {
        version: 1,
        status: "complete",
        researchedAt: "2026-09-11T20:00:00.000Z",
        organizations: [],
      },
      currentRole: "Founder at BrightLoom since Mar 2026",
      companyFacts: "BrightLoom · Software · 1-10 employees",
      titleAtFinder: "Curious Explorer",
      companyAtFinder: "D'oro Group",
      formerRoles: "Head of Product at D'ORO Group (Nov 2024–Oct 2025)",
      dossier: "not shown by the list",
    });
    nextRows = [row];
    try {
      const listed = await body("http://x/api/queue");
      const payload = (listed.rows as Array<{ payload: unknown }>)[0]?.payload;
      expect(payload).not.toHaveProperty("dossier");
      expect(personResearchRows(payload)).toEqual([
        { key: "now", value: "Founder at BrightLoom since Mar 2026" },
        { key: "company", value: "BrightLoom · Software · 1-10 employees" },
        { key: "listed as", value: "Curious Explorer · D'oro Group" },
        { key: "formerly", value: "Head of Product at D'ORO Group (Nov 2024–Oct 2025)" },
      ]);
    } finally {
      nextRows = [];
    }
  });

  it("derives the row's views from the whole payload before trimming, and leaves a non-object payload alone", async () => {
    const skipped = queueRow(null);
    skipped.payload_json = JSON.stringify({
      name: "Ada",
      email: "ada@example.com",
      // The writer's stored skip: the page reads the derived `offerSkip` view, never the key.
      offerSkip: {
        why: "nothing to offer a hobby project",
        version: "v1",
        inputHash: "in",
        productHash: "prod",
        skippedAt: "2026-09-02T09:00:00.000Z",
      },
    });
    const broken = queueRow(null);
    broken.id = 2;
    broken.dedupe_key = "k2";
    broken.payload_json = "not json";
    nextRows = [skipped, broken];
    try {
      const rows = (await body("http://x/api/queue")).rows as Array<Record<string, unknown>>;
      expect(rows[0]?.["offerSkip"]).toEqual({
        why: "nothing to offer a hobby project",
        at: "2026-09-02T09:00:00.000Z",
      });
      expect(rows[0]?.["payload"]).toEqual({ name: "Ada", email: "ada@example.com" });
      expect(rows[1]?.["payload"]).toBe("not json");
    } finally {
      nextRows = [];
    }
  });
});
