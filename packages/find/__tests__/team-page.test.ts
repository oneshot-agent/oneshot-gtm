import { beforeEach, describe, expect, it, vi } from "vitest";

// The website team-page fallback on its own: which links count as team
// pages, what the extraction may keep, who is picked, and what a failed or
// capped read leaves behind. The finders' use of it is tested with them.

let pages: Record<string, string> = {};
let reads: string[] = [];
let readThrows: Error | null = null;
let llmCalls = 0;
let llmThrows = false;
/** Replaces the model's reply when set. */
let llmReply: string | null = null;
const cache = new Map<string, string>();

vi.mock("@oneshot-gtm/core", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/core")>("@oneshot-gtm/core")),
  logEvent: () => {},
  webRead: async ({ url }: { url: string }) => {
    reads.push(url);
    if (readThrows) throw readThrows;
    return { result: { url, markdown: pages[url] ?? "", cost: 0.002 }, receiptId: 1 };
  },
  getLedger: () => ({
    getProductResearchCache: (key: string) => cache.get(key) ?? null,
    setProductResearchCache: (key: string, value: string) => void cache.set(key, value),
  }),
}));

vi.mock("@oneshot-gtm/intel", async () => ({
  ...(await vi.importActual<typeof import("@oneshot-gtm/intel")>("@oneshot-gtm/intel")),
  complete: async (args: { messages: Array<{ content: string }> }) => {
    llmCalls++;
    if (llmThrows) throw new Error("model down");
    if (llmReply !== null) return { content: llmReply, provider: "t", model: "t" };
    const { markdown } = JSON.parse(args.messages[1]!.content) as { markdown: string };
    const people = [...markdown.matchAll(/^(.+?) — (.+)$/gm)].map((m) => ({
      name: m[1],
      title: m[2],
    }));
    return { content: JSON.stringify({ people }), provider: "t", model: "t" };
  },
}));

const {
  DEFAULT_TEAM_PAGE_PATHS,
  findTeamPageContact,
  gatePerson,
  isPractitioner,
  lookupName,
  nameSourceFields,
  parseTeamPageExtract,
  rankTeamPeople,
  teamPageLinks,
  teamPagePaths,
} = await import("../src/_team-page.ts");
const { PaymentHeldError } = await import("@oneshot-gtm/core");

const HOME = "https://smile.example/";

beforeEach(() => {
  pages = {};
  reads = [];
  readThrows = null;
  llmCalls = 0;
  llmThrows = false;
  llmReply = null;
  cache.clear();
});

describe("teamPageLinks", () => {
  it("keeps the site's own team pages, by path or link text, in the order of the paths", () => {
    const md = [
      "[Home](https://smile.example/)",
      "[Blog](https://smile.example/blog)",
      "[Meet the Doctors](https://www.smile.example/dr)",
      "[About](/about-us/)",
      "[Team](https://other.example/team)",
      "[Our Team](https://smile.example/our-team.html#top)",
      "[Our Team again](https://smile.example/our-team.html#bottom)",
      "[About](/)",
      "[Staff](/index.php?page=staff)",
    ].join("\n");
    expect(teamPageLinks(md, "smile.example", DEFAULT_TEAM_PAGE_PATHS, 5)).toEqual([
      "https://smile.example/about-us/",
      "https://smile.example/our-team.html",
      "https://www.smile.example/dr",
      "https://smile.example/index.php?page=staff",
    ]);
    // A trailing slash inside a query is part of the query, not the path.
    expect(
      teamPageLinks("[Team](/?page=team)\n[Team](/?page=team/)", "smile.example", ["team"]),
    ).toEqual(["https://smile.example/?page=team", "https://smile.example/?page=team/"]);
    // A page picked by its query alone, on the root path.
    expect(teamPageLinks("[Team](/?page=team)", "smile.example", ["team"])).toEqual([
      "https://smile.example/?page=team",
    ]);
    expect(teamPageLinks(md, "smile.example", DEFAULT_TEAM_PAGE_PATHS)).toHaveLength(2);
  });

  it("reads a configured path list as slugs, and anything but a list as the defaults", () => {
    expect(teamPagePaths(["Our Providers", " staff ", 3, "staff"])).toEqual([
      "our-providers",
      "staff",
    ]);
    expect(teamPagePaths([])).toEqual([]);
    expect(teamPagePaths(undefined)).toBe(DEFAULT_TEAM_PAGE_PATHS);
  });
});

