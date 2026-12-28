import { beforeEach, describe, expect, it, vi } from "vitest";

// Audiences on the list finder: which one a firm lands in, what that costs,
// and who is looked for. Paid steps are mocked.

interface Row {
  taken?: number;
  status: string;
  payload_json: string;
}
const rows = new Map<string, Row>();
const enqueued: Array<{ payload: Record<string, unknown>; dedupeKey: string }> = [];
const cache = new Map<string, string>();
let config: Record<string, unknown> = {};

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    logEvent: () => {},
    loadConfig: () => config,
    getLedger: () => ({
      isQueueDuplicate: (_play: string, key: string) => rows.has(key),
      companyQueueRows: (_plays: string[], key: string) =>
        [...rows]
          .filter(([k]) => k === key || k.startsWith(`${key}@`))
          .map(([, row]) => ({
            status: row.status,
            taken: row.taken ?? 0,
            audience: (JSON.parse(row.payload_json) as { audience?: string }).audience ?? null,
          })),
      enqueueTarget: (row: { payload: Record<string, unknown>; dedupeKey: string }) => {
        enqueued.push(row);
        rows.set(row.dedupeKey, { status: "pending", payload_json: JSON.stringify(row.payload) });
        return enqueued.length;
      },
      inTransaction: <T>(fn: () => T): T => fn(),
      getProductResearchCache: (key: string) => cache.get(key) ?? null,
      setProductResearchCache: (key: string, value: string) => void cache.set(key, value),
    }),
  };
});

/** Titles held at each domain; "error" for a search that fails. */
let staff: Record<string, string[] | "error"> = {};
const searches: Array<{ domain: string; titles: string[]; limit: number }> = [];
vi.mock("../src/_sdk-safe.ts", () => ({
  safeCompanySearch: async () => ({ result: { cost: 0, results: [] } }),
  safePeopleSearch: async (input: {
    companyDomains: string[];
    jobTitles: string[];
    limit: number;
  }) => {
    const domain = input.companyDomains[0]!;
    searches.push({ domain, titles: input.jobTitles, limit: input.limit });
    const held = staff[domain] ?? [];
    if (held === "error") return { result: { status: "error", results: [], cost: 0 } };
    const results = held
      .filter((t) => input.jobTitles.some((w) => t.toLowerCase().includes(w.toLowerCase())))
      .map((title) => ({ full_name: "Ada Byrne", title, linkedin_url: null }));
    return { result: { status: "completed", results, cost: 0.015 } };
  },
}));

const contacts: Array<Record<string, unknown>> = [];
let contactFails = false;
vi.mock("../src/_contact.ts", () => ({
  resolveVerifyEnrichQualify: async (args: Record<string, unknown>) => {
    contacts.push(args);
    if (contactFails) return { ok: false, reason: "not-found", costUsd: 0.01 };
    return {
      ok: true,
      fullName: args["fullName"],
      email: `a@${args["companyDomain"] as string}`,
      title: args["titleHint"],
      linkedinUrl: null,
      phone: null,
      channel: "email",
      costUsd: 0.01,
    };
  },
  icpFields: () => ({ icpVerdict: "pass" }),
}));
vi.mock("../src/_dedupe.ts", () => ({ isDuplicate: () => false }));
vi.mock("../src/_priority-adapters.ts", async () => {
  const core = await import("@oneshot-gtm/core");
  return {
    enqueueScoredTarget: (_l: unknown, row: never) => core.getLedger().enqueueTarget(row),
  };
});

const { runListPageFinder } = await import("../src/list-page.ts");

const without = {
  id: "without",
  name: "Without",
  who: "Owners of firms with no bookkeeper",
  jobTitles: ["Owner"],
  firm: { without: ["Bookkeeper"] },
};
const having = {
  id: "having",
  name: "Having",
  who: "Bookkeepers",
  jobTitles: ["Bookkeeper"],
  firm: { with: ["Bookkeeper"] },
};

const run = (domains: string[], extra: Record<string, unknown> = {}) =>
  runListPageFinder({
    dryRun: false,
    play: "design-partner-loi",
    buyerType: "enterprise",
    jobTitles: ["Manager"],
    sources: [{ signal: "named account", companies: domains.map((d) => ({ name: d, domain: d })) }],
    ...extra,
  });

beforeEach(() => {
  rows.clear();
  cache.clear();
  enqueued.length = searches.length = contacts.length = 0;
  staff = { "with.example": ["Senior Bookkeeper", "Owner"], "none.example": ["Owner"] };
  config = { icpOneLiner: "Anyone", audiences: [without, having] };
});

