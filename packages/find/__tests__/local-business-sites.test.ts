import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The `local` engine's two opt-in options: `locationsPerRun` (one search per
// location, a cursor walking the list across runs) and `minSites` (only
// domains seen at several addresses, one candidate per domain). Same module
// boundaries mocked as local-business.test.ts: the SDK-safe wrappers, the
// ICP/person filter, enrich, dedupe and the ledger.

interface EnqueuedRow {
  playName: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  source: string;
  initialStatus?: string;
}
interface StubLocal {
  id?: string;
  name?: string;
  domain?: string | null;
  website?: string | null;
  phone?: string | null;
  category?: string | null;
  address?: string | null;
}
interface StubPerson {
  full_name?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
  best_work_email?: string;
  linkedin_url?: string;
}

const postProduct = vi.fn(),
  postPerson = vi.fn(),
  postAddress = vi.fn(),
  postOffer = vi.fn();
vi.mock("../src/_product-research.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/_product-research.ts")>(
    "../src/_product-research.ts",
  )),
  researchNewQueueRows: (...args: unknown[]) => postProduct(...args),
}));
vi.mock("../src/_person-research.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/_person-research.ts")>(
    "../src/_person-research.ts",
  )),
  researchNewQueueRowPeople: (...args: unknown[]) => postPerson(...args),
}));
vi.mock("../src/queue-offer.ts", async () => ({
  ...(await vi.importActual<typeof import("../src/queue-offer.ts")>("../src/queue-offer.ts")),
  offerNewQueueRows: (...args: unknown[]) => postOffer(...args),
}));
vi.mock("@oneshot-gtm/plays", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/plays")>("@oneshot-gtm/plays")),
  collectQueueBusinessAddress: (...args: unknown[]) => postAddress(...args),
}));

const enqueued: EnqueuedRow[] = [];
const researchCache = new Map<string, string>();
const knownKeys = new Set<string>();
const localSearchCalls: Array<Record<string, unknown>> = [];
const peopleSearchCalls: Array<Record<string, unknown>> = [];
const findEmailCalls: Array<{ companyDomain?: string | null; fullName?: string }> = [];
const verifyEmailCalls: string[] = [];
/** Places returned for a search, by its one location (or all of them joined). */
let placesFor: (location: string) => StubLocal[] = () => [];
/** Locations whose search fails on the platform. */
let failingLocations = new Set<string>();
let peopleFor: (input: Record<string, unknown>) => StubPerson[] = () => [];
let peopleCost = 0;
let peopleTruncated = false;
let peopleIgnoreOffset = false;
/** Answer as the live API does: no `truncated`, and `total_found` counts only the page. */
let peopleLiveShape = false;
/** A `total_found` larger than the index the fake pages from, when set. */
let peopleTotalFound: number | null = null;
let icpMatch: boolean | null = true;
let personVerdict = "pass";
let findEmailMissing = false;
let afterPeople = () => {};
let afterLocal = () => {};
let afterFind = () => {};
let beforeProgressCommit = () => {};
let peopleThrows: (input: Record<string, unknown>) => Error | null = () => null;
let peopleFails = false;
let peopleHeld = false;
/** A breaker-watched agent each people search goes through first, as the real wrapper's SDK. */
let peopleAgent: { personFind: (input: Record<string, unknown>) => Promise<unknown> } | null = null;
/** Domains whose people search is refused locally: an unresolved payment hold. */
const heldDomains = new Set<string>();
let findEmailCost = 0;
let verifyThrows: Error | null = null;
let localThrows: (location: string) => Error | null = () => null;
const heldEmails = new Set<string>();
/** findEmail fails on the platform (a contact-resolution outage). */
let findEmailFails = false;
/** What findEmail throws for a domain, as the payment guard does on an unresolved call. */
let findEmailThrows: (domain: string) => Error | null = () => null;
const SEARCH_COST = 0.02;
/** Website pages by URL, for the team-page fallback; a URL not listed reads as empty. */
let sitePages: Record<string, string> = {};
const webReadCalls: string[] = [];
let webReadCost = 0;
/** Who the person gate was asked about. */
const gateInputs: Array<Record<string, unknown>> = [];
/** What a website read throws, as the payment guard does on an unresolved call. */
let webReadThrows: (url: string) => Error | null = () => null;

vi.mock("../src/_sdk-safe.ts", () => ({
  safeLocalSearch: async (input: { location: string[] }) => {
    localSearchCalls.push(input as unknown as Record<string, unknown>);
    const key = input.location.join(" | ");
    const thrown = localThrows(key);
    if (thrown) throw thrown;
    if (failingLocations.has(key)) {
      return {
        result: { status: "error", results: [], total_found: 0, truncated: false, cost: 0 },
        receiptId: 0,
      };
    }
    const results = placesFor(key);
    afterLocal();
    return {
      result: {
        status: "ok",
        results,
        total_found: results.length,
        truncated: false,
        cost: SEARCH_COST,
      },
      receiptId: 9,
    };
  },
  safePeopleSearch: async (input: Record<string, unknown>) => {
    peopleSearchCalls.push(input);
    const thrown = peopleThrows(input);
    if (thrown) throw thrown;
    if (peopleAgent) {
      try {
        await peopleAgent.personFind(input);
      } catch {
        return { result: { status: "error", results: [], cost: 0 }, receiptId: 0 };
      }
    }
    const heldDomain = heldDomains.has(
      (input["companyDomains"] as string[] | undefined)?.[0] ?? "",
    );
    if (peopleFails || peopleHeld || heldDomain) {
      return markHeld(peopleHeld || heldDomain, {
        result: { status: "error", results: [], cost: 0 },
        receiptId: 0,
      });
    }
    // The index answers a page: `limit` rows from `offset`.
    const offset = peopleIgnoreOffset ? 0 : ((input["offset"] as number | undefined) ?? 0);
    const results = peopleFor(input).slice(offset, offset + (input["limit"] as number));
    afterPeople();
    if (peopleLiveShape)
      return {
        result: { status: "ok", results, total_found: results.length, cost: peopleCost },
        receiptId: 1,
      };
    return {
      result: {
        status: "ok",
        results,
        total_found: peopleTotalFound ?? peopleFor(input).length,
        truncated: peopleTruncated,
        cost: peopleCost,
      },
      receiptId: 1,
    };
  },
  safeCompanySearch: async () => ({
    result: { status: "ok", results: [], total_found: 0, cost: 0 },
    receiptId: 1,
  }),
  safeFindEmail: async (input: { companyDomain?: string | null; fullName?: string }) => {
    findEmailCalls.push(input);
    const thrown = findEmailThrows(input.companyDomain ?? "");
    if (thrown) throw thrown;
    afterFind();
    if (findEmailFails) {
      return { result: { status: "error", found: false, cost: 0 }, receiptId: 0 };
    }
    return {
      result: {
        found: !findEmailMissing,
        email: findEmailMissing ? null : `found@${input.companyDomain}`,
        cost: findEmailCost,
      },
      receiptId: 2,
    };
  },
  safeVerifyEmail: async (input: { email: string }) => {
    verifyEmailCalls.push(input.email);
    if (verifyThrows) throw verifyThrows;
    if (heldEmails.has(input.email))
      return markHeld(true, { result: { deliverable: false, cost: 0 }, receiptId: 0 });
    return { result: { deliverable: true, cost: 0 }, receiptId: 3 };
  },
}));

vi.mock("../src/_filter.ts", () => ({
  resolveIcp: () => "icp",
  icpFilter: async () => ({ match: icpMatch, reason: "fits" }),
  hasRoleText: (p: { roleText?: string | null }) => (p.roleText ?? "").trim().length > 0,
  qualifyPerson: async (input: { person: Record<string, unknown> }) => {
    gateInputs.push(input.person);
    return { verdict: personVerdict, reason: "stub" };
  },
}));

vi.mock("../src/_enrich.ts", () => ({
  enrichVerifiedContact: async () => ({
    phone: null,
    linkedinUrl: null,
    title: null,
    summary: null,
    costUsd: 0,
    receiptId: 4,
  }),
}));

vi.mock("../src/_dedupe.ts", () => ({ isDuplicate: () => false }));

vi.mock("@oneshot-gtm/core", async () => {
  const actual = await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core");
  return {
    ...actual,
    logEvent: () => {},
    webRead: async ({ url }: { url: string }) => {
      webReadCalls.push(url);
      const thrown = webReadThrows(url);
      if (thrown) throw thrown;
      return { result: { url, markdown: sitePages[url] ?? "", cost: webReadCost }, receiptId: 7 };
    },
    getLedger: () => ({
      latestQueueId: () => enqueued.length,
      listPendingQueueAfterId: () => enqueued.map((row, i) => ({ ...row, id: i + 1 })),
      isQueueDuplicate: (_play: string, dedupeKey: string) => knownKeys.has(dedupeKey),
      getProductResearchCache: (key: string) => researchCache.get(key) ?? null,
      setProductResearchCache: (key: string, value: string) => {
        researchCache.set(key, value);
      },
      setProductResearchCacheBatch: (
        entries: ReadonlyArray<readonly [string, string]>,
        isActive: () => boolean,
      ) => {
        beforeProgressCommit();
        if (!isActive()) return false;
        for (const [key, value] of entries) researchCache.set(key, value);
        return true;
      },
      isLinkedInProfileKnown: () => false,
      enqueueTarget: (row: EnqueuedRow) => {
        enqueued.push(row);
        return enqueued.length;
      },
    }),
  };
});