describe("parseTeamPageExtract", () => {
  it("keeps only a name and title both written on the page", () => {
    const page = "**Dr. Jane Roe**, DDS\nOwner & Lead Dentist\n\nMark Poe\nHygienist";
    const raw = JSON.stringify({
      people: [
        { name: "Dr. Jane Roe", title: "Owner & Lead Dentist" },
        { name: "Mark Poe", title: "Practice Manager" },
        { name: "Ann Invented", title: "Owner" },
        { name: "", title: "Owner" },
      ],
    });
    expect(parseTeamPageExtract(raw, page)).toEqual([
      { name: "Dr. Jane Roe", title: "Owner & Lead Dentist" },
    ]);
    expect(parseTeamPageExtract("not json", page)).toEqual([]);
  });
});

describe("lookupName and rankTeamPeople", () => {
  it("drops the honorific and credentials, and needs a first and last name", () => {
    expect(lookupName("Dr. Jane Roe, DDS, MS")).toBe("Jane Roe");
    expect(lookupName("Jane Q. Roe DMD")).toBe("Jane Q. Roe");
    expect(lookupName("Dr. Jane")).toBeNull();
  });

  it("ranks by the wanted titles, then titles that run the business; strict keeps only wanted", () => {
    const people = [
      { name: "a", title: "Hygienist" },
      { name: "b", title: "Office Manager" },
      { name: "c", title: "Owner" },
      { name: "d", title: "Executive Assistant to the Owner" },
      { name: "e", title: "Director of Operations" },
    ];
    const wanted = ["Director of Operations", "Owner"];
    expect(rankTeamPeople(people, wanted).map((p) => p.name)).toEqual(["e", "c", "b"]);
    expect(rankTeamPeople(people, wanted, true).map((p) => p.name)).toEqual(["e", "c"]);
    expect(rankTeamPeople(people, []).map((p) => p.name)).toEqual(["b", "c", "e"]);
  });
});

describe("findTeamPageContact", () => {
  const find = (options = {}) =>
    findTeamPageContact({ playName: "t", domain: "smile.example", options });

  beforeEach(() => {
    pages = {
      [HOME]: "[Our Team](/our-team)",
      "https://smile.example/our-team": "Dr. Jane Roe, DDS — Owner",
    };
  });

  it("returns the person, their title and the page", async () => {
    const out = await find();
    expect(out).toEqual({
      person: {
        fullName: "Jane Roe",
        title: "Owner",
        source: { kind: "website-team-page", url: "https://smile.example/our-team" },
      },
      costUsd: 0.004,
      held: false,
      incomplete: false,
    });
    expect(nameSourceFields(out.person?.source)).toEqual({
      nameSource: "website-team-page",
      nameSourceUrl: "https://smile.example/our-team",
    });
    expect(nameSourceFields(null)).toEqual({});
  });

  it("extracts an unchanged page once, but never caches unreadable output", async () => {
    await find();
    await find();
    expect(llmCalls).toBe(1);
    cache.clear();
    llmReply = "not json";
    await find();
    await find();
    expect(llmCalls).toBe(3);
  });

  it("starts no read once the budget is spent", async () => {
    expect(await find({ budgetUsd: 0 })).toMatchObject({
      person: null,
      costUsd: 0,
      incomplete: true,
    });
    expect(reads).toEqual([]);
    expect(await find({ budgetUsd: 0.002 })).toMatchObject({
      person: null,
      costUsd: 0.002,
      incomplete: true,
    });
    expect(reads).toEqual([HOME]);
    pages[HOME] = "[Blog](/blog)";
    // No team page on a site read in full is a verdict.
    expect(await find()).toMatchObject({ person: null, incomplete: false });
  });

  it("a failed read or extraction is no person, never a throw", async () => {
    readThrows = new Error("HTTP 500");
    expect(await find()).toMatchObject({ person: null, held: false, incomplete: true });
    readThrows = null;
    llmThrows = true;
    expect(await find()).toMatchObject({ person: null, held: false, incomplete: true });
  });

  it("an already-held read comes back held", async () => {
    readThrows = new PaymentHeldError("k", undefined, { localRefusal: true });
    expect(await find()).toMatchObject({ person: null, held: true });
  });
});