describe("list-page audiences", () => {
  it("puts each firm in the first audience whose rule it meets, and looks for its people", async () => {
    await run(["with.example", "none.example"]);
    expect(
      enqueued.map((r) => [r.dedupeKey, r.payload["audience"], r.payload["audienceEvidence"]]),
    ).toEqual([
      ["list-page:with.example", "having", "has a Senior Bookkeeper"],
      [
        "list-page:none.example",
        "without",
        "no Bookkeeper found (unconfirmed: the people search misses some)",
      ],
    ]);
    expect(contacts.map((c) => [c["icp"], c["titleHint"]])).toEqual([
      ["Bookkeepers", "Senior Bookkeeper"],
      ["Owners of firms with no bookkeeper", "Owner"],
    ]);
  });

  it("asks once per firm when two audiences read the same titles", async () => {
    await run(["with.example"]);
    const checks = searches.filter((s) => s.limit === 1 && s.titles[0] === "Bookkeeper");
    // One to place the firm; the other is the contact search's own probe.
    expect(checks).toHaveLength(2);
  });

  it("skips a firm that meets no rule, and does not pay to ask again", async () => {
    config = { ...config, audiences: [having] };
    const first = await run(["none.example"]);
    expect(first).toMatchObject({ enqueued: 0, droppedLowSignal: 1 });
    expect(contacts).toHaveLength(0);
    searches.length = 0;
    expect(await run(["none.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    expect(searches).toHaveLength(0);
  });

  it("asks again next run after a failed search", async () => {
    staff["none.example"] = "error";
    expect(await run(["none.example"])).toMatchObject({ enqueued: 0, droppedEnrichment: 1 });
    staff["none.example"] = ["Owner"];
    expect(await run(["none.example"])).toMatchObject({ enqueued: 1 });
  });

  it("stops at the run's cap, the check included", async () => {
    const result = await run(["with.example", "none.example"], { maxCostUsd: 0.015 });
    expect(result.halted).toContain("max-cost cap");
    expect(searches.filter((s) => s.domain === "none.example")).toHaveLength(0);
    // The check itself used the cap up: no contact search follows it.
    expect(searches).toHaveLength(1);
    expect(contacts).toHaveLength(0);
  });

  it("never finds a firm again that is queued or was contacted under another audience", async () => {
    for (const status of ["pending", "approved", "sent", "expired"]) {
      rows.clear();
      rows.set("list-page:with.example@without", {
        status,
        payload_json: JSON.stringify({ audience: "without" }),
      });
      expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    }
    rows.clear();
    rows.set("list-page:with.example", {
      status: "rejected",
      taken: 1,
      payload_json: JSON.stringify({ audience: "without" }),
    });
    expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    rows.clear();
    rows.set("list-page:with.example@since-removed", {
      status: "sent",
      payload_json: JSON.stringify({ audience: "since-removed" }),
    });
    expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    config = { icpOneLiner: "Anyone" };
    expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    expect(searches).toHaveLength(0);
  });

  it("finds a firm again that was only rejected under another audience", async () => {
    rows.set("list-page:with.example", {
      status: "rejected",
      payload_json: JSON.stringify({ audience: "without" }),
    });
    expect(await run(["with.example"])).toMatchObject({ enqueued: 1 });
    expect(enqueued[0]!.dedupeKey).toBe("list-page:with.example@having");
    expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
  });

  it("leaves a firm rejected in the same audience, or before audiences, alone", async () => {
    for (const payload of [{ audience: "having" }, {}]) {
      rows.clear();
      rows.set("list-page:with.example", {
        status: "rejected",
        payload_json: JSON.stringify(payload),
      });
      expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    }
  });

  it("remembers a company's dead end for the audience it was in, not for the next", async () => {
    contactFails = true;
    expect(await run(["with.example"])).toMatchObject({ enqueued: 0 });
    contactFails = false;
    expect(await run(["with.example"])).toMatchObject({ enqueued: 0, droppedDuplicate: 1 });
    // The same titles, another audience.
    config = { ...config, audiences: [{ ...having, id: "renamed" }] };
    expect(await run(["with.example"])).toMatchObject({ enqueued: 1 });
  });

  it("runs as before with no audiences", async () => {
    config = { icpOneLiner: "Anyone" };
    staff["with.example"] = ["Manager"];
    await run(["with.example"]);
    expect(enqueued[0]!.dedupeKey).toBe("list-page:with.example");
    expect(enqueued[0]!.payload).not.toHaveProperty("audience");
    expect(searches.map((s) => s.titles)).toEqual([["Manager"], ["Manager"]]);
    expect(contacts[0]!["icp"]).toBe("Anyone");
  });
});