// Team-page extraction: one person per "Name — Title" line of the page.
vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: async (args: { messages: Array<{ content: string }> }) => {
    const { markdown } = JSON.parse(args.messages[1]!.content) as { markdown: string };
    const people = [...markdown.matchAll(/^(.+?) — (.+)$/gm)].map((m) => ({
      name: m[1],
      title: m[2],
    }));
    return { content: JSON.stringify({ people }), provider: "t", model: "t" };
  },
}));

const { PaymentHeldError, watchAgent, _resetPlatformHealth } = await import("@oneshot-gtm/core");
const { markHeld } = await import("../src/_held.ts");
const { _resetBreaker } = await import("../src/_breaker.ts");
const {
  runLocalBusinessFinder,
  localSearchProgressKey,
  localSearchRetryKey,
  parseLocalCursor,
  parseLocalRetries,
  parseRememberedSites,
  rotationSlice,
  siteDomain,
  siteKey,
  sitesEvidence,
} = await import("../src/local-business.ts");

const INDUSTRIES = ["hvac contractor"];
const METROS = ["Phoenix, AZ", "Tucson, AZ", "Denver, CO", "Dallas, TX", "Austin, TX"];

function biz(over: StubLocal): StubLocal {
  return {
    id: `id_${over.domain}_${over.address}`,
    name: "Desert Air",
    domain: "desertair.example",
    website: null,
    phone: null,
    category: "hvac contractor",
    address: "1 Main St",
    ...over,
  };
}

/** `n` named people at the domain, none of whom runs the business. */
const staff = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ full_name: `Staff ${i}`, title: "Technician" }));
/** A people search of the whole domain, not one scoped to titles. */
const domainOnly = (input: Record<string, unknown>) => !input["jobTitles"];

const searchedLocations = () =>
  localSearchCalls.map((c) => (c["location"] as string[]).join(" | "));
const cursor = () =>
  JSON.parse(researchCache.get(localSearchProgressKey(INDUSTRIES, METROS)) ?? "null") as {
    next: number;
  } | null;
/** The saved retry list: each candidate's domain and the later runs that retried it. */
const retryList = () =>
  parseLocalRetries(researchCache.get(localSearchRetryKey(INDUSTRIES, METROS)) ?? null).map(
    (r) => [r.candidate.domain, r.attempts] as const,
  );

beforeEach(() => {
  enqueued.length = 0;
  researchCache.clear();
  knownKeys.clear();
  localSearchCalls.length = 0;
  peopleSearchCalls.length = 0;
  findEmailCalls.length = 0;
  verifyEmailCalls.length = 0;
  placesFor = () => [];
  failingLocations = new Set();
  peopleFor = () => [];
  peopleCost = 0;
  peopleTruncated = false;
  peopleIgnoreOffset = false;
  peopleLiveShape = false;
  peopleTotalFound = null;
  icpMatch = true;
  personVerdict = "pass";
  findEmailMissing = false;
  afterPeople = () => {};
  afterLocal = () => {};
  afterFind = () => {};
  beforeProgressCommit = () => {};
  peopleThrows = () => null;
  peopleFails = false;
  peopleHeld = false;
  peopleAgent = null;
  _resetPlatformHealth();
  heldDomains.clear();
  findEmailCost = 0;
  verifyThrows = null;
  localThrows = () => null;
  heldEmails.clear();
  findEmailFails = false;
  findEmailThrows = () => null;
  sitePages = {};
  webReadCalls.length = 0;
  webReadCost = 0;
  gateInputs.length = 0;
  webReadThrows = () => null;
  _resetBreaker();
});
afterEach(() => {
  vi.clearAllMocks();
  _resetBreaker();
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe("local engine helpers", () => {
  it("tells a title that runs a business from one that only works there", async () => {
    const { isOperatingTitle } = await import("../src/_titles.ts");
    for (const t of [
      "Owner",
      "Co-Owner",
      "Office Manager",
      "COO",
      "Director of Operations",
      "SVP, Sales",
      "EVP, Finance",
      "AVP, Operations",
    ]) {
      expect(isOperatingTitle(t)).toBe(true);
    }
    for (const t of ["Hygienist", "Assistant", "Receptionist", "Technician", "", null]) {
      expect(isOperatingTitle(t)).toBe(false);
    }
  });

  it("slices the rotation from the cursor and wraps without repeating a location", () => {
    expect(rotationSlice(["a", "b", "c"], 2, 2)).toEqual(["c", "a"]);
    expect(rotationSlice(["a", "b", "c"], 0, 5)).toEqual(["a", "b", "c"]);
  });

  it("reads a saved cursor modulo the list, and anything unreadable as the start", () => {
    expect(parseLocalCursor(JSON.stringify({ next: 4 }), 5)).toBe(4);
    expect(parseLocalCursor(JSON.stringify({ next: 7 }), 5)).toBe(2);
    expect(parseLocalCursor("not json", 5)).toBe(0);
    expect(parseLocalCursor(JSON.stringify({ next: -1 }), 5)).toBe(0);
    expect(parseLocalCursor(null, 5)).toBe(0);
  });

  it("keys the cursor on the category and the location list", () => {
    const key = localSearchProgressKey(INDUSTRIES, METROS);
    expect(key).toMatch(/^local-search-progress:[0-9a-f]{16}$/);
    expect(localSearchProgressKey(INDUSTRIES, [...METROS, "Boise, ID"])).not.toBe(key);
    expect(localSearchProgressKey(["plumber"], METROS)).not.toBe(key);
  });

  it("folds domain case and www., and address case, spacing and punctuation", () => {
    expect(siteDomain(" WWW.DesertAir.Example ")).toBe("desertair.example");
    expect(siteDomain("desertair.example.")).toBe("desertair.example");
    expect(siteKey({ address: "1 Main St., Phoenix", id: "x" })).toBe(
      siteKey({ address: "1 main st phoenix", id: "y" }),
    );
    expect(siteKey({ address: null, id: "abc" })).toBe("id:abc");
    expect(siteKey({ address: null, id: "" })).toBeNull();
  });

  it("names at most three cities in the evidence and counts the rest", () => {
    expect(sitesEvidence(2, ["Austin, TX", "Dallas, TX"])).toBe(
      "2 locations (Austin, TX; Dallas, TX)",
    );
    expect(sitesEvidence(6, ["A", "B", "C", "D", "E"])).toBe("6 locations (A; B; C +2 more)");
  });
});

describe("local engine — locationsPerRun", () => {
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: METROS,
      yourEdge: "x",
      locationsPerRun: 2,
      ...over,
    });

  it("searches each location of the slice alone, saves the cursor, and wraps at the end", async () => {
    await run();
    expect(searchedLocations()).toEqual(["Phoenix, AZ", "Tucson, AZ"]);
    expect(cursor()).toEqual({ next: 2 });

    localSearchCalls.length = 0;
    await run();
    expect(searchedLocations()).toEqual(["Denver, CO", "Dallas, TX"]);
    expect(cursor()).toEqual({ next: 4 });

    localSearchCalls.length = 0;
    await run();
    // Past the last location the rotation starts again at the first.
    expect(searchedLocations()).toEqual(["Austin, TX", "Phoenix, AZ"]);
    expect(cursor()).toEqual({ next: 1 });
  });

  it("names the searched location as the row's city", async () => {
    placesFor = (loc) =>
      loc === "Tucson, AZ" ? [biz({ domain: "cool.example", address: "9 Elm" })] : [];
    peopleFor = () => [{ full_name: "Sam Ortiz", title: "Owner" }];
    const out = await run();
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload["city"]).toBe("Tucson, AZ");
  });

  it("leaves the cursor alone on a dry run", async () => {
    await run({ dryRun: true });
    expect(searchedLocations()).toEqual(["Phoenix, AZ", "Tucson, AZ"]);
    expect(cursor()).toBeNull();
  });

  it("stops part-way at the cost cap, and the next run carries on from the next location", async () => {
    const out = await run({ locationsPerRun: 4, maxCostUsd: SEARCH_COST * 2 });
    expect(searchedLocations()).toEqual(["Phoenix, AZ", "Tucson, AZ"]);
    expect(out.halted).toBe(`max-cost cap (${SEARCH_COST * 2})`);
    expect(cursor()).toEqual({ next: 2 });

    localSearchCalls.length = 0;
    await run({ locationsPerRun: 4, maxCostUsd: SEARCH_COST * 2 });
    expect(searchedLocations()).toEqual(["Denver, CO", "Dallas, TX"]);
    expect(cursor()).toEqual({ next: 4 });
  });

  it("skips a failed location, but an outage at the end of the slice is searched again", async () => {
    failingLocations = new Set(["Tucson, AZ", "Dallas, TX"]);
    const out = await run({ locationsPerRun: 4 });
    expect(searchedLocations()).toEqual(["Phoenix, AZ", "Tucson, AZ", "Denver, CO", "Dallas, TX"]);
    // Denver answered after Tucson failed; Dallas failed last.
    expect(cursor()).toEqual({ next: 3 });
    expect(out.halted).toMatch(/no businesses/);
  });

  it("halts on a platform error when every search fails, and keeps the cursor", async () => {
    researchCache.set(localSearchProgressKey(INDUSTRIES, METROS), JSON.stringify({ next: 3 }));
    failingLocations = new Set(METROS);
    const out = await run();
    expect(searchedLocations()).toEqual(["Dallas, TX", "Austin, TX"]);
    expect(out.halted).toMatch(/platform error/);
    expect(cursor()).toEqual({ next: 3 });
  });

  it("unset: one search over every location, with the chain filter, and no cursor", async () => {
    await run({ locationsPerRun: undefined });
    expect(localSearchCalls).toHaveLength(1);
    expect(localSearchCalls[0]).toMatchObject({ location: METROS, isChain: false });
    expect(cursor()).toBeNull();
  });
});