describe("first-listed practitioner (teamPageFirstListed)", () => {
  const TEAM = "https://smile.example/our-team";
  const find = (options = {}) =>
    findTeamPageContact({ playName: "t", domain: "smile.example", options });

  beforeEach(() => {
    pages = {
      [HOME]: "[Our Team](/our-team)",
      [TEAM]: "Jo Kim — Dental Hygienist\nDr. Jane Roe, DDS — General Dentist\nAl Poe — Dentist",
    };
  });

  it("knows a practitioner by title, credentials or Dr., never support staff", () => {
    expect(isPractitioner("Jane Roe", "General Dentist")).toBe(true);
    expect(isPractitioner("Jane Roe", "Periodontist")).toBe(true);
    expect(isPractitioner("Jane Roe, DMD", "Associate")).toBe(true);
    expect(isPractitioner("Jane Roe", "DDS")).toBe(true);
    expect(isPractitioner("Dr. Jane Roe", "Our team")).toBe(true);
    expect(isPractitioner("Bo Kim", "Attorney")).toBe(true);
    expect(isPractitioner("Ann Do", "Front Desk")).toBe(false);
    expect(isPractitioner("Dr. Jo Kim", "Dental Assistant")).toBe(false);
    expect(isPractitioner("Jo Kim", "Dental Hygienist")).toBe(false);
  });

  it("off by default: no one with a wanted or owner title is no person", async () => {
    expect((await find({ jobTitles: ["Owner"] })).person).toBeNull();
  });

  it("on: the first practitioner in page order, with the inference noted", async () => {
    const out = await find({ jobTitles: ["Owner"], firstListed: true });
    expect(out.person).toMatchObject({
      fullName: "Jane Roe",
      title: "General Dentist",
      source: { kind: "website-team-page-first-listed", url: TEAM },
    });
    expect(out.person?.source.note).toContain("inferred");
    expect(nameSourceFields(out.person?.source)).toMatchObject({
      nameSource: "website-team-page-first-listed",
      icpAffinity: true,
    });
    expect(gatePerson({ name: "Jane Roe", evidence: "2 locations" }, out.person!.source)).toEqual({
      name: "Jane Roe",
      affinity: true,
      evidence: `2 locations — ${out.person!.source.note}`,
    });
    // A pick from a title that says who runs it is judged as before.
    const plain = { kind: "website-team-page" as const, url: TEAM };
    expect(gatePerson({ name: "x" }, plain)).toEqual({ name: "x" });
  });

  it("on: an owner the page names wins even outside strict titles", async () => {
    pages[TEAM] = "Dr. Jane Roe — Dentist\nPat Poe — Owner";
    const out = await find({
      jobTitles: ["Practice Manager"],
      strictTitles: true,
      firstListed: true,
    });
    expect(out.person).toMatchObject({
      fullName: "Pat Poe",
      source: { kind: "website-team-page" },
    });
  });

  it("on: no inferred pick when a team page was left unread", async () => {
    pages[HOME] = "[Our Team](/our-team)\n[Staff](/staff)";
    pages["https://smile.example/staff"] = "Pat Poe — Owner";
    // Homepage and the first team page spend the budget: the staff page is never read.
    const out = await find({ firstListed: true, budgetUsd: 0.004 });
    expect(out).toMatchObject({ person: null, incomplete: true });
  });

  it("on: the note quotes a short title and no URL", async () => {
    pages[TEAM] = `Dr. Jane Roe — Dentist ${"x".repeat(100)}`;
    const out = await find({ firstListed: true });
    expect(out.person?.source.note).not.toContain("https://");
    expect(out.person?.source.note).toContain(`"Dentist ${"x".repeat(52)}"`);
  });

  it("on: an unreadable extraction blocks an inferred pick", async () => {
    llmReply = "not json";
    expect(await find({ firstListed: true })).toMatchObject({ person: null, incomplete: true });
  });

  it("on: a page with no practitioner is still no person", async () => {
    pages[TEAM] = "Jo Kim — Dental Hygienist\nAnn Lee — Front Desk";
    expect((await find({ firstListed: true })).person).toBeNull();
  });
});