describe("local engine — minSites", () => {
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: METROS,
      yourEdge: "x",
      locationsPerRun: 2,
      minSites: 2,
      ...over,
    });

  it("groups places by domain across the run's searches and queues one row per group", async () => {
    placesFor = (loc) =>
      loc === "Phoenix, AZ"
        ? [
            biz({ domain: "DesertAir.example", address: "1 Main St., Phoenix" }),
            // The same site again, spelled differently: still one site.
            biz({ domain: "desertair.example", address: "1 main st phoenix" }),
            biz({ name: "Solo Cooling", domain: "solo.example", address: "5 Oak" }),
          ]
        : [biz({ domain: "www.desertair.example", address: "77 Speedway, Tucson" })];
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
    const out = await run();

    expect(out.candidates).toBe(4);
    expect(out.enqueued).toBe(1);
    // Below the threshold: an ICP drop, never stored as rejected.
    expect(out.droppedIcp).toBe(1);
    expect(enqueued).toHaveLength(1);
    const row = enqueued[0]!;
    expect(row.dedupeKey).toBe("free-pilot:local:desertair.example");
    expect(row.payload).toMatchObject({
      company: "Desert Air",
      companyDomain: "desertair.example",
      siteCount: 2,
      signal: "2 locations (Phoenix, AZ; Tucson, AZ)",
      city: "Phoenix, AZ",
    });
    expect(row.payload).not.toHaveProperty("address");
    // A group is what the index calls a chain: the filter is not sent.
    for (const call of localSearchCalls) expect(call).not.toHaveProperty("isChain");
  });

  it("counts sites seen by an earlier run, so one site per metro still qualifies", async () => {
    placesFor = (loc) =>
      loc === "Phoenix, AZ" ? [biz({ domain: "desertair.example", address: "1 Main" })] : [];
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
    const first = await run();
    expect(first.enqueued).toBe(0);
    expect(first.droppedIcp).toBe(1);

    placesFor = (loc) =>
      loc === "Denver, CO" ? [biz({ domain: "desertair.example", address: "8 Colfax" })] : [];
    const second = await run();
    expect(second.enqueued).toBe(1);
    expect(enqueued[0]!.payload).toMatchObject({
      siteCount: 2,
      signal: "2 locations (Denver, CO; Phoenix, AZ)",
    });
  });

  it("keeps enough remembered sites for a threshold above the default cap", async () => {
    const metros = Array.from({ length: 30 }, (_, i) => `Metro ${i}`);
    placesFor = (loc) => [biz({ domain: "big.example", address: `${loc} 1 Main` })];
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
    for (let i = 0; i < 29; i++) {
      const out = await run({ locations: metros, locationsPerRun: 1, minSites: 30 });
      expect(out.enqueued).toBe(0);
    }
    const stored = JSON.parse(researchCache.get("local-sites:big.example")!) as {
      sites: unknown[];
    };
    expect(stored.sites).toHaveLength(29);
    const last = await run({ locations: metros, locationsPerRun: 1, minSites: 30 });
    expect(last.enqueued).toBe(1);
    expect(enqueued[0]!.payload["siteCount"]).toBe(30);
  });

  it("a lower-threshold run never shrinks site memory a higher threshold built", async () => {
    const metros = Array.from({ length: 29 }, (_, i) => `Metro ${i}`);
    placesFor = (loc) => [biz({ domain: "big.example", address: `${loc} 1 Main` })];
    for (let i = 0; i < 29; i++) await run({ locations: metros, locationsPerRun: 1, minSites: 30 });
    placesFor = () => [biz({ domain: "big.example", address: "Elsewhere 9 Main" })];
    await run({ minSites: 2 });
    const stored = JSON.parse(researchCache.get("local-sites:big.example")!) as {
      sites: unknown[];
    };
    expect(stored.sites).toHaveLength(30);
  });

  it("expires each remembered site on its own, whenever the entry was rewritten", async () => {
    const now = Date.now();
    researchCache.set(
      "local-sites:desertair.example",
      JSON.stringify({
        sites: [
          { key: "addr:old", location: "Tucson, AZ", seenAt: now - 91 * DAY_MS },
          { key: "addr:recent", location: "Denver, CO", seenAt: now - DAY_MS },
        ],
      }),
    );
    expect(
      parseRememberedSites(researchCache.get("local-sites:desertair.example")!, now).map(
        (s) => s.key,
      ),
    ).toEqual(["addr:recent"]);
    placesFor = (loc) =>
      loc === "Phoenix, AZ" ? [biz({ domain: "desertair.example", address: "1 Main" })] : [];
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
    // The 91-day-old site does not count: two sites, not three.
    const out = await run({ minSites: 3 });
    expect(out.enqueued).toBe(0);
    const stored = JSON.parse(researchCache.get("local-sites:desertair.example")!) as {
      sites: Array<{ key: string; seenAt: number }>;
    };
    expect(stored.sites.map((s) => s.key)).toEqual(["addr:1main", "addr:recent"]);
    // The recent site keeps its own time; the one seen now gets now.
    expect(stored.sites[1]!.seenAt).toBe(now - DAY_MS);
    expect(stored.sites[0]!.seenAt).toBeGreaterThanOrEqual(now);
  });

  it("does not remember sites on a dry run", async () => {
    placesFor = () => [biz({ domain: "desertair.example", address: "1 Main" })];
    await run({ dryRun: true });
    expect([...researchCache.keys()].some((k) => k.startsWith("local-sites:"))).toBe(false);
  });

  it("works the biggest groups first when the limit is short", async () => {
    placesFor = () => [
      biz({ name: "Two Sites", domain: "two.example", address: "1 A" }),
      biz({ name: "Two Sites", domain: "two.example", address: "2 A" }),
      biz({ name: "Three Sites", domain: "three.example", address: "1 B" }),
      biz({ name: "Three Sites", domain: "three.example", address: "2 B" }),
      biz({ name: "Three Sites", domain: "three.example", address: "3 B" }),
    ];
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
    const out = await run({ locationsPerRun: 1, limit: 1 });
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload["company"]).toBe("Three Sites");
  });

  it("works without locationsPerRun: the one search's places are grouped", async () => {
    placesFor = () => [
      biz({ domain: "desertair.example", address: "1 Main" }),
      biz({ domain: "desertair.example", address: "2 Main" }),
    ];
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
    const out = await run({ locationsPerRun: undefined });
    expect(localSearchCalls).toHaveLength(1);
    expect(out.enqueued).toBe(1);
    // Without a rotation the row's city is the first location, as before.
    expect(enqueued[0]!.payload["signal"]).toBe("2 locations (Phoenix, AZ)");
  });
});

describe("local engine — design-partner-loi with jobTitles", () => {
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: ["Phoenix, AZ"],
      yourEdge: "x",
      play: "design-partner-loi",
      buyerType: "enterprise",
      jobTitles: ["Director of Operations", "COO", "Owner"],
      minSites: 2,
      ...over,
    });

  beforeEach(() => {
    placesFor = () => [
      biz({ domain: "desertair.example", address: "1 Main" }),
      biz({ domain: "desertair.example", address: "2 Main" }),
    ];
  });

  it("reads the domain once and matches the wanted titles there, with no title search", async () => {
    peopleFor = (input) =>
      domainOnly(input)
        ? [
            { full_name: "Front Desk", title: "Receptionist" },
            { full_name: "Robin Hale", title: "Owner", best_work_email: "robin@desertair.example" },
          ]
        : [];
    const out = await run();
    // Two rows answer a three-row probe: that is the whole index for the domain.
    expect(peopleSearchCalls).toEqual([{ companyDomains: ["desertair.example"], limit: 3 }]);
    expect(out.enqueued).toBe(1);
    const row = enqueued[0]!;
    expect(row.playName).toBe("design-partner-loi");
    expect(row.payload).toMatchObject({
      name: "Robin Hale",
      email: "robin@desertair.example",
      company: "Desert Air",
      buyerType: "enterprise",
      siteCount: 2,
      signal: "2 locations (Phoenix, AZ)",
    });
    // The search carried a work email: no findEmail.
    expect(findEmailCalls).toHaveLength(0);
    expect(verifyEmailCalls).toEqual(["robin@desertair.example"]);
  });

  it("reads the rest of the page only when the probe comes back full", async () => {
    peopleFor = (input) =>
      domainOnly(input) ? [...staff(4), { full_name: "Robin Hale", title: "COO" }] : [];
    const out = await run();
    expect(peopleSearchCalls).toEqual([
      { companyDomains: ["desertair.example"], limit: 3 },
      { companyDomains: ["desertair.example"], limit: 7, offset: 3 },
    ]);
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload["name"]).toBe("Robin Hale");
  });

  it("runs the title searches, two per search, when a full page has no wanted title", async () => {
    peopleTruncated = true;
    peopleFor = (input) => {
      if (domainOnly(input)) return staff(12);
      const titles = input["jobTitles"] as string[];
      return titles.includes("Owner") ? [{ full_name: "Robin Hale", title: "Owner" }] : [];
    };
    const out = await run();
    expect(peopleSearchCalls.map((c) => c["jobTitles"] ?? c["limit"])).toEqual([
      3,
      7,
      ["Director of Operations", "COO"],
      ["Owner"],
    ]);
    for (const call of peopleSearchCalls) {
      expect(call["companyDomains"]).toEqual(["desertair.example"]);
    }
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload["name"]).toBe("Robin Hale");
  });

  describe("titleSearchesPerDomain", () => {
    const titles = Array.from({ length: 15 }, (_, i) => `Title ${i + 1}`);
    const titledCalls = () =>
      peopleSearchCalls.filter((c) => c["jobTitles"]).map((c) => c["jobTitles"]);

    beforeEach(() => {
      peopleTruncated = true;
      peopleFor = (input) => (domainOnly(input) ? staff(12) : []);
    });

    it("runs a search for every pair of the 15 titles when unset", async () => {
      await run({ jobTitles: titles });
      expect(titledCalls()).toHaveLength(8);
      expect(titledCalls().at(-1)).toEqual(["Title 15"]);
    });

    it("runs only the first pair at 1", async () => {
      await run({ jobTitles: titles, titleSearchesPerDomain: 1 });
      expect(titledCalls()).toEqual([["Title 1", "Title 2"]]);
    });

    it("runs no title search at 0 and still reads the domain", async () => {
      await run({ jobTitles: titles, titleSearchesPerDomain: 0 });
      expect(titledCalls()).toEqual([]);
      expect(peopleSearchCalls.map((c) => c["limit"])).toEqual([3, 7]);
    });

    it("counts the cap per domain when two places rows share one", async () => {
      placesFor = () => [
        biz({ domain: "desertair.example", address: "1 Main" }),
        biz({ domain: "desertair.example", address: "2 Main" }),
      ];
      await run({ jobTitles: titles, titleSearchesPerDomain: 1, minSites: undefined });
      expect(peopleSearchCalls.filter(domainOnly)).toHaveLength(4);
      expect(titledCalls()).toEqual([["Title 1", "Title 2"]]);
    });

    it("leaves a rejected fallback unrecorded when the cap left titles unsearched", async () => {
      personVerdict = "reject";
      peopleFor = (input) =>
        domainOnly(input)
          ? [...staff(9), { full_name: "Pat Lin", title: "Office Manager" }, ...staff(2)]
          : [];
      const capped = await run({ jobTitles: titles, titleSearchesPerDomain: 1 });
      expect(capped.droppedRole).toBe(1);
      expect(enqueued).toHaveLength(0);

      await run({ jobTitles: titles });
      expect(enqueued.map((r) => r.initialStatus)).toEqual(["rejected"]);
    });

    it.each([-1, 1.5])("ignores %s, like the other counts", async (bad) => {
      await run({ jobTitles: titles, titleSearchesPerDomain: bad });
      expect(titledCalls()).toHaveLength(8);
    });
  });

  describe("with the live response shape (no truncated, total_found per page)", () => {
    beforeEach(() => {
      peopleLiveShape = true;
    });
    const titledCalls = () => peopleSearchCalls.filter((c) => c["jobTitles"]);

    it("makes no title search when the probe finds no one", async () => {
      peopleFor = (input) =>
        domainOnly(input) ? [] : [{ full_name: "Robin Hale", title: "Owner" }];
      await run();
      expect(peopleSearchCalls).toEqual([{ companyDomains: ["desertair.example"], limit: 3 }]);
    });

    it("makes no title search when the probe comes back short", async () => {
      peopleFor = (input) =>
        domainOnly(input) ? staff(2) : [{ full_name: "Robin Hale", title: "Owner" }];
      await run();
      expect(peopleSearchCalls).toEqual([{ companyDomains: ["desertair.example"], limit: 3 }]);
    });

    it("makes no title search when the page after a full probe comes back short", async () => {
      peopleFor = (input) =>
        domainOnly(input) ? staff(7) : [{ full_name: "Robin Hale", title: "Owner" }];
      await run();
      expect(peopleSearchCalls.map((c) => c["limit"])).toEqual([3, 7]);
      expect(titledCalls()).toEqual([]);
    });

    it("still runs the title searches when the page after a full probe is full", async () => {
      peopleFor = (input) => {
        if (domainOnly(input)) return staff(12);
        return (input["jobTitles"] as string[]).includes("Owner")
          ? [{ full_name: "Robin Hale", title: "Owner" }]
          : [];
      };
      const out = await run();
      expect(peopleSearchCalls.map((c) => c["jobTitles"] ?? c["limit"])).toEqual([
        3,
        7,
        ["Director of Operations", "COO"],
        ["Owner"],
      ]);
      expect(enqueued[0]!.payload["name"]).toBe("Robin Hale");
      expect(out.enqueued).toBe(1);
    });
  });

  it("runs the title searches after a short page whose total_found counts more people", async () => {
    peopleTotalFound = 40;
    peopleFor = (input) =>
      domainOnly(input) ? staff(2) : [{ full_name: "Robin Hale", title: "Owner" }];
    const out = await run();
    expect(peopleSearchCalls.map((c) => c["jobTitles"] ?? c["limit"])).toEqual([
      3,
      ["Director of Operations", "COO"],
      ["Owner"],
    ]);
    expect(out.enqueued).toBe(1);
  });

  it("finds the email of a titled person with none on file by name", async () => {
    peopleFor = (input) =>
      domainOnly(input) ? [{ full_name: "Robin Hale", title: "Director of Operations" }] : [];
    await run();
    expect(findEmailCalls).toEqual([
      { companyDomain: "desertair.example", fullName: "Robin Hale" },
    ]);
    expect(enqueued[0]!.payload["name"]).toBe("Robin Hale");
  });

  it("takes someone who runs the business when no one has a wanted title", async () => {
    peopleFor = (input) =>
      domainOnly(input)
        ? [
            { full_name: "Front Desk", title: "Receptionist" },
            { full_name: "Pat Lin", title: "General Manager" },
          ]
        : [];
    const out = await run();
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload).toMatchObject({
      name: "Pat Lin",
      email: "found@desertair.example",
    });
  });

  it("drops a domain whose people only work there, before any email lookup", async () => {
    peopleFor = (input) =>
      domainOnly(input)
        ? [
            { full_name: "Sam Ruiz", title: "Hygienist" },
            { full_name: "Ana Cole", title: "Assistant" },
          ]
        : [];
    const out = await run();
    expect(findEmailCalls).toHaveLength(0);
    expect(verifyEmailCalls).toHaveLength(0);
    expect(out.enqueued).toBe(0);
    expect(out.droppedRole).toBe(1);
    // A sampled page cannot prove that the domain has no operator.
    expect(enqueued).toHaveLength(0);
    peopleFor = () => [{ full_name: "Later Owner", title: "Owner" }];
    expect((await run()).enqueued).toBe(1);
  });

  it("keeps the selected row when two operators share a name", async () => {
    peopleFor = () => [
      { full_name: "Pat Lin", title: "Manager" },
      {
        full_name: "Pat Lin",
        title: "Owner",
        best_work_email: "owner@desertair.example",
        linkedin_url: "https://linkedin.com/in/owner",
      },
    ];
    await run({ jobTitles: [] });
    expect(verifyEmailCalls).toEqual(["owner@desertair.example"]);
    expect(findEmailCalls).toHaveLength(0);
  });

  it("keeps a second operator with the same name/title and a usable email", async () => {
    peopleFor = () => [
      { full_name: "Pat Lin", title: "Owner" },
      ...staff(2),
      { full_name: "Pat Lin", title: "Owner", best_work_email: "second@desertair.example" },
    ];
    await run({ jobTitles: [] });
    expect(verifyEmailCalls).toEqual(["second@desertair.example"]);
    expect(findEmailCalls).toHaveLength(0);
  });

  it("keeps distinct fallback names when a page repeats placeholder full names", async () => {
    peopleFor = () => [
      ...staff(3),
      { full_name: "None", first_name: "First", last_name: "Owner", title: "Owner" },
      {
        full_name: "None",
        first_name: "Second",
        last_name: "Owner",
        title: "Owner",
        best_work_email: "second@desertair.example",
      },
    ];
    await run({ jobTitles: [] });
    expect(verifyEmailCalls).toEqual(["second@desertair.example"]);
    expect(enqueued[0]!.payload["name"]).toBe("Second Owner");
  });

  it("does not mistake an assistant to a director for an operator", async () => {
    peopleFor = () => [{ full_name: "Pat Lin", title: "Assistant to the Director" }];
    const out = await run({ jobTitles: [] });
    expect(out.droppedRole).toBe(1);
    expect(findEmailCalls).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it("drops it without the route too: no one-off pick of whoever is named", async () => {
    peopleFor = () => [{ full_name: "Sam Ruiz", title: "Hygienist" }];
    const out = await run({ play: undefined, buyerType: undefined });
    expect(findEmailCalls).toHaveLength(0);
    expect(out.droppedRole).toBe(1);
  });

  it("stops paid title searches at the cost cap and queues no one", async () => {
    peopleCost = 0.02;
    peopleFor = (input) => (domainOnly(input) ? staff(10) : []);
    // Places 0.02, probe 0.02 and page 0.02 spend more than the 0.05 cap.
    const out = await run({ maxCostUsd: 0.05 });
    expect(peopleSearchCalls.filter((c) => c["jobTitles"])).toHaveLength(0);
    expect(findEmailCalls).toHaveLength(0);
    expect(out.enqueued).toBe(0);
    expect(out.halted).toBe("max-cost cap (0.05)");
    // A domain the cap cut short is not stored as rejected.
    expect(enqueued).toHaveLength(0);
  });

  it("checks the cap before the picked person's contact lookup", async () => {
    peopleCost = 0.01;
    peopleFor = (input) =>
      domainOnly(input) ? [{ full_name: "Robin Hale", title: "Director of Operations" }] : [];
    // Places 0.02 plus the probe 0.01 spends the whole 0.03.
    const out = await run({ maxCostUsd: 0.03 });
    expect(findEmailCalls).toHaveLength(0);
    expect(out.enqueued).toBe(0);
    expect(out.halted).toBe("max-cost cap (0.03)");
  });

  it("people searches that answer do not keep the breaker shut through a contact outage", async () => {
    placesFor = () =>
      Array.from({ length: 8 }, (_, i) =>
        biz({ name: `Group ${i}`, domain: `g${i}.example`, address: `${i} Main` }),
      );
    peopleFor = () => [{ full_name: "Robin Hale", title: "Director of Operations" }];
    findEmailFails = true;
    const out = await run({ minSites: 1 });
    // Five contact failures in a row open the breaker; the other three make no call.
    expect(findEmailCalls).toHaveLength(5);
    expect(out.enqueued).toBe(0);
    expect(out.droppedEnrichment).toBe(8);
  });

  it("without the route, jobTitles are not looked up: the domain-only path as before", async () => {
    peopleFor = () => [{ full_name: "Pat Lin", title: "Owner" }];
    await run({ play: undefined, buyerType: undefined });
    for (const call of peopleSearchCalls) expect(call).not.toHaveProperty("jobTitles");
    expect(enqueued[0]!.playName).toBe("free-pilot");
  });
});

describe("local engine — the website team page when the index names no one", () => {
  const HOME = "https://desertair.example/";
  const TEAM = "https://desertair.example/meet-the-team/";
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: ["Phoenix, AZ"],
      yourEdge: "x",
      play: "design-partner-loi",
      buyerType: "enterprise",
      jobTitles: ["Director of Operations", "COO", "Owner"],
      minSites: 2,
      ...over,
    });

  beforeEach(() => {
    placesFor = () => [
      biz({ domain: "desertair.example", address: "1 Main" }),
      biz({ domain: "desertair.example", address: "2 Main" }),
    ];
    // The people index has no one named at the domain.
    peopleFor = () => [];
    sitePages = {
      [HOME]: `[Home](${HOME})\n[Blog](${HOME}blog)\n[Meet the Team](${TEAM})`,
      [TEAM]: "Dr. Robin Hale, DDS — Owner\nSam Ruiz — Hygienist",
    };
  });

  it("reads the homepage and its team page, looks the owner's email up by name and queues the row", async () => {
    const out = await run();
    expect(webReadCalls).toEqual([HOME, TEAM]);
    expect(findEmailCalls).toEqual([
      { companyDomain: "desertair.example", fullName: "Robin Hale" },
    ]);
    expect(verifyEmailCalls).toEqual(["found@desertair.example"]);
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload).toMatchObject({
      name: "Robin Hale",
      email: "found@desertair.example",
      nameSource: "website-team-page",
      nameSourceUrl: TEAM,
    });
  });

  it("skips the group as before when the homepage links no team page", async () => {
    sitePages = { [HOME]: `[Blog](${HOME}blog)` };
    const out = await run();
    expect(webReadCalls).toEqual([HOME]);
    expect(findEmailCalls).toHaveLength(0);
    expect(out.enqueued).toBe(0);
    expect(out.droppedEnrichment).toBe(1);
  });

  it("takes the earliest wanted title, then someone who runs the business", async () => {
    sitePages[TEAM] = [
      "Pat Lin — General Manager",
      "Ana Cole — COO",
      "Robin Hale — Director of Operations",
    ].join("\n");
    await run();
    expect(findEmailCalls.map((c) => c.fullName)).toEqual(["Robin Hale"]);

    sitePages[TEAM] = "Pat Lin — General Manager\nSam Ruiz — Hygienist";
    findEmailCalls.length = 0;
    knownKeys.clear();
    enqueued.length = 0;
    await run();
    expect(findEmailCalls.map((c) => c.fullName)).toEqual(["Pat Lin"]);
  });

  it("names on the page with no title that runs the business are not written to", async () => {
    sitePages[TEAM] = "Sam Ruiz — Hygienist\nAna Cole — Dental Assistant";
    const out = await run();
    expect(findEmailCalls).toHaveLength(0);
    expect(out.enqueued).toBe(0);
  });

  it("follows teamPagePaths, and an empty list turns the fallback off", async () => {
    const providers = `${HOME}providers`;
    sitePages[HOME] += `\n[Providers](${providers})`;
    sitePages[providers] = "Robin Hale — Owner";
    await run({ teamPagePaths: ["providers"] });
    expect(webReadCalls).toEqual([HOME, providers]);

    webReadCalls.length = 0;
    enqueued.length = 0;
    const off = await run({ teamPagePaths: [] });
    expect(webReadCalls).toHaveLength(0);
    expect(off.enqueued).toBe(0);
  });

  it("a held website read skips only that group, and the run goes on", async () => {
    placesFor = () => [
      biz({ name: "Desert Air", domain: "desertair.example", address: "1 Main" }),
      biz({ name: "Desert Air", domain: "desertair.example", address: "2 Main" }),
      biz({ name: "Cool Breeze", domain: "coolbreeze.example", address: "3 Main" }),
      biz({ name: "Cool Breeze", domain: "coolbreeze.example", address: "4 Main" }),
    ];
    sitePages["https://coolbreeze.example/"] = "[Team](https://coolbreeze.example/team)";
    sitePages["https://coolbreeze.example/team"] = "Lee Park — Owner";
    for (const held of [
      new PaymentHeldError("held", undefined, { localRefusal: true }),
      new PaymentHeldError("fresh", undefined, { executionUncertain: true }),
    ]) {
      webReadCalls.length = 0;
      enqueued.length = 0;
      webReadThrows = (url) => (url === HOME ? held : null);
      const out = await run();
      expect(out.halted).toBeUndefined();
      expect(out.enqueued).toBe(1);
      expect(enqueued[0]!.payload["name"]).toBe("Lee Park");
      expect(findEmailCalls.map((c) => c.companyDomain)).not.toContain("desertair.example");
      findEmailCalls.length = 0;
    }
  });

  it("teamPageFirstListed takes the first practitioner when no title says who runs it", async () => {
    sitePages[TEAM] = [
      "Sam Ruiz — Hygienist",
      "Dr. Robin Hale, DDS — General Dentist",
      "Dr. Lee Park — Orthodontist",
    ].join("\n");
    const off = await run();
    expect(off.enqueued).toBe(0);
    expect(findEmailCalls).toHaveLength(0);

    const out = await run({ teamPageFirstListed: true });
    expect(findEmailCalls.map((c) => c.fullName)).toEqual(["Robin Hale"]);
    expect(out.enqueued).toBe(1);
    expect(enqueued[0]!.payload).toMatchObject({
      name: "Robin Hale",
      nameSource: "website-team-page-first-listed",
      nameSourceUrl: TEAM,
      icpAffinity: true,
    });
    expect(enqueued[0]!.payload["nameSourceNote"]).toContain("inferred");
    // The gate reads the pick in affinity mode, with the inference as evidence.
    expect(gateInputs.at(-1)).toMatchObject({ name: "Robin Hale", affinity: true });
    expect(gateInputs.at(-1)!["evidence"]).toContain("inferred");
  });

  it("a rejected inferred pick does not reject the business; a rejected owner does", async () => {
    personVerdict = "reject";
    sitePages[TEAM] = "Dr. Robin Hale — Dentist";
    const out = await run({ teamPageFirstListed: true });
    expect(out.droppedRole).toBe(1);
    expect(enqueued).toHaveLength(0);

    sitePages[TEAM] = "Pat Lin — Owner";
    await run({ teamPageFirstListed: true });
    expect(enqueued.map((r) => r.initialStatus)).toEqual(["rejected"]);
  });

  it("an owner on the page still wins over the first practitioner", async () => {
    sitePages[TEAM] = "Dr. Robin Hale — Dentist\nPat Lin — Owner";
    await run({ teamPageFirstListed: true });
    expect(findEmailCalls.map((c) => c.fullName)).toEqual(["Pat Lin"]);
    expect(enqueued[0]!.payload["nameSource"]).toBe("website-team-page");
    expect(enqueued[0]!.payload["icpAffinity"]).toBeUndefined();
    expect(gateInputs.at(-1)!["affinity"]).toBeUndefined();
  });

  it("reads no page past the cost cap and leaves the group unfinished", async () => {
    webReadCost = 0.01;
    // Places 0.02 and the homepage 0.01 spend the whole 0.03: no team page read.
    const out = await run({ maxCostUsd: 0.03 });
    expect(webReadCalls).toEqual([HOME]);
    expect(findEmailCalls).toHaveLength(0);
    expect(out.enqueued).toBe(0);
    expect(out.halted).toBe("max-cost cap (0.03)");
    expect(out.costUsd).toBeCloseTo(0.03, 5);
  });
});

describe("local engine — a paid call left unresolved", () => {
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: METROS,
      yourEdge: "x",
      locationsPerRun: 2,
      ...over,
    });
  const unresolved = (domain: string) =>
    new PaymentHeldError(`find-${domain}`, undefined, { executionUncertain: true });

  beforeEach(() => {
    placesFor = (loc) =>
      loc === "Phoenix, AZ"
        ? [
            biz({ domain: "a.example", address: "1 A" }),
            biz({ domain: "b.example", address: "2 B" }),
          ]
        : [biz({ domain: "c.example", address: "3 C" })];
    peopleFor = () => [{ full_name: "Pat Lin", title: "Owner" }];
  });

  it("drops that business, queues the rest and moves the cursor on", async () => {
    findEmailThrows = (domain) => (domain === "a.example" ? unresolved(domain) : null);
    const out = await run();
    expect(findEmailCalls.map((c) => c.companyDomain)).toEqual([
      "a.example",
      "b.example",
      "c.example",
    ]);
    expect(enqueued.map((r) => r.payload["email"])).toEqual(["found@b.example", "found@c.example"]);
    expect(out.enqueued).toBe(2);
    expect(out.droppedEnrichment).toBe(1);
    expect(out.skippedHeld).toBe(1);
    expect(out.halted).toBeUndefined();
    expect(cursor()).toEqual({ next: 2 });
    // Skipped, not settled: tried again once the hold is reconciled.
    expect(retryList()).toEqual([["a.example", 0]]);
  });

  it("replays unfinished businesses immediately after reconciling three new holds", async () => {
    placesFor = (loc) =>
      loc === "Phoenix, AZ"
        ? ["a", "b", "c", "d"].map((d, i) => biz({ domain: `${d}.example`, address: `${i} St` }))
        : [biz({ domain: "e.example", address: "5 E" })];
    findEmailThrows = (domain) => unresolved(domain);
    const out = await run();
    expect(findEmailCalls).toHaveLength(3);
    expect(out.enqueued).toBe(0);
    expect(out.halted).toMatch(/3 paid calls left unresolved in this run/);
    // The fourth Phoenix business must not wait for all five metros to rotate.
    expect(searchedLocations()).toEqual(["Phoenix, AZ"]);
    expect(cursor()).toEqual({ next: 0 });
    findEmailThrows = () => null;
    await run({ locationsPerRun: 1 });
    expect(enqueued.some((row) => row.payload["email"] === "found@d.example")).toBe(true);
    expect(searchedLocations()).toEqual(["Phoenix, AZ", "Phoenix, AZ"]);
  });

  it("does not reset unresolved calls on intervening queue duplicates", async () => {
    placesFor = () =>
      ["a", "dup1", "b", "dup2", "c", "d"].map((id) =>
        biz({ id, domain: `${id}.example`, address: id }),
      );
    knownKeys.add("free-pilot:local:dup1");
    knownKeys.add("free-pilot:local:dup2");
    findEmailThrows = (domain) => unresolved(domain);
    const out = await run();
    expect(out.droppedDuplicate).toBe(2);
    expect(findEmailCalls.map((c) => c.companyDomain)).toEqual([
      "a.example",
      "b.example",
      "c.example",
    ]);
    expect(out.halted).toMatch(/3 paid calls left unresolved in this run/);
  });

  it("counts completed spend and stops before verification once the cap is reached", async () => {
    peopleCost = 0.01;
    findEmailCost = 0.04;
    verifyThrows = unresolved("verify");
    const out = await run({ maxCostUsd: 0.065 });
    expect(out.costUsd).toBeCloseTo(0.07);
    expect(verifyEmailCalls).toHaveLength(0);
    expect(findEmailCalls).toHaveLength(1);
    expect(out.halted).toBe("max-cost cap (0.065)");
  });

  it("stops at the cap before buying a second people page", async () => {
    peopleCost = 0.04;
    peopleFor = () => staff(10);
    peopleThrows = (input) => (input["offset"] ? unresolved("page") : null);
    const out = await run({ maxCostUsd: 0.05 });
    expect(out.costUsd).toBeCloseTo(0.06);
    expect(peopleSearchCalls).toHaveLength(1);
    expect(out.halted).toBe("max-cost cap (0.05)");
  });

  it("retains probe spend before a later unresolved page and next business", async () => {
    peopleCost = 0.02;
    peopleFor = () => staff(10);
    peopleThrows = (input) => (input["offset"] ? unresolved("page") : null);
    const out = await run({ maxCostUsd: 0.055 });
    expect(out.costUsd).toBeCloseTo(0.06);
    expect(peopleSearchCalls).toHaveLength(3);
    expect(out.halted).toBe("max-cost cap (0.055)");
  });

  it("does not count successful contact and people costs twice", async () => {
    peopleCost = 0.01;
    findEmailCost = 0.04;
    const out = await run({ locationsPerRun: 1 });
    expect(out.costUsd).toBeCloseTo(0.12);
    expect(out.enqueued).toBe(2);
  });

  it("halts repeated domain search failures without a play route", async () => {
    placesFor = () => ["a", "b", "c", "d"].map((id) => biz({ id, domain: `${id}.example` }));
    peopleFails = true;
    const out = await run();
    expect(peopleSearchCalls).toHaveLength(3);
    expect(out.halted).toMatch(/peopleSearch failed repeatedly/);
  });

  it("one service_auth people search skips that business and the run goes on", async () => {
    placesFor = () => ["a", "b", "c", "d"].map((id) => biz({ id, domain: `${id}.example` }));
    const raw = {
      personFind: vi.fn(async (input: Record<string, unknown>) => {
        if ((input["companyDomains"] as string[])[0] === "a.example")
          throw Object.assign(new Error("Job failed: This tool is temporarily unavailable."), {
            name: "JobError",
            code: "service_auth",
          });
        return {};
      }),
    };
    peopleAgent = watchAgent(raw);
    const out = await run({ locationsPerRun: 1 });
    expect(raw.personFind.mock.calls.map(([i]) => (i["companyDomains"] as string[])[0])).toEqual([
      "a.example",
      "b.example",
      "c.example",
      "d.example",
    ]);
    expect(out.halted).toBeUndefined();
    expect(out.enqueued).toBe(3);
    expect(retryList()).toEqual([["a.example", 0]]);
  });

  it("does not count held refusals as domain search outages", async () => {
    placesFor = () => ["a", "b", "c", "d"].map((id) => biz({ id, domain: `${id}.example` }));
    peopleHeld = true;
    const out = await run({ locationsPerRun: 1 });
    expect(peopleSearchCalls).toHaveLength(4);
    expect(out.halted).toBeUndefined();
  });

  it("preserves answered-location progress when the next search leaves a new hold", async () => {
    localThrows = (loc) => (loc === "Tucson, AZ" ? unresolved("location") : null);
    const out = await run();
    expect(out.halted).toMatch(/localSearch payment outcome unresolved/);
    expect(cursor()).toEqual({ next: 1 });
    expect(searchedLocations()).toEqual(["Phoenix, AZ", "Tucson, AZ"]);
  });

  it("does not buy grouped contacts after a location search leaves a hold", async () => {
    localThrows = (loc) => (loc === "Tucson, AZ" ? unresolved("location") : null);
    const out = await run({ minSites: 1 });
    expect(out.halted).toMatch(/localSearch payment outcome unresolved/);
    expect(peopleSearchCalls).toHaveLength(0);
    expect(cursor()).toEqual({ next: 0 });
    localThrows = () => null;
    await run({ minSites: 1, locationsPerRun: 1 });
    expect(enqueued.map((row) => row.payload["email"])).toEqual([
      "found@a.example",
      "found@b.example",
    ]);
  });

  it("persists sites from answered locations even when the next search halts", async () => {
    placesFor = (loc) => [biz({ domain: "shared.example", address: loc })];
    localThrows = (loc) => (loc === "Tucson, AZ" ? unresolved("location") : null);
    await run({ minSites: 2 });
    expect(peopleSearchCalls).toHaveLength(0);
    expect(cursor()).toEqual({ next: 1 });
    localThrows = () => null;
    await run({ minSites: 2, locationsPerRun: 1 });
    expect(peopleSearchCalls).toHaveLength(1);
    expect(enqueued).toHaveLength(1);
  });

  it("halts purchases as soon as a paid call outlives its deadline", async () => {
    const { PendingPaidOperationError } = await import("../src/_pending-paid.ts");
    const live = Promise.withResolvers<never>();
    const hold = vi.fn();
    peopleThrows = () => new PendingPaidOperationError("peopleSearch", live.promise);
    const out = await run({ spendReservation: { isActive: () => true, hold } });
    expect(hold).toHaveBeenCalledWith(live.promise);
    expect(cursor()).toEqual({ next: 0 });
    expect(peopleSearchCalls).toHaveLength(1);
    expect(findEmailCalls).toHaveLength(0);
    expect(out.halted).toMatch(/still outstanding/);
  });

  it("keeps the new-hold count across paid probes followed by already-held verification", async () => {
    placesFor = () =>
      ["a", "held1", "b", "held2", "c", "d"].map((id) => biz({ id, domain: `${id}.example` }));
    peopleCost = 0.01;
    heldEmails.add("found@held1.example");
    heldEmails.add("found@held2.example");
    findEmailThrows = (domain) => (domain.startsWith("held") ? null : unresolved(domain));
    const out = await run();
    expect(findEmailCalls).toHaveLength(5);
    expect(out.halted).toMatch(/3 paid calls left unresolved in this run/);
    expect(out.costUsd).toBeCloseTo(0.07);
  });

  it.each(["location", "candidate limit", "pending deadline"])(
    "stops trigger post-processing after a %s payment halt despite previously queued rows",
    async (kind) => {
      const { runFinderWithProductResearch } = await import("../src/registry.ts");
      const { PendingPaidOperationError } = await import("../src/_pending-paid.ts");
      placesFor = () =>
        ["ok", "a", "b", "c", "d"].map((id) => biz({ id, domain: `${id}.example` }));
      if (kind === "location")
        localThrows = (loc) => (loc === "Tucson, AZ" ? unresolved(loc) : null);
      if (kind === "candidate limit")
        findEmailThrows = (domain) => (domain === "ok.example" ? null : unresolved(domain));
      if (kind === "pending deadline")
        peopleThrows = (input) =>
          (input["companyDomains"] as string[])[0] === "ok.example"
            ? null
            : new PendingPaidOperationError("peopleSearch", new Promise(() => {}));
      const result = await runFinderWithProductResearch(
        { name: "local-business", defaultIntervalMs: 1, defaultConfig: {}, run: () => run() },
        { productResearch: true, maxCostUsd: 100 },
      );
      expect(result.enqueued).toBeGreaterThan(0);
      expect(result.stopPaid).toBe(true);
      expect(postProduct).not.toHaveBeenCalled();
      expect(postAddress).not.toHaveBeenCalled();
      expect(postPerson).not.toHaveBeenCalled();
      expect(postOffer).not.toHaveBeenCalled();
    },
  );

  it("still stops on any other error", async () => {
    findEmailThrows = () => new Error("boom");
    await expect(run()).rejects.toThrow("boom");
  });
});

describe("local engine review regressions", () => {
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: METROS,
      locationsPerRun: 2,
      yourEdge: "x",
      ...over,
    });
  beforeEach(() => {
    placesFor = () => [biz({})];
    peopleFor = () => [{ full_name: "Pat Lin", title: "Owner" }];
  });
  it.each([
    "Executive Assistant / CEO",
    "Personal Assistant - President",
    "Executive Assistant, Director",
  ])("does not buy contact details for %s", async (title) => {
    peopleFor = () => [{ full_name: "Pat Lin", title }];
    const result = await run();
    expect(result.enqueued).toBe(0);
    expect(findEmailCalls).toHaveLength(0);
  });
  it("keeps Assistant Vice President as an operating title", async () => {
    peopleFor = () => [{ full_name: "Pat Lin", title: "Assistant Vice President" }];
    expect((await run()).enqueued).toBeGreaterThan(0);
  });
  it.each(["before discovery", "after discovery", "after people", "after find email"])(
    "stops new purchases when reservation ends %s",
    async (stage) => {
      let active = stage !== "before discovery";
      if (stage === "after discovery")
        afterLocal = () => {
          active = false;
        };
      if (stage === "after people")
        afterPeople = () => {
          active = false;
        };
      if (stage === "after find email")
        afterFind = () => {
          active = false;
        };
      const result = await run({ spendReservation: { isActive: () => active, hold: () => {} } });
      expect(result.stopPaid).toBe(true);
      expect(result.enqueued).toBe(0);
      expect(localSearchCalls).toHaveLength(stage === "before discovery" ? 0 : 1);
      expect(peopleSearchCalls).toHaveLength(
        ["before discovery", "after discovery"].includes(stage) ? 0 : 1,
      );
      expect(findEmailCalls).toHaveLength(stage === "after find email" ? 1 : 0);
      expect(verifyEmailCalls).toHaveLength(0);
    },
  );
  it("advances beyond the answered location on an ordinary contact cost cap", async () => {
    peopleCost = 0.01;
    const result = await run({ maxCostUsd: 0.03 });
    expect(result.halted).toContain("max-cost cap");
    expect(cursor()).toEqual({ next: 1 });
  });
  it("keeps the first configured title without risking a later page error", async () => {
    peopleFor = () => [{ full_name: "Pat Lin", title: "Owner" }, ...staff(2)];
    peopleThrows = (input) => (input["offset"] ? new Error("must not page") : null);
    expect(
      (
        await run({
          locationsPerRun: 1,
          play: "design-partner-loi",
          buyerType: "enterprise",
          jobTitles: ["Owner", "COO"],
        })
      ).enqueued,
    ).toBe(1);
    expect(peopleSearchCalls).toHaveLength(1);
  });
  it("queries wanted titles after a truncated short domain miss", async () => {
    peopleTruncated = true;
    peopleFor = (input) =>
      domainOnly(input) ? staff(1) : [{ full_name: "Pat Lin", title: "Owner" }];
    expect(
      (
        await run({
          locationsPerRun: 1,
          play: "design-partner-loi",
          buyerType: "enterprise",
          jobTitles: ["Owner"],
        })
      ).enqueued,
    ).toBe(1);
    expect(peopleSearchCalls).toHaveLength(2);
    expect(peopleSearchCalls[1]!["jobTitles"]).toEqual(["Owner"]);
  });
  it("replays a candidate interrupted after findEmail by reservation expiry", async () => {
    let active = true;
    afterFind = () => {
      active = false;
    };
    await run({ spendReservation: { isActive: () => active, hold: () => {} } });
    // An expired owner writes nothing; a missing cursor still starts at zero.
    expect(cursor()).toBeNull();
    afterFind = () => {};
    active = true;
    expect((await run({ locationsPerRun: 1 })).enqueued).toBe(1);
  });
  it.each(["classifier", "qualification", "platform"])(
    "keeps a %s failure for retry and still moves the cursor past its location",
    async (kind) => {
      placesFor = (loc) => {
        const first = loc === "Phoenix, AZ";
        icpMatch = first && kind === "classifier" ? null : true;
        personVerdict = first && kind === "qualification" ? "transient" : "pass";
        findEmailFails = first && kind === "platform";
        return [biz({ domain: first ? "a.example" : "b.example" })];
      };
      const result = await run();
      expect(result.enqueued).toBe(1);
      expect(searchedLocations()).toEqual(METROS.slice(0, 2));
      expect(cursor()).toEqual({ next: 2 });
      expect(retryList()).toEqual([["a.example", 0]]);

      // The next run tries the failed candidate first, then the next window.
      localSearchCalls.length = 0;
      findEmailCalls.length = 0;
      await run();
      expect(findEmailCalls[0]!.companyDomain).toBe("a.example");
      expect(enqueued.some((row) => row.payload["email"] === "found@a.example")).toBe(true);
      expect(searchedLocations()).toEqual(METROS.slice(2, 4));
      expect(cursor()).toEqual({ next: 4 });
      expect(retryList()).toEqual([]);
    },
  );
  it("treats a settled no-address result as complete", async () => {
    findEmailMissing = true;
    await run();
    expect(cursor()).toEqual({ next: 2 });
  });
  it("does not mistake overlapping people pages for complete coverage", async () => {
    peopleIgnoreOffset = true;
    peopleFor = (input) =>
      domainOnly(input) ? staff(3) : [{ full_name: "Pat Lin", title: "CEO" }];
    const result = await run({
      locationsPerRun: 1,
      play: "design-partner-loi",
      buyerType: "enterprise",
      jobTitles: ["CEO"],
    });
    expect(result.enqueued).toBe(1);
    expect(peopleSearchCalls.some((c) => c["jobTitles"])).toBe(true);
  });
  it("excludes assistants from configured titles without excluding the CEO", async () => {
    peopleFor = () => [
      { full_name: "Assistant Pat", title: "Executive Assistant / CEO" },
      { full_name: "Chief Lee", title: "CEO" },
    ];
    await run({
      locationsPerRun: 1,
      play: "design-partner-loi",
      buyerType: "enterprise",
      jobTitles: ["CEO"],
    });
    expect(findEmailCalls.map((c) => c.fullName)).toEqual(["Chief Lee"]);
  });
  it.each([false, true])(
    "keeps a support-function director with configured titles=%s",
    async (configured) => {
      peopleFor = () => [
        {
          full_name: "Director Lee",
          title: "Director of Customer Support for Enterprise Accounts",
        },
      ];
      const result = await run({
        locationsPerRun: 1,
        ...(configured
          ? { play: "design-partner-loi", buyerType: "enterprise", jobTitles: ["Director"] }
          : {}),
      });
      expect(result.enqueued).toBe(1);
      expect(findEmailCalls.map((c) => c.fullName)).toEqual(["Director Lee"]);
    },
  );
  it.each([
    "Support for the CEO",
    "Advisor to the President",
    "Secretary to the Director",
    "Assistant to the Senior Vice President",
    "Support for the Senior Vice President",
  ])("still excludes a leader's supporting role: %s", async (title) => {
    peopleFor = () => [{ full_name: "Pat Lin", title }];
    await run({
      locationsPerRun: 1,
      play: "design-partner-loi",
      buyerType: "enterprise",
      jobTitles: ["CEO", "President", "Director"],
    });
    expect(findEmailCalls).toHaveLength(0);
  });
});

describe("local engine — held candidates and the cursor", () => {
  // Measured 2026-12: two groups whose people search sat behind an unresolved
  // payment hold rewound every run to the same 60 locations.
  const run = (over: Record<string, unknown> = {}) =>
    runLocalBusinessFinder({
      dryRun: false,
      engine: "local",
      industries: INDUSTRIES,
      locations: METROS,
      yourEdge: "x",
      locationsPerRun: 2,
      minSites: 2,
      ...over,
    });
  const twoSites = (domain: string) => [
    biz({ name: domain, domain, address: `1 ${domain}` }),
    biz({ name: domain, domain, address: `2 ${domain}` }),
  ];
  const domainsSearched = () => peopleSearchCalls.map((c) => (c["companyDomains"] as string[])[0]);

  beforeEach(() => {
    peopleFor = () => [{ full_name: "Dana Reyes", title: "Owner" }];
  });

  it("moves on to the next window and retries the held group first", async () => {
    placesFor = (loc) =>
      loc === "Phoenix, AZ" ? [...twoSites("held.example"), ...twoSites("ok.example")] : [];
    heldDomains.add("held.example");
    const first = await run();
    expect(first.enqueued).toBe(1);
    expect(enqueued[0]!.dedupeKey).toBe("free-pilot:local:ok.example");
    expect(cursor()).toEqual({ next: 2 });
    expect(retryList()).toEqual([["held.example", 0]]);

    // Still held: retried before the searches, and the cursor still advances.
    knownKeys.add("free-pilot:local:ok.example");
    localSearchCalls.length = 0;
    peopleSearchCalls.length = 0;
    await run();
    expect(domainsSearched()).toEqual(["held.example"]);
    expect(searchedLocations()).toEqual(["Denver, CO", "Dallas, TX"]);
    expect(cursor()).toEqual({ next: 4 });
    expect(retryList()).toEqual([["held.example", 1]]);

    // The hold resolves: queued from the retry list, which empties.
    heldDomains.clear();
    localSearchCalls.length = 0;
    peopleSearchCalls.length = 0;
    const third = await run();
    expect(third.enqueued).toBe(1);
    expect(enqueued.at(-1)!.dedupeKey).toBe("free-pilot:local:held.example");
    expect(enqueued.at(-1)!.payload["siteCount"]).toBe(2);
    // The window wrapped back to Phoenix, where the group is not worked twice.
    expect(searchedLocations()).toEqual(["Austin, TX", "Phoenix, AZ"]);
    expect(domainsSearched()).toEqual(["held.example"]);
    expect(retryList()).toEqual([]);
  });

  it("acknowledges a retry whose capped title search misses, recording no verdict", async () => {
    const routed = {
      play: "design-partner-loi",
      buyerType: "enterprise",
      jobTitles: ["CEO", "COO", "Owner"],
      titleSearchesPerDomain: 1,
    };
    placesFor = (loc) => (loc === "Phoenix, AZ" ? twoSites("held.example") : []);
    heldDomains.add("held.example");
    await run(routed);
    expect(retryList()).toEqual([["held.example", 0]]);

    // Rerunning the same capped search would only buy the same miss; the group
    // stays unrecorded, so the rotation reaches it again from its location.
    heldDomains.clear();
    peopleTruncated = true;
    peopleFor = (input) => (domainOnly(input) ? staff(12) : []);
    peopleSearchCalls.length = 0;
    await run(routed);
    expect(peopleSearchCalls.filter((c) => c["jobTitles"])).toHaveLength(1);
    expect(retryList()).toEqual([]);
    expect(enqueued).toEqual([]);
  });

  it("drops a candidate still failing after five later runs", async () => {
    researchCache.set(
      localSearchRetryKey(INDUSTRIES, METROS),
      JSON.stringify({
        candidates: [
          {
            candidate: {
              name: "Held",
              domain: "held.example",
              dedupeKey: "free-pilot:local:held.example",
              businessType: "hvac contractor",
              city: "Phoenix, AZ",
              address: null,
              phone: null,
              website: null,
              group: { siteCount: 2, signal: "2 locations (Phoenix, AZ)" },
            },
            attempts: 4,
          },
        ],
      }),
    );
    researchCache.set(
      "local-sites:held.example",
      JSON.stringify({
        sites: [
          { key: "one", location: "Phoenix, AZ", seenAt: Date.now() },
          { key: "two", location: "Phoenix, AZ", seenAt: Date.now() },
        ],
      }),
    );
    heldDomains.add("held.example");
    await run();
    expect(domainsSearched()).toEqual(["held.example"]);
    expect(retryList()).toEqual([]);
  });

  it("still searches a failed location again, with the held group on the retry list", async () => {
    placesFor = (loc) => (loc === "Phoenix, AZ" ? twoSites("held.example") : []);
    failingLocations = new Set(["Tucson, AZ"]);
    heldDomains.add("held.example");
    await run();
    expect(cursor()).toEqual({ next: 1 });
    expect(retryList()).toEqual([["held.example", 0]]);
  });

  it("leaves the retry list and the cursor alone on a dry run", async () => {
    placesFor = (loc) => (loc === "Phoenix, AZ" ? twoSites("held.example") : []);
    heldDomains.add("held.example");
    await run();
    const saved = researchCache.get(localSearchRetryKey(INDUSTRIES, METROS));
    await run({ dryRun: true });
    expect(researchCache.get(localSearchRetryKey(INDUSTRIES, METROS))).toBe(saved);
    expect(cursor()).toEqual({ next: 2 });
  });

  it("a cost cap mid-groups resumes at the earliest location an unworked group needs", async () => {
    // big: Phoenix + Tucson (3 sites); tuc: Tucson (2); den: Denver (2).
    placesFor = (loc) =>
      loc === "Phoenix, AZ"
        ? twoSites("big.example")
        : loc === "Tucson, AZ"
          ? [
              biz({ name: "big", domain: "big.example", address: "3 big" }),
              ...twoSites("tuc.example"),
            ]
          : loc === "Denver, CO"
            ? twoSites("den.example")
            : [];
    peopleCost = 0.01;
    // Three searches and big's people search fit; tuc's people search crosses the cap.
    const first = await run({ locationsPerRun: 3, maxCostUsd: SEARCH_COST * 3 + 0.015 });
    expect(first.halted).toContain("max-cost cap");
    expect(enqueued.map((r) => r.dedupeKey)).toEqual(["free-pilot:local:big.example"]);
    // Phoenix is done; tuc was cut part-way and den never started: Tucson next.
    expect(cursor()).toEqual({ next: 1 });
    expect(retryList()).toEqual([]);

    knownKeys.add("free-pilot:local:big.example");
    localSearchCalls.length = 0;
    const second = await run({ locationsPerRun: 3 });
    expect(searchedLocations()).toEqual(["Tucson, AZ", "Denver, CO", "Dallas, TX"]);
    expect(second.enqueued).toBe(2);
    expect(enqueued.slice(1).map((r) => r.dedupeKey)).toEqual([
      "free-pilot:local:tuc.example",
      "free-pilot:local:den.example",
    ]);
    expect(cursor()).toEqual({ next: 4 });
  });
  async function saveHeldGroup() {
    placesFor = (loc) => (loc === "Phoenix, AZ" ? twoSites("held.example") : []);
    heldDomains.add("held.example");
    await run();
    heldDomains.clear();
    placesFor = () => [];
    localSearchCalls.length = 0;
    peopleSearchCalls.length = 0;
  }

  it.each(["raised threshold", "expired sites", "single-site mode"])(
    "revalidates retries after %s before paying for contact work",
    async (change) => {
      await saveHeldGroup();
      if (change === "expired sites") {
        const sites = JSON.parse(researchCache.get("local-sites:held.example")!);
        for (const site of sites.sites) site.seenAt = Date.now() - 91 * 24 * 3600_000;
        researchCache.set("local-sites:held.example", JSON.stringify(sites));
      }
      const out = await run(
        change === "raised threshold"
          ? { minSites: 3 }
          : change === "single-site mode"
            ? { minSites: undefined }
            : {},
      );
      expect(out.enqueued).toBe(0);
      expect(domainsSearched()).toEqual([]);
      expect(retryList()).toEqual([]);
    },
  );

  it("does not search locations when the last retry exhausts the budget with no email", async () => {
    await saveHeldGroup();
    findEmailMissing = true;
    findEmailCost = 0.04;
    const out = await run({ maxCostUsd: 0.04 });
    expect(out.costUsd).toBe(0.04);
    expect(out.halted).toContain("max-cost cap");
    expect(localSearchCalls).toHaveLength(0);
    expect(retryList()).toEqual([]);
    expect(cursor()).toEqual({ next: 2 });
  });

  it("resumes unworked groups when the enqueue limit stops the run", async () => {
    placesFor = (loc) =>
      loc === "Phoenix, AZ"
        ? twoSites("first.example")
        : loc === "Tucson, AZ"
          ? twoSites("second.example")
          : [];
    expect((await run({ limit: 1 })).enqueued).toBe(1);
    expect(cursor()).toEqual({ next: 1 });
    knownKeys.add("free-pilot:local:first.example");
    expect((await run({ limit: 1 })).enqueued).toBe(1);
    expect(enqueued.at(-1)!.dedupeKey).toBe("free-pilot:local:second.example");
  });

  it("does not call an empty fresh search a failure after enqueueing a retry", async () => {
    await saveHeldGroup();
    const out = await run();
    expect(out.enqueued).toBe(1);
    expect(out.candidates).toBe(0);
    expect(out.halted).toBeUndefined();
  });

  it("preserves successor progress when ownership changes just before commit", async () => {
    await saveHeldGroup();
    let active = true;
    const successorRetries = researchCache.get(localSearchRetryKey(INDUSTRIES, METROS))!;
    beforeProgressCommit = () => {
      active = false;
      researchCache.set(localSearchProgressKey(INDUSTRIES, METROS), JSON.stringify({ next: 4 }));
      researchCache.set(localSearchRetryKey(INDUSTRIES, METROS), successorRetries);
    };
    const out = await run({ spendReservation: { isActive: () => active, hold: () => {} } });
    expect(out.stopPaid).toBe(true);
    expect(cursor()).toEqual({ next: 4 });
    expect(researchCache.get(localSearchRetryKey(INDUSTRIES, METROS))).toBe(successorRetries);
  });
});
